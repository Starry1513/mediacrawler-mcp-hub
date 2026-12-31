'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MediaHub = require('../lib/media-hub');
const { formatMcpPathForOs, buildSubprocessEnv } = require('../lib/platform-env');

function makeTempHub() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mchub-test-'));
  const sessionHome = path.join(tmp, 'session-home');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(path.join(sessionHome, 'browser'), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const hub = new MediaHub({ sessionHome, dataDir, cooldownMs: 0 });
  return { tmp, sessionHome, dataDir, hub };
}

test('MediaHub 熔断器：NEED_LOGIN 立即熔断、crawl_ok 恢复、TIMEOUT 指数退避', () => {
  const { tmp, hub } = makeTempHub();
  try {
    assert.equal(hub.checkCircuit('xiaohongshu'), null);

    hub.recordCircuitResult('xiaohongshu', 'auth_expired', 'NEED_LOGIN');
    const blocked = hub.checkCircuit('xhs');
    assert.ok(blocked, '应命中登录失效熔断');
    assert.equal(blocked.code, 'NEED_LOGIN');
    assert.equal(blocked.reason, 'auth_expired');

    hub.recordCircuitResult('xiaohongshu', 'crawl_ok', 'OK');
    assert.equal(hub.checkCircuit('xiaohongshu'), null, '成功后应解除熔断');

    hub.recordCircuitResult('bilibili', 'upstream_broken', 'TIMEOUT');
    const b1 = hub.checkCircuit('bilibili');
    assert.ok(b1 && b1.retryAfterSec >= 10 && b1.retryAfterSec <= 16, '首次超时退避约 15s');

    hub.recordCircuitResult('bilibili', 'upstream_broken', 'TIMEOUT');
    const b2 = hub.checkCircuit('bilibili');
    assert.ok(b2 && b2.retryAfterSec >= 25 && b2.retryAfterSec <= 32, '二次超时退避约 30s');

    hub.resetCircuit('bilibili');
    assert.equal(hub.checkCircuit('bilibili'), null, '手动 resetCircuit 应立即解除');
  } finally {
    hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MediaHub snapshot(true) 具备 Single-flight 防重入能力', async () => {
  const { tmp, hub } = makeTempHub();
  try {
    let calls = 0;
    hub._fetchFullSnapshot = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 30));
      const snap = { installed: true, platforms: [], activeCount: 0, enabledCount: 0, disabledCount: 0, loggedInCount: 0 };
      hub.cache = snap;
      hub.cacheAt = Date.now();
      return snap;
    };
    const [a, b, c] = await Promise.all([hub.snapshot(true), hub.snapshot(true), hub.snapshot(true)]);
    assert.equal(calls, 1, '并发 3 次全量刷新应合并为 1 次');
    assert.equal(a, b);
    assert.equal(b, c);
  } finally {
    hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MediaHub readSessionMeta 准确识别有效会话、重复凭证、AUTH_EXPIRED 与海外版小红书', () => {
  const { tmp, sessionHome, hub } = makeTempHub();
  try {
    const futureExp = Math.floor(Date.now() / 1000) + 86400 * 15;
    const sessFile = path.join(sessionHome, 'browser', 'session.json');
    fs.writeFileSync(sessFile, JSON.stringify({
      cookies: [
        { name: 'web_session', value: 'tok1', domain: '.rednote.com', path: '/', expires: futureExp },
        { name: 'web_session', value: 'tok2', domain: '.rednote.com', path: '/api', expires: futureExp },
        { name: 'z_c0', value: 'zhihu-tok', domain: '.zhihu.com', path: '/', expires: futureExp },
      ],
      origins: [],
    }), 'utf8');

    const meta = hub.readSessionMeta();
    assert.equal(meta.byPlatform.xiaohongshu.code, 'ACTIVE');
    assert.deepEqual(meta.byPlatform.xiaohongshu.duplicateAuthCookies, ['web_session']);
    assert.equal(meta.byPlatform.zhihu.code, 'ACTIVE');
    assert.equal(meta.byPlatform.douyin.code, 'NONE');

    // Auto-detect rednote.com
    const oldEnv = process.env.MC_XHS_INTERNATIONAL;
    delete process.env.MC_XHS_INTERNATIONAL;
    try {
      assert.equal(hub._resolveXhsInternational(undefined), true);
      assert.equal(hub._resolveXhsInternational(false), false);
    } finally {
      if (oldEnv !== undefined) process.env.MC_XHS_INTERNATIONAL = oldEnv;
    }

    // AUTH_EXPIRED overrides ACTIVE when risk event is newer than session_reuse.at
    const futureIso = new Date(Date.now() + 60000).toISOString();
    const expiredMeta = hub.readSessionMeta({
      xiaohongshu: {
        req24h: 1,
        fail24h: 1,
        latest: { ts: futureIso, source: 'mediacrawler', event: 'auth_expired', code: 'NEED_LOGIN', level: 'bad', label: '登录失效', detail: 'login wall' },
      },
    });
    assert.equal(expiredMeta.byPlatform.xiaohongshu.code, 'AUTH_EXPIRED');
  } finally {
    hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MediaHub 平台开关持久化与跨平台环境变量注入（Windows UTF-8 / NO_PROXY）', async () => {
  const { tmp, hub } = makeTempHub();
  try {
    hub.cache = { installed: true, platforms: [{ id: 'zhihu', name: '知乎', status: 'ready', supportsLogin: true }], activeCount: 1, enabledCount: 1, disabledCount: 0, loggedInCount: 0 };
    hub.cacheAt = Date.now();

    const offRes = await hub.runAction({ op: 'toggle', channel: 'zhihu', enabled: false });
    assert.equal(offRes.actionOk, true);
    assert.equal(hub.readDisabledSet().has('zhihu'), true);

    await assert.rejects(() => hub.crawl({ platform: 'zhihu', keywords: 'test' }), /已.*关闭/);

    const onRes = await hub.runAction({ op: 'toggle', channel: 'zhihu', enabled: true });
    assert.equal(onRes.actionOk, true);
    assert.equal(hub.readDisabledSet().has('zhihu'), false);

    // Cross-platform env & path checks
    const env = buildSubprocessEnv();
    assert.equal(env.PYTHONUTF8, '1');
    assert.equal(env.PYTHONIOENCODING, 'utf-8');
    assert.match(env.NO_PROXY, /127\.0\.0\.1/);
    assert.equal(formatMcpPathForOs('C:/Users/demo/bin/mcp-stdio.js', 'windows'), 'C:\\Users\\demo\\bin\\mcp-stdio.js');
    assert.equal(formatMcpPathForOs('C:\\Users\\demo\\bin\\mcp-stdio.js', 'posix'), 'C:/Users/demo/bin/mcp-stdio.js');
  } finally {
    hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('crawlGuard：另一台电脑正在抓时本机不抓，其他平台照常', async () => {
  const { tmp, hub } = makeTempHub();
  try {
    hub.crawlGuard = { check: (p) => (p === 'xiaohongshu' ? { message: '小红书 正在 MacBook 上抓取中' } : null) };
    const res = await hub.handleCrawl({ platform: 'xhs', keywords: '测试' });
    assert.equal(res.ok, false);
    assert.equal(res.remoteLocked, true);
    assert.match(res.error, /MacBook/);
    await assert.rejects(hub.handleCrawl({ platform: 'bili' }), /keywords/, 'B站没被锁，应走到参数检查');
  } finally {
    hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('端口上已经有一个在运行时，再启动会提示并正常退出，不报错', async () => {
  const busy = require('node:http').createServer().listen(0, '127.0.0.1');
  await new Promise((r) => busy.once('listening', r));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mchub-busy-'));
  try {
    const r = await new Promise((resolve) => require('node:child_process').execFile(
      process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', String(busy.address().port)],
      { env: { ...process.env, MEDIA_HUB_HOME: tmp }, timeout: 15000 },
      (err, stdout) => resolve({ err, stdout })
    ));
    assert.equal(r.err, null);
    assert.match(r.stdout, /已经有一个在运行/);
  } finally {
    busy.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
