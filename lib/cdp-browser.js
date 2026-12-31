'use strict';

// Zero-dependency Cross-Platform Chrome DevTools Protocol (CDP) Shared Browser Manager
// Works on Windows, macOS, and Linux — immune to system HTTP proxies (uses raw localhost sockets).
// Compatible with ~/.agent-reach/browser/profile & session.json (Playwright storageState format).

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const {
  IS_WIN,
  getSessionHome,
  getCdpPort,
  detectBrowserExecutables,
} = require('./platform-env');

function httpLocalJson(port, urlPath, method = 'GET', timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method,
      timeout: timeoutMs,
      headers: { Host: `127.0.0.1:${port}` },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          return reject(new Error(`CDP HTTP ${res.statusCode}: ${raw.slice(0, 120)}`));
        }
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (e) {
          resolve({ raw });
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('CDP HTTP timeout'));
    });
    req.on('error', reject);
    req.end();
  });
}

// RFC-6455 minimal client-side masked frame encoder
function encodeWsFrame(payloadBuf, opcode = 0x1) {
  const maskKey = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    maskKey.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    maskKey.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    maskKey.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, masked]);
}

// RFC-6455 frame decoder (handles server unmasked or masked frames, 16-bit & 64-bit lengths)
function decodeWsFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buf.length) break;
      payloadLen = buf.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buf.length) break;
      payloadLen = Number(buf.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buf.length) break;

    let payload = buf.subarray(offset + headerLen + maskLen, offset + totalLen);
    if (masked) {
      const mk = buf.subarray(offset + headerLen, offset + headerLen + 4);
      const unmasked = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mk[i & 3];
      payload = unmasked;
    }

    frames.push({ fin, opcode, payload });
    offset += totalLen;
  }
  return { frames, remaining: buf.subarray(offset) };
}

