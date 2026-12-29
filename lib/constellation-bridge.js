'use strict';

// Zero-dependency Bridge from MediaCrawler MCP Hub V2 -> Constellation (群星中台)
// Enables desktop/phone toast alerts on research checkpoints (NEED_LOGIN / rate limit) & completions,
// and file delivery to paired StarLink devices (Windows / macOS / Android).
// Safe no-op when Constellation is not running.

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function discoverLocalConstellationSecret() {
  if (process.env.STARRY_TOKEN) return String(process.env.STARRY_TOKEN).trim();
  if (process.env.STARRY_SECRET) return String(process.env.STARRY_SECRET).trim();
  const home = os.homedir();
  const candidates = [
    process.env.STARRY_CONFIG || '',
    path.resolve(__dirname, '..', '..', 'constellation', 'config.json'),
    path.resolve(__dirname, '..', '..', '..', 'constellation', 'config.json'),
    path.join(home, 'coding', 'constellation', 'config.json'),
    path.join(home, 'constellation', 'config.json'),
  ].filter(Boolean);
  for (const f of candidates) {
    try {
      if (!fs.existsSync(f)) continue;
      const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
      const sec = cfg && cfg.beacon && cfg.beacon.secret;
      if (sec) return String(sec).trim();
    } catch (e) {}
  }
  return '';
}

function rawHttpJson(baseUrl, urlPath, method = 'GET', bodyObj = null, token = '', timeoutMs = 2500) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(urlPath, baseUrl.replace(/\/+$/, '') + '/');
    } catch (e) {
      return resolve({ ok: false, error: 'invalid url' });
    }
    const mod = u.protocol === 'https:' ? https : http;
    const payload = bodyObj != null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = {
      'Accept': 'application/json',
      'X-Starry': '1',
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (payload) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = payload.length;
    }
    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname === 'localhost' ? '127.0.0.1' : u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch (e) {}
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          json,
          raw: raw.slice(0, 300),
        });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

class ConstellationBridge {
  constructor(options = {}) {
    this.enabled = options.enabled !== undefined
      ? !!options.enabled
      : process.env.STARRY_BRIDGE !== '0';
    this.baseUrl = String(options.baseUrl || process.env.STARRY_HUB || 'http://127.0.0.1:8787').trim().replace(/\/+$/, '');
    this.localNotifier = typeof options.localNotifier === 'function' ? options.localNotifier : null;
    this._explicitToken = options.token != null ? String(options.token).trim() : null;
  }

  _getToken() {
    if (this._explicitToken !== null) return this._explicitToken;
    try {
      const u = new URL(this.baseUrl);
      if (isLoopbackHost(u.hostname)) return discoverLocalConstellationSecret();
    } catch (e) {}
    return String(process.env.STARRY_TOKEN || process.env.STARRY_SECRET || '').trim();
  }

  async status() {
    if (!this.enabled) return { enabled: false, connected: false, baseUrl: this.baseUrl };
    if (this.localNotifier) return { enabled: true, connected: true, mode: 'in-process', baseUrl: this.baseUrl };
    const token = this._getToken();
    const res = await rawHttpJson(this.baseUrl, '/api/agent/ping?id=mediacrawler-hub', 'GET', null, token, 1500);
    return {
      enabled: true,
      connected: !!res.ok,
      mode: 'http',
      baseUrl: this.baseUrl,
      hub: (res.json && res.json.hub) || null,
    };
  }

  async notify({ title, body, url = '', level = 'info', platform = '', sessionId = '', event = '' }) {
    if (!this.enabled) return { ok: false, skipped: true };
    const cleanTitle = String(title || 'MediaCrawler Hub').slice(0, 100);
    const cleanBody = String(body || '').slice(0, 260);
    if (this.localNotifier) {
      try {
        await this.localNotifier({ title: cleanTitle, body: cleanBody, url, level, platform, sessionId, event });
        return { ok: true, mode: 'in-process' };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }
    const token = this._getToken();
    const res = await rawHttpJson(
      this.baseUrl,
      '/api/media/notify',
      'POST',
      { title: cleanTitle, body: cleanBody, url, level, platform, sessionId, event },
      token,
      2000
    );
    return res;
  }

  async sendFileToDevice(device, filePath) {
    if (!this.enabled) return { ok: false, error: 'Constellation bridge disabled' };
    const token = this._getToken();
    const rpcBody = {
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: 'hub_action',
        arguments: {
          adapter: 'starlink',
          action: 'sendFile',
          args: { device: String(device || ''), file: path.resolve(String(filePath || '')) },
        },
      },
    };
    const res = await rawHttpJson(this.baseUrl, '/mcp', 'POST', rpcBody, token, 30000);
    if (!res.ok) return { ok: false, error: res.error || `HTTP ${res.status}` };
    const txt = res.json && res.json.result && res.json.result.content && res.json.result.content[0] && res.json.result.content[0].text;
    return { ok: !(res.json && res.json.result && res.json.result.isError), result: txt || res.json };
  }
}

module.exports = {
  ConstellationBridge,
  discoverLocalConstellationSecret,
};
