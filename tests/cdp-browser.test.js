'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  CdpBrowserManager,
  encodeWsFrame,
  decodeWsFrames,
  normalizeDomainMatch,
} = require('../lib/cdp-browser');

function encodeServerFrame(payloadStr) {
  const buf = Buffer.from(payloadStr, 'utf8');
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

test('RFC-6455 WebSocket 编解码（短帧 + 16-bit 大帧）与域名匹配', () => {
  const small = Buffer.from('{"id":1,"method":"Storage.getCookies"}', 'utf8');
  const encSmall = encodeWsFrame(small, 0x1);
  const decSmall = decodeWsFrames(encSmall);
  assert.equal(decSmall.frames.length, 1);
  assert.equal(decSmall.frames[0].payload.toString('utf8'), small.toString('utf8'));
  assert.equal(decSmall.remaining.length, 0);

  // Large payload > 126 bytes (tests 16-bit extended length)
  const big = Buffer.from('A'.repeat(2500), 'utf8');
  const encBig = encodeWsFrame(big, 0x1);
  const decBig = decodeWsFrames(encBig);
  assert.equal(decBig.frames.length, 1);
  assert.equal(decBig.frames[0].payload.length, 2500);

  assert.equal(normalizeDomainMatch('.xiaohongshu.com', ['xiaohongshu.com']), true);
  assert.equal(normalizeDomainMatch('api.xiaohongshu.com', ['xiaohongshu.com']), true);
  assert.equal(normalizeDomainMatch('notxiaohongshu.com', ['xiaohongshu.com']), false);
});

test('CdpBrowserManager 与 Mock CDP 服务器完整联调（status / openUrl / syncCookies / clearDomains / stop）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mchub-cdp-'));
  let mockCookies = [
    { name: 'web_session', value: 'xhs_secret', domain: '.xiaohongshu.com', path: '/', expires: Math.floor(Date.now() / 1000) + 86400, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'z_c0', value: 'zhihu_secret', domain: '.zhihu.com', path: '/', expires: Math.floor(Date.now() / 1000) + 86400, httpOnly: true, secure: true, sameSite: 'Lax' },
  ];
  const openedUrls = [];
  let browserClosed = false;

  const srv = http.createServer((req, res) => {
    const port = srv.address().port;
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        Browser: 'Chrome/130.0.0.0-Mock',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
      }));
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify([
        { id: 'page1', type: 'page', title: 'Mock Tab', url: 'about:blank', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` },
      ]));
    }
    res.writeHead(404);
    res.end();
  });

  srv.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let rx = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const { frames, remaining } = decodeWsFrames(rx);
      rx = Buffer.from(remaining);
      for (const f of frames) {
        if (f.opcode === 0x8) { socket.end(); return; }
        if (f.opcode !== 0x1) continue;
        const msg = JSON.parse(f.payload.toString('utf8'));
        let result = {};
        if (msg.method === 'Target.createTarget') {
          openedUrls.push(msg.params.url);
          result = { targetId: 'new-target' };
        } else if (msg.method === 'Storage.getCookies' || msg.method === 'Network.getAllCookies') {
          result = { cookies: mockCookies };
        } else if (msg.method === 'Storage.setCookies' || msg.method === 'Network.setCookies') {
          for (const c of (msg.params.cookies || [])) {
            mockCookies = mockCookies.filter((x) => !(x.name === c.name && x.domain === c.domain && (x.path || '/') === (c.path || '/')));
            mockCookies.push(c);
          }
          result = {};
        } else if (msg.method === 'Network.deleteCookies') {
          mockCookies = mockCookies.filter((c) => !(c.name === msg.params.name && c.domain === msg.params.domain));
          result = {};
        } else if (msg.method === 'Browser.close') {
          browserClosed = true;
          result = {};
        }
        socket.write(encodeServerFrame(JSON.stringify({ id: msg.id, result })));
      }
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const cdp = new CdpBrowserManager({ port, sessionHome: tmp });

  try {
    const st = await cdp.status();
    assert.equal(st.running, true);
    assert.equal(st.openTabs, 1);

    const openRes = await cdp.openUrl('https://www.zhihu.com/signin');
    assert.equal(openRes.ok, true);
    assert.deepEqual(openedUrls, ['https://www.zhihu.com/signin']);

    const syncRes = await cdp.syncCookiesToSessionFile();
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.count, 2);
    const saved = JSON.parse(fs.readFileSync(cdp.sessionFile, 'utf8'));
    assert.equal(saved.cookies.length, 2);

    const clrRes = await cdp.clearDomains(['xiaohongshu.com']);
    assert.equal(clrRes.ok, true);
    assert.equal(clrRes.cleared, 1);
    const afterClear = JSON.parse(fs.readFileSync(cdp.sessionFile, 'utf8'));
    assert.equal(afterClear.cookies.length, 1);
    assert.equal(afterClear.cookies[0].name, 'z_c0');

    // Inject synced session.json cookies back into running CDP browser (skips expired cookies)
    const futureExp = Math.floor(Date.now() / 1000) + 86400;
    fs.writeFileSync(cdp.sessionFile, JSON.stringify({
      cookies: [
        { name: 'web_session', value: 'from_mac_token', domain: '.xiaohongshu.com', path: '/', expires: futureExp, httpOnly: true, secure: true, sameSite: 'Lax' },
        { name: 'expired_tok', value: 'old', domain: '.xiaohongshu.com', path: '/', expires: 1000, httpOnly: true, secure: true, sameSite: 'Lax' },
      ],
      origins: [],
    }), 'utf8');
    const injRes = await cdp.importCookiesFromSessionFile({ domains: ['xiaohongshu.com'] });
    assert.equal(injRes.ok, true);
    assert.equal(injRes.deferred, false);
    assert.equal(injRes.injected, 1);
    assert.ok(mockCookies.some((c) => c.name === 'web_session' && c.value === 'from_mac_token'));

    // Pending lazy injection: mark pending, then flushPendingCookies injects and clears marker
    cdp.markPendingCookieInject({ reason: 'starlink:Mac' });
    assert.equal(cdp.hasPendingCookieInject(), true);
    const flushRes = await cdp.flushPendingCookies();
    assert.equal(flushRes.ok, true);
    assert.equal(flushRes.flushed, true);
    assert.equal(cdp.hasPendingCookieInject(), false);

    const stopRes = await cdp.stop();
    assert.equal(stopRes.ok, true);
    assert.equal(browserClosed, true);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CdpBrowserManager 离线时延迟标记待注入，避免后台弹窗', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mchub-cdp-offline-'));
  try {
    const cdp = new CdpBrowserManager({ port: 1, sessionHome: tmp });
    fs.mkdirSync(path.dirname(cdp.sessionFile), { recursive: true });
    fs.writeFileSync(cdp.sessionFile, JSON.stringify({
      cookies: [{ name: 'SESSDATA', value: 'bili_mac', domain: '.bilibili.com', path: '/', expires: Math.floor(Date.now() / 1000) + 86400 }],
      origins: [],
    }), 'utf8');
    const res = await cdp.importCookiesFromSessionFile({ reason: 'starlink:MacBook Pro' });
    assert.equal(res.ok, true);
    assert.equal(res.deferred, true);
    assert.equal(cdp.hasPendingCookieInject(), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
