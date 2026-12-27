#!/usr/bin/env node
'use strict';

// Cross-Platform CLI for MediaCrawler MCP Hub (Windows / macOS / Linux)

const path = require('path');
const MediaHub = require('../lib/media-hub');
const { createServer, buildMcpSnippets } = require('../server');
const {
  ROOT_DIR,
  resolveMediaCrawlerRunner,
  detectBrowserExecutables,
  findAgentReachBinary,
  cleanupAllChildren,
} = require('../lib/platform-env');

function printHelp() {
  console.log(`
MediaCrawler MCP Hub — 跨平台媒体登录中枢 & MediaCrawler MCP (Windows / macOS / Linux)

用法:
  node bin/cli.js start [--port 18787] [--host 127.0.0.1] [--open]   启动 Web 登录中枢与 HTTP MCP
  node bin/cli.js mcp [--url http://127.0.0.1:18787]                 启动标准 Stdio MCP Server
  node bin/cli.js check                                              检查 Node/Python/uv/Chrome/MediaCrawler 环境
  node bin/cli.js status [--force]                                   查看 19 平台登录态与风控状态
  node bin/cli.js login <platform> [--intl]                          打开共享浏览器(9225)扫码登录指定平台
  node bin/cli.js crawl <platform> <keywords> [--max 15] [--comment] 命令行执行 MediaCrawler 抓取
  node bin/cli.js mcp-config [windows|macos|http]                    打印可直接粘贴到 AI 客户端的 MCP JSON
`);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || 'help';

  if (cmd === 'help' || cmd === '-h' || cmd === '--help') {
    printHelp();
    return;
  }

  if (cmd === 'mcp') {
    process.argv = [process.argv[0], path.join(ROOT_DIR, 'bin', 'mcp-stdio.js'), ...argv.slice(1)];
    require('./mcp-stdio').startStdio();
    return;
  }

  if (cmd === 'start') {
    const portIdx = argv.indexOf('--port');
    const hostIdx = argv.indexOf('--host');
    const port = portIdx >= 0 && argv[portIdx + 1] ? Number(argv[portIdx + 1]) : Number(process.env.MEDIA_HUB_PORT || 18787);
    const host = hostIdx >= 0 && argv[hostIdx + 1] ? argv[hostIdx + 1] : (process.env.MEDIA_HUB_HOST || '127.0.0.1');
    const open = argv.includes('--open');
    const { server, hub } = createServer({ host, port, token: process.env.MEDIA_HUB_TOKEN || '' });
    server.listen(port, host, () => {
      const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
      console.log(`✦ MediaCrawler MCP Hub: ${url}  (MCP: ${url}/mcp)`);
      if (open) {
        const { spawn } = require('child_process');
        if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
        else if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
      }
    });
    process.on('SIGINT', () => { hub.close(); cleanupAllChildren(); server.close(() => process.exit(0)); });
    return;
  }

  if (cmd === 'check') {
    const hub = new MediaHub();
    const runner = resolveMediaCrawlerRunner(hub.mcDir);
    const browsers = detectBrowserExecutables(hub.sessionHome);
    const cdpSt = await hub.cdp.status();
    const report = {
      os: `${process.platform}/${process.arch}`,
      node: process.version,
      rootDir: ROOT_DIR,
      sessionHome: hub.sessionHome,
      cdpPort: hub.cdpPort,
      browserRunning: cdpSt.running,
      detectedBrowsers: browsers,
      mediacrawlerDir: hub.mcDir,
      mediacrawlerRunner: runner,
      agentReachInstalled: !!findAgentReachBinary(),
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === 'mcp-config') {
    const mode = (argv[1] || (process.platform === 'win32' ? 'windows' : 'macos')).toLowerCase();
    const s = buildMcpSnippets('127.0.0.1', Number(process.env.MEDIA_HUB_PORT || 18787), process.env.MEDIA_HUB_TOKEN || '');
    const picked = mode === 'windows' ? s.stdioWindows : mode === 'http' ? s.httpConfig : s.stdioMac;
    console.log(JSON.stringify(picked, null, 2));
    return;
  }

  const hub = new MediaHub();
  try {
    if (cmd === 'status') {
      const snap = await hub.snapshot(argv.includes('--force'));
      console.log(JSON.stringify({
        browser: snap.browser,
        mediacrawler: snap.mediacrawler,
        loggedInCount: snap.loggedInCount,
        platforms: snap.platforms.map((p) => ({
          id: p.id,
          name: p.name,
          engine: p.engine,
          enabled: p.enabled,
          loggedIn: p.loggedIn,
          sessionCode: p.session ? p.session.code : 'NONE',
          remainText: p.session ? p.session.remainText : null,
        })),
      }, null, 2));
      return;
    }

    if (cmd === 'login') {
      const plat = argv[1];
      if (!plat) throw new Error('用法: node bin/cli.js login <platform> [--intl]');
      const res = await hub.runAction({ op: 'login', channel: plat, international: argv.includes('--intl'), direct: true });
      console.log(res.message);
      return;
    }

    if (cmd === 'crawl') {
      const plat = argv[1];
      const keywords = argv[2];
      if (!plat || !keywords) throw new Error('用法: node bin/cli.js crawl <platform> <keywords> [--max 15] [--comment]');
      const maxIdx = argv.indexOf('--max');
      const maxNotes = maxIdx >= 0 && argv[maxIdx + 1] ? Number(argv[maxIdx + 1]) : 15;
      const getComment = argv.includes('--comment');
      const res = await hub.crawl({ platform: plat, keywords, max_notes: maxNotes, get_comment: getComment });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }

    console.error('未知命令：' + cmd);
    printHelp();
    process.exitCode = 1;
  } finally {
    hub.close();
    cleanupAllChildren();
  }
}

main().catch((err) => {
  console.error('Error:', err.message || err);
  process.exit(1);
});
