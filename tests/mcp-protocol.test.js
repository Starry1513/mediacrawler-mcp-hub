'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createServer } = require('../server');
const MediaHub = require('../lib/media-hub');

const ROOT = path.resolve(__dirname, '..');

function httpReq(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: Object.assign(
        payload ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length } : {},
        headers
      ),
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Stdio MCP 子进程端到端测试（含 Windows CRLF + UTF-8 BOM + 中文参数）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mchub-stdio-'));
  const sessionHome = path.join(tmp, 'session');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(path.join(sessionHome, 'browser'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'mcp-stdio.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      MEDIA_HUB_HOME: sessionHome,
      MEDIA_HUB_DATA_DIR: dataDir,
      MEDIA_HUB_CDP_PORT: '19991',
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) {
      if (l.trim()) responses.push(JSON.parse(l));
    }
  });

  const waitForCount = async (n, timeoutMs = 10000) => {
    const start = Date.now();
    while (responses.length < n && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(responses.length >= n, `Expected at least ${n} responses, got ${responses.length}`);
  };

  try {
    // 1. Initialize with UTF-8 BOM + Windows CRLF
    child.stdin.write('\uFEFF' + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\r\n');
    // 2. Notification (no id -> must NOT emit any output)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\r\n');
    // 3. Ping
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\r\n');
    // 4. List tools
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\r\n');
    // 5. Call media_platform_toggle
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'media_platform_toggle', arguments: { platform: 'douyin', enabled: false } } }) + '\r\n');
    // 6. Call media_status (single platform)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'media_status', arguments: { platform: 'douyin' } } }) + '\r\n');
    // 7. Call media_crawl on disabled platform -> isError: true
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'media_crawl', arguments: { platform: 'dy', keywords: '工业设计 CAD' } } }) + '\r\n');

    await waitForCount(6, 20000);
    child.stdin.end();
    await new Promise((resolve) => child.once('close', resolve));

    const byId = Object.fromEntries(responses.map((r) => [r.id, r]));
    assert.equal(byId[1].result.serverInfo.name, 'mediacrawler-mcp-hub');
    assert.equal(byId[1].result.protocolVersion, '2025-06-18');
    assert.deepEqual(byId[2].result, {});
    assert.ok(Array.isArray(byId[3].result.tools) && byId[3].result.tools.length >= 9);
    const toolNames = byId[3].result.tools.map((t) => t.name);
    for (const expected of ['media_status', 'media_crawl', 'media_crawl_status', 'media_login_browser', 'media_platform_toggle', 'media_browser_control']) {
      assert.ok(toolNames.includes(expected), `Missing tool ${expected}`);
    }

    const toggleOut = JSON.parse(byId[4].result.content[0].text);
    assert.equal(toggleOut.ok, true);
    assert.equal(toggleOut.enabled, false);

    const statusOut = JSON.parse(byId[5].result.content[0].text);
    assert.equal(statusOut.platforms.length, 1);
    assert.equal(statusOut.platforms[0].id, 'douyin');
    assert.equal(statusOut.platforms[0].enabled, false);

    assert.equal(byId[6].result.isError, true);
    assert.match(byId[6].result.content[0].text, /关闭/);
  } finally {
    try { child.kill(); } catch (e) {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Streamable HTTP MCP (/mcp) + Bearer 鉴权 + Web UI REST API + Windows/macOS 配置生成', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mchub-http-'));
  const hub = new MediaHub({
    sessionHome: path.join(tmp, 'session'),
    dataDir: path.join(tmp, 'data'),
    cdpPort: 19992,
  }).init();
  const token = 'test-secret-token-123';
  const { server } = createServer({ host: '127.0.0.1', port: 0, token, hub });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1. Health check
    const health = await httpReq(port, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    // 2. Unauthorized /mcp rejected with 401
    const unauth = await httpReq(port, 'POST', '/mcp', {}, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(unauth.status, 401);

    // 3. Authorized /mcp initialize + tools/list
    const initRes = await httpReq(port, 'POST', '/mcp', { Authorization: `Bearer ${token}` }, { jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.json.result.serverInfo.name, 'mediacrawler-mcp-hub');

    const listRes = await httpReq(port, 'POST', '/mcp', { Authorization: `Bearer ${token}` }, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(listRes.status, 200);
    assert.ok(listRes.json.result.tools.length >= 9);

    // 4. Web UI HTML & SVG icon
    const htmlRes = await httpReq(port, 'GET', `/?k=${token}`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.raw, /MediaCrawler MCP Hub/);

    const svgRes = await httpReq(port, 'GET', '/api/media/icon/xiaohongshu.svg');
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers['content-type'], /image\/svg\+xml/);

    // 5. MCP Config generator API
    const cfgRes = await httpReq(port, 'GET', '/api/mcp/config', { Authorization: `Bearer ${token}` });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.json.ok, true);
    assert.equal(cfgRes.json.stdioWindows.mcpServers['mediacrawler-hub'].command, 'node');
    assert.match(cfgRes.json.stdioWindows.mcpServers['mediacrawler-hub'].args[0], /\\bin\\mcp-stdio\.js$/);
    assert.match(cfgRes.json.httpConfig.mcpServers['mediacrawler-hub'].url, /\/mcp$/);

    // 6. Stdio Proxy Mode -> forwards JSON-RPC to live HTTP /mcp with Bearer token
    const proxyChild = spawn(process.execPath, [
      path.join(ROOT, 'bin', 'mcp-stdio.js'),
      '--url', `http://127.0.0.1:${port}`,
      '--token', token,
    ], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    const proxyOut = await new Promise((resolve, reject) => {
      let out = '';
      proxyChild.stdout.setEncoding('utf8');
      proxyChild.stdout.on('data', (c) => { out += c; });
      proxyChild.on('error', reject);
      proxyChild.on('close', () => resolve(out));
      proxyChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }) + '\r\n');
      proxyChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }) + '\r\n');
      proxyChild.stdin.end();
    });
    const proxyLines = proxyOut.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(proxyLines.length, 2);
    assert.deepEqual(proxyLines[0].result, {});
    assert.ok(proxyLines[1].result.tools.length >= 9);
  } finally {
    hub.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