class LocalCdpSocket {
  constructor(wsUrl, timeoutMs = 15000) {
    this.wsUrl = wsUrl;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.fragChunks = [];
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const u = new URL(this.wsUrl);
      const port = Number(u.port || 80);
      const host = (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1')
        ? '127.0.0.1'
        : u.hostname;
      const wsPath = (u.pathname || '/') + (u.search || '');
      const wsKey = crypto.randomBytes(16).toString('base64');

      const sock = net.createConnection({ host, port });
      this.socket = sock;
      let upgraded = false;
      let headerBuf = Buffer.alloc(0);

      const timer = setTimeout(() => {
        if (!upgraded) {
          sock.destroy();
          reject(new Error('CDP WebSocket handshake timeout'));
        }
      }, this.timeoutMs);

      sock.on('connect', () => {
        const req = [
          `GET ${wsPath} HTTP/1.1`,
          `Host: ${host}:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n');
        sock.write(req);
      });

      sock.on('data', (chunk) => {
        if (!upgraded) {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const sep = headerBuf.indexOf('\r\n\r\n');
          if (sep === -1) return;
          const headStr = headerBuf.subarray(0, sep).toString('utf8');
          if (!/^HTTP\/1\.[01]\s+101\b/i.test(headStr)) {
            clearTimeout(timer);
            sock.destroy();
            return reject(new Error('CDP WebSocket upgrade rejected: ' + headStr.split('\r\n')[0]));
          }
          upgraded = true;
          clearTimeout(timer);
          const rest = headerBuf.subarray(sep + 4);
          if (rest.length) this._onData(rest);
          return resolve(this);
        }
        this._onData(chunk);
      });

      sock.on('error', (err) => {
        clearTimeout(timer);
        if (!upgraded) reject(err);
        this._failAll(err);
      });

      sock.on('close', () => {
        clearTimeout(timer);
        this.closed = true;
        this._failAll(new Error('CDP WebSocket closed'));
      });
    });
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    const { frames, remaining } = decodeWsFrames(this.buf);
    this.buf = Buffer.from(remaining);
    for (const f of frames) {
      if (f.opcode === 0x8) {
        this.close();
        return;
      }
      if (f.opcode === 0x9) {
        // Ping -> Pong
        try { this.socket.write(encodeWsFrame(f.payload, 0xA)); } catch (e) {}
        continue;
      }
      if (f.opcode === 0x1 || f.opcode === 0x2 || f.opcode === 0x0) {
        this.fragChunks.push(f.payload);
        if (f.fin) {
          const text = Buffer.concat(this.fragChunks).toString('utf8');
          this.fragChunks = [];
          this._onMessage(text);
        }
      }
    }
  }

  _onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch (e) { return; }
    if (msg && msg.id != null && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result || {});
    }
  }

  _failAll(err) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  send(method, params = {}, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.socket) return reject(new Error('CDP socket is closed'));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP method ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = Buffer.from(JSON.stringify({ id, method, params }), 'utf8');
      this.socket.write(encodeWsFrame(payload, 0x1));
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.write(encodeWsFrame(Buffer.alloc(0), 0x8)); } catch (e) {}
    try { this.socket.end(); } catch (e) {}
  }
}

function normalizeDomainMatch(cookieDomain, targetDomains) {
  const cd = String(cookieDomain || '').toLowerCase().replace(/^\./, '');
  if (!cd) return false;
  return (targetDomains || []).some((d) => {
    const td = String(d || '').toLowerCase().replace(/^\./, '');
    return cd === td || cd.endsWith('.' + td);
  });
}

function toStorageStateCookie(c) {
  const exp = typeof c.expires === 'number' ? c.expires : -1;
  const sameSite = ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite : 'Lax';
  return {
    name: String(c.name || ''),
    value: String(c.value || ''),
    domain: String(c.domain || ''),
    path: String(c.path || '/'),
    expires: exp,
    httpOnly: !!c.httpOnly,
    secure: !!c.secure,
    sameSite,
  };
}

function toCdpCookieParam(c, nowSec = Date.now() / 1000) {
  if (!c || !c.name || !c.domain) return null;
  const exp = typeof c.expires === 'number' && Number.isFinite(c.expires) ? c.expires : -1;
  if (exp > 0 && exp <= nowSec) return null;
  const param = {
    name: String(c.name),
    value: String(c.value != null ? c.value : ''),
    domain: String(c.domain),
    path: String(c.path || '/'),
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
  };
  if (['Strict', 'Lax', 'None'].includes(c.sameSite)) {
    param.sameSite = (c.sameSite === 'None' && !param.secure) ? 'Lax' : c.sameSite;
  }
  if (exp > 0) param.expires = exp;
  return param;
}

class CdpBrowserManager {
  constructor(options = {}) {
    this.port = Number(options.port || getCdpPort());
    this.sessionHome = path.resolve(options.sessionHome || getSessionHome());
    this.profileDir = path.resolve(options.profileDir || path.join(this.sessionHome, 'browser', 'profile'));
    this.sessionFile = path.resolve(options.sessionFile || path.join(this.sessionHome, 'browser', 'session.json'));
    this.pendingSyncFile = path.resolve(options.pendingSyncFile || path.join(path.dirname(this.sessionFile), '.pending_cookie_inject.json'));
  }

  hasPendingCookieInject() {
    try { return fs.existsSync(this.pendingSyncFile); } catch (e) { return false; }
  }

  markPendingCookieInject(meta = {}) {
    try {
      fs.mkdirSync(path.dirname(this.pendingSyncFile), { recursive: true });
      const payload = Object.assign({ ts: Date.now() }, meta || {});
      fs.writeFileSync(this.pendingSyncFile, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch (e) {}
  }

  clearPendingCookieInject() {
    try { if (fs.existsSync(this.pendingSyncFile)) fs.unlinkSync(this.pendingSyncFile); } catch (e) {}
  }

  async getVersion() {
    return httpLocalJson(this.port, '/json/version', 'GET', 2000);
  }

  async getTargets() {
    const res = await httpLocalJson(this.port, '/json/list', 'GET', 3000);
    return Array.isArray(res) ? res : [];
  }

  async status() {
    const executables = detectBrowserExecutables(this.sessionHome);
    try {
      const ver = await this.getVersion();
      const targets = await this.getTargets().catch(() => []);
      const pages = targets.filter((t) => t.type === 'page');
      return {
        running: true,
        port: this.port,
        cdpUrl: `http://127.0.0.1:${this.port}`,
        wsUrl: ver.webSocketDebuggerUrl || null,
        browser: ver.Browser || null,
        profile_dir: this.profileDir,
        session_file: this.sessionFile,
        openTabs: pages.length,
        executable: executables[0] || null,
        availableBrowsers: executables,
      };
    } catch (e) {
      return {
        running: false,
        port: this.port,
        cdpUrl: `http://127.0.0.1:${this.port}`,
        wsUrl: null,
        browser: null,
        profile_dir: this.profileDir,
        session_file: this.sessionFile,
        openTabs: 0,
        executable: executables[0] || null,
        availableBrowsers: executables,
      };
    }
  }

  async withBrowserSocket(fn) {
    const ver = await this.getVersion();
    const wsUrl = ver && ver.webSocketDebuggerUrl;
    if (!wsUrl) throw new Error('未获取到 CDP webSocketDebuggerUrl');
    const ws = new LocalCdpSocket(wsUrl);
    await ws.connect();
    try {
      return await fn(ws);
    } finally {
      ws.close();
    }
  }

  async ensureRunning(initialUrl = 'about:blank', waitMs = 15000) {
    const st = await this.status();
    if (st.running) {
      if (this.hasPendingCookieInject()) {
        await this.flushPendingCookies().catch(() => {});
      }
      if (initialUrl && initialUrl !== 'about:blank') {
        await this.openUrl(initialUrl);
      }
      return { ok: true, launched: false, status: await this.status() };
    }

    const exe = st.executable;
    if (!exe) {
      throw new Error(
        IS_WIN
          ? '未检测到 Chrome 或 Edge 浏览器。请安装 Google Chrome / Microsoft Edge，或设置环境变量 CHROME_PATH 指向浏览器 .exe 路径。'
          : '未检测到 Chrome / Chromium / Edge 浏览器。请安装 Google Chrome 或设置环境变量 CHROME_PATH。'
      );
    }

    const pendingBeforeLaunch = this.hasPendingCookieInject();
    const launchUrl = pendingBeforeLaunch ? 'about:blank' : initialUrl;

    fs.mkdirSync(this.profileDir, { recursive: true });
    const args = [
      `--user-data-dir=${this.profileDir}`,
      `--remote-debugging-port=${this.port}`,
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
    ];
    if (launchUrl) args.push(launchUrl);

    const child = spawn(exe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();

    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      const check = await this.status();
      if (check.running) {
        if (this.hasPendingCookieInject()) {
          await this.flushPendingCookies().catch(() => {});
        }
        if (pendingBeforeLaunch && initialUrl && initialUrl !== 'about:blank') {
          await this.openUrl(initialUrl).catch(() => {});
        }
        return { ok: true, launched: true, status: await this.status() };
      }
    }
    throw new Error(`浏览器已启动但 ${Math.round(waitMs / 1000)}s 内未监听 CDP 端口 ${this.port}`);
  }

  async openUrl(url) {
    const targetUrl = String(url || 'about:blank');
    const st = await this.status();
    if (!st.running) {
      return this.ensureRunning(targetUrl);
    }
    if (this.hasPendingCookieInject()) {
      await this.flushPendingCookies().catch(() => {});
    }
    try {
      await this.withBrowserSocket(async (ws) => {
        await ws.send('Target.createTarget', { url: targetUrl });
      });
      return { ok: true, opened: targetUrl };
    } catch (e) {
      // Fallback to HTTP /json/new (Chrome accepts PUT /json/new?url)
      try {
        await httpLocalJson(this.port, `/json/new?${encodeURIComponent(targetUrl)}`, 'PUT', 4000);
        return { ok: true, opened: targetUrl };
      } catch (e2) {
        throw new Error(`无法在共享浏览器打开页面：${e.message}`);
      }
    }
  }

  async getAllCookies() {
    return this.withBrowserSocket(async (ws) => {
      try {
        const res = await ws.send('Storage.getCookies', {});
        if (res && Array.isArray(res.cookies)) return res.cookies;
      } catch (e) {}
      // Fallback: connect to a page target for Network.getAllCookies
      const targets = await this.getTargets();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (!page) return [];
      const pws = new LocalCdpSocket(page.webSocketDebuggerUrl);
      await pws.connect();
      try {
        const res = await pws.send('Network.getAllCookies', {});
        return (res && Array.isArray(res.cookies)) ? res.cookies : [];
      } finally {
        pws.close();
      }
    });
  }

  async setCookies(cookies) {
    const nowSec = Date.now() / 1000;
    const cdpCookies = (Array.isArray(cookies) ? cookies : [])
      .map((c) => toCdpCookieParam(c, nowSec))
      .filter(Boolean);
    if (!cdpCookies.length) return { ok: true, injected: 0 };

    return this.withBrowserSocket(async (ws) => {
      try {
        await ws.send('Storage.setCookies', { cookies: cdpCookies });
        return { ok: true, injected: cdpCookies.length, method: 'Storage.setCookies' };
      } catch (e) {}
      // Fallback: page target Network.setCookies (batch, then per-cookie best-effort)
      const targets = await this.getTargets();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (!page) throw new Error('无可用页面目标以注入 Cookie');
      const pws = new LocalCdpSocket(page.webSocketDebuggerUrl);
      await pws.connect();
      try {
        try {
          await pws.send('Network.setCookies', { cookies: cdpCookies });
          return { ok: true, injected: cdpCookies.length, method: 'Network.setCookies' };
        } catch (e2) {
          let injected = 0;
          for (const item of cdpCookies) {
            try {
              const r = await pws.send('Network.setCookie', item);
              if (!r || r.success !== false) injected += 1;
            } catch (e3) {}
          }
          return { ok: injected > 0, injected, method: 'Network.setCookie' };
        }
      } finally {
        pws.close();
      }
    });
  }

  async importCookiesFromSessionFile(opts = {}) {
    if (!fs.existsSync(this.sessionFile)) {
      return { ok: false, deferred: false, injected: 0, reason: 'session_file_missing' };
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8')) || {};
    } catch (e) {
      return { ok: false, deferred: false, injected: 0, reason: 'invalid_session_json' };
    }
    const allCookies = Array.isArray(raw.cookies) ? raw.cookies : [];
    const domains = Array.isArray(opts.domains) && opts.domains.length ? opts.domains : null;
    const targets = domains
      ? allCookies.filter((c) => normalizeDomainMatch(c.domain, domains))
      : allCookies;

    const st = await this.status();
    if (!st.running) {
      this.markPendingCookieInject({ reason: opts.reason || 'sync', count: targets.length });
      return { ok: true, deferred: true, injected: 0, count: targets.length };
    }

    const res = await this.setCookies(targets);
    if (res.ok && !domains) {
      this.clearPendingCookieInject();
    }
    return Object.assign({ deferred: false, count: targets.length }, res);
  }

  async flushPendingCookies() {
    if (!this.hasPendingCookieInject()) return { ok: true, flushed: false, injected: 0 };
    const res = await this.importCookiesFromSessionFile({ reason: 'pending_flush' });
    if (res.ok && !res.deferred) {
      this.clearPendingCookieInject();
      return { ok: true, flushed: true, injected: res.injected || 0 };
    }
    return { ok: !!res.ok, flushed: false, deferred: !!res.deferred, injected: 0 };
  }

  async syncCookiesToSessionFile() {
    const st = await this.status();
    if (!st.running) return { ok: false, synced: false, reason: 'browser_not_running', count: 0 };
    // Never let an empty/stale browser overwrite newer synced cookies before they are injected
    if (this.hasPendingCookieInject()) {
      await this.flushPendingCookies().catch(() => {});
    }
    const rawCookies = await this.getAllCookies();
    const cookies = rawCookies.map(toStorageStateCookie);
    fs.mkdirSync(path.dirname(this.sessionFile), { recursive: true });
    let existingOrigins = [];
    try {
      if (fs.existsSync(this.sessionFile)) {
        const prev = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8'));
        if (prev && Array.isArray(prev.origins)) existingOrigins = prev.origins;
      }
    } catch (e) {}
    const tmp = `${this.sessionFile}.tmp.${process.pid}.${Date.now()}`;
    const payload = JSON.stringify({ cookies, origins: existingOrigins }, null, 2);
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.sessionFile);
    if (!IS_WIN) {
      try { fs.chmodSync(this.sessionFile, 0o600); } catch (e) {}
    }
    return { ok: true, synced: true, count: cookies.length, sessionFile: this.sessionFile };
  }

  async clearDomains(domains) {
    const list = (domains || []).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean);
    if (!list.length) return { ok: true, cleared: 0 };
    const st = await this.status();
    let cleared = 0;

    if (st.running) {
      const cookies = await this.getAllCookies();
      const targets = cookies.filter((c) => normalizeDomainMatch(c.domain, list));
      if (targets.length > 0) {
        const pages = await this.getTargets();
        const page = pages.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          const pws = new LocalCdpSocket(page.webSocketDebuggerUrl);
          await pws.connect();
          try {
            for (const c of targets) {
              await pws.send('Network.deleteCookies', {
                name: c.name,
                domain: c.domain,
                path: c.path || '/',
              }).catch(() => {});
              cleared += 1;
            }
          } finally {
            pws.close();
          }
        }
      }
      await this.syncCookiesToSessionFile().catch(() => {});
    } else if (fs.existsSync(this.sessionFile)) {
      // Browser stopped: prune matching domains from session.json directly
      try {
        const prev = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8')) || {};
        const before = Array.isArray(prev.cookies) ? prev.cookies : [];
        const kept = before.filter((c) => !normalizeDomainMatch(c.domain, list));
        cleared = before.length - kept.length;
        fs.writeFileSync(this.sessionFile, JSON.stringify(Object.assign({}, prev, { cookies: kept }), null, 2), { encoding: 'utf8', mode: 0o600 });
      } catch (e) {}
    }
    return { ok: true, cleared };
  }

  async stop() {
    const st = await this.status();
    if (!st.running) return { ok: true, alreadyStopped: true };
    // Save fresh cookies before closing so offline session inspection stays up to date
    await this.syncCookiesToSessionFile().catch(() => {});
    await this.withBrowserSocket(async (ws) => {
      await ws.send('Browser.close', {});
    }).catch(() => {});
    return { ok: true, alreadyStopped: false };
  }
}

module.exports = {
  CdpBrowserManager,
  LocalCdpSocket,
  encodeWsFrame,
  decodeWsFrames,
  normalizeDomainMatch,
  toStorageStateCookie,
  toCdpCookieParam,
};
