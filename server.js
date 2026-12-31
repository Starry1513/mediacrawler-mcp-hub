#!/usr/bin/env node
'use strict';

// Standalone Media Login Hub & MediaCrawler MCP HTTP Server
// Serves:
//   - Web Dashboard:      GET  /  (or /media)
//   - REST API:           /api/media/*
//   - MCP Config Helper:  GET  /api/mcp/config
//   - Streamable HTTP MCP: POST /mcp

const fs = require('fs');
const http = require('http');
const path = require('path');
const MediaHub = require('./lib/media-hub');
const { getResearchEngine } = require('./lib/research-engine');
const { routeHttp } = require('./lib/mcp-server');
const { ROOT_DIR, cleanupAllChildren, formatMcpPathForOs } = require('./lib/platform-env');

function parseServerArgs(argv) {
  const opts = {
    host: process.env.MEDIA_HUB_HOST || process.env.HOST || '127.0.0.1',
    port: Number(process.env.MEDIA_HUB_PORT || process.env.PORT || 18787),
    token: process.env.MEDIA_HUB_TOKEN || '',
    open: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) opts.port = Number(a.slice(7));
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (a.startsWith('--host=')) opts.host = a.slice(7);
    else if (a === '--token' && argv[i + 1]) opts.token = argv[++i];
    else if (a.startsWith('--token=')) opts.token = a.slice(8);
    else if (a === '--open') opts.open = true;
  }
  return opts;
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, maxBytes = 1e6) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function isLoopbackAddress(addr) {
  const ip = String(addr || '').replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function buildMcpSnippets(host, port, token) {
  const stdioScript = path.join(ROOT_DIR, 'bin', 'mcp-stdio.js');
  const winScript = process.platform === 'win32'
    ? formatMcpPathForOs(stdioScript, 'windows')
    : 'C:\\path\\to\\mediacrawler-mcp-hub\\bin\\mcp-stdio.js';
  const macScript = process.platform === 'win32'
    ? '/path/to/mediacrawler-mcp-hub/bin/mcp-stdio.js'
    : formatMcpPathForOs(stdioScript, 'posix');
  const httpHost = (host === '0.0.0.0' || host === '::') ? '127.0.0.1' : host;
  const httpUrl = `http://${httpHost}:${port}/mcp`;

  const stdioWindows = {
    mcpServers: {
      'mediacrawler-hub': {
        command: 'node',
        args: [winScript],
      },
    },
  };
  const stdioWindowsProxy = {
    mcpServers: {
      'mediacrawler-hub': {
        command: 'node',
        args: [winScript, '--url', `http://${httpHost}:${port}`],
      },
    },
  };
  const stdioMac = {
    mcpServers: {
      'mediacrawler-hub': {
        command: 'node',
        args: [macScript],
      },
    },
  };
  const httpConfig = {
    mcpServers: {
      'mediacrawler-hub': Object.assign(
        { url: httpUrl },
        token ? { headers: { Authorization: `Bearer ${token}` } } : {}
      ),
    },
  };
  return {
    os: process.platform,
    rootDir: ROOT_DIR,
    stdioScript,
    httpUrl,
    hasToken: !!token,
    stdioWindows,
    stdioWindowsProxy,
    stdioMac,
    httpConfig,
  };
}

function createServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = options.port != null ? Number(options.port) : 18787;
  const token = String(options.token || '').trim();
  const hub = options.hub || new MediaHub(options.hubOptions || {}).init();
  const uiIndexPath = path.join(ROOT_DIR, 'ui', 'index.html');

  const checkApiAuth = (req, urlObj) => {
    const authHdr = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
    const qTok = urlObj.searchParams.get('k') || req.headers['x-hub-token'] || '';
    const hasToken = token && (authHdr === token || qTok === token);
    if (token) return hasToken;
    // Without configured token, only allow loopback requests
    return isLoopbackAddress(req.socket.remoteAddress);
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    // 1. Streamable HTTP MCP endpoint
    if (pathname === '/mcp') {
      if (!token && !isLoopbackAddress(req.socket.remoteAddress)) {
        return sendJson(res, 403, { error: 'Non-loopback MCP requires MEDIA_HUB_TOKEN' });
      }
      return routeHttp(hub, { token }, req, res);
    }

    // 2. Health endpoint
    if (pathname === '/api/health') {
      const cdpSt = await hub.cdp.status();
      const corpusStats = hub.corpus ? hub.corpus.getGlobalStats() : null;
      return sendJson(res, 200, {
        ok: true,
        name: 'mediacrawler-mcp-hub',
        version: '2.0.0',
        os: process.platform,
        node: process.version,
        cdpPort: hub.cdpPort,
        browserRunning: cdpSt.running,
        corpus: corpusStats,
      });
    }

    // 3. Web Dashboard HTML
    if (pathname === '/' || pathname === '/media' || pathname === '/index.html') {
      if (!checkApiAuth(req, urlObj)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Forbidden: invalid token or non-loopback access');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(uiIndexPath).pipe(res);
    }

    // 4. Platform SVG Icons
    if (pathname.startsWith('/api/media/icon/')) {
      return hub.serveIcon(path.basename(pathname, '.svg'), res);
    }

    // 5. MCP Config Generator API
    if (pathname === '/api/mcp/config') {
      if (!checkApiAuth(req, urlObj)) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
      const addr = server.address();
      const actualPort = (addr && typeof addr === 'object' && addr.port) ? addr.port : port;
      return sendJson(res, 200, Object.assign({ ok: true }, buildMcpSnippets(host, actualPort, token)));
    }

    // 6. Media Hub REST API
    if (pathname.startsWith('/api/media')) {
      if (!checkApiAuth(req, urlObj)) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
      if (req.method === 'POST' && !token && req.headers['x-media-hub'] !== '1' && req.headers['x-starry'] !== '1') {
        return sendJson(res, 403, { ok: false, error: '缺少 X-Media-Hub: 1 防护头' });
      }
      try {
        if (pathname === '/api/media' && req.method === 'GET') {
          return sendJson(res, 200, Object.assign({ ok: true }, await hub.snapshot(false)));
        }
        if (pathname === '/api/media/refresh') {
          return sendJson(res, 200, Object.assign({ ok: true }, await hub.snapshot(true)));
        }
        if (pathname === '/api/media/progress' && req.method === 'GET') {
          return sendJson(res, 200, Object.assign({ ok: true }, hub.progress()));
        }
        if (pathname === '/api/media/jobs' && req.method === 'GET') {
          const jobId = urlObj.searchParams.get('job_id') || '';
          const readRows = Number(urlObj.searchParams.get('read_rows') || 30);
          return sendJson(res, 200, hub.crawlStatus({ job_id: jobId, read_rows: readRows }));
        }
        if (pathname === '/api/media/action' && req.method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, Object.assign({ ok: true }, await hub.runAction(body)));
        }
        if (pathname === '/api/media/crawl' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const result = await hub.handleCrawl(body);
          return sendJson(res, 200, result);
        }
        if (pathname === '/api/media/report' && req.method === 'POST') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, Object.assign({ ok: true }, await hub.reportEvent(body)));
        }
        return sendJson(res, 404, { ok: false, error: 'Not Found: ' + pathname });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e && e.message ? e.message : String(e) });
      }
    }

    // 7. V2 Corpus & Research Sessions REST API
    if (pathname.startsWith('/api/corpus')) {
      if (!checkApiAuth(req, urlObj)) return sendJson(res, 403, { ok: false, error: 'Forbidden' });
      if (req.method === 'POST' && !token && req.headers['x-media-hub'] !== '1' && req.headers['x-starry'] !== '1') {
        return sendJson(res, 403, { ok: false, error: '缺少 X-Media-Hub: 1 防护头' });
      }
      try {
        const eng = getResearchEngine(hub);
        if (pathname === '/api/corpus/stats' && req.method === 'GET') {
          return sendJson(res, 200, Object.assign({ ok: true }, eng.corpus.getGlobalStats()));
        }
        if (pathname === '/api/corpus/sessions' && req.method === 'GET') {
          return sendJson(res, 200, { ok: true, sessions: eng.sessions.list(30), stats: eng.corpus.getGlobalStats() });
        }
        if (pathname === '/api/corpus/overview' && req.method === 'GET') {
          const sid = urlObj.searchParams.get('session_id') || '';
          return sendJson(res, 200, Object.assign({ ok: true }, eng.corpus.getSessionOverview(sid)));
        }
        if (pathname === '/api/corpus/query' && req.method === 'GET') {
          const q = {
            session_id: urlObj.searchParams.get('session_id') || '',
            platform: urlObj.searchParams.get('platform') || '',
            keyword: urlObj.searchParams.get('keyword') || '',
            min_likes: Number(urlObj.searchParams.get('min_likes') || 0),
            max_ad_risk: urlObj.searchParams.has('max_ad_risk') && urlObj.searchParams.get('max_ad_risk') !== '' ? Number(urlObj.searchParams.get('max_ad_risk')) : undefined,
            only_flag: urlObj.searchParams.get('only_flag') || '',
            sort: urlObj.searchParams.get('sort') || 'quality',
            limit: Number(urlObj.searchParams.get('limit') || 30),
            offset: Number(urlObj.searchParams.get('offset') || 0),
            include_top_comments: Number(urlObj.searchParams.get('include_top_comments') || 2),
          };
          return sendJson(res, 200, Object.assign({ ok: true }, eng.corpus.queryCorpus(q)));
        }
        if (pathname === '/api/corpus/resume' && req.method === 'POST') {
          const body = await readJsonBody(req);
          if (!body.session_id) throw new Error('缺少 session_id');
          const resData = await eng.router.resumeSession(body.session_id, { execute: body.execute !== false, platformFilter: body.platform || '' });
          return sendJson(res, 200, resData);
        }
        return sendJson(res, 404, { ok: false, error: 'Not Found: ' + pathname });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e && e.message ? e.message : String(e) });
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  return { server, hub, host, port };
}

if (require.main === module) {
  const opts = parseServerArgs(process.argv.slice(2));
  const { server, hub } = createServer(opts);
  const openBrowser = (url) => {
    const { spawn } = require('child_process');
    const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  };
  server.on('error', (e) => {
    if (e.code !== 'EADDRINUSE') throw e;
    const url = `http://127.0.0.1:${opts.port}`;
    console.log(`\n✦ 已经有一个在运行了（可能是群星带起来的），直接用它：${url}\n`);
    if (opts.open) openBrowser(url);
    setTimeout(() => process.exit(0), 800);
  });
  server.listen(opts.port, opts.host, () => {
    const addr = server.address();
    const listenPort = (addr && typeof addr === 'object') ? addr.port : opts.port;
    const baseUrl = `http://${opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host}:${listenPort}`;
    console.log(`\n✦ MediaCrawler MCP Hub 已启动`);
    console.log(`  Web 登录中枢 : ${baseUrl}`);
    console.log(`  HTTP MCP 接口: ${baseUrl}/mcp`);
    console.log(`  Stdio MCP    : node "${path.join(ROOT_DIR, 'bin', 'mcp-stdio.js')}"`);
    console.log(`  共享浏览器CDP: http://127.0.0.1:${hub.cdpPort}\n`);

    if (opts.open) openBrowser(baseUrl);
  });

  const stop = () => {
    hub.close();
    cleanupAllChildren();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

module.exports = { createServer, buildMcpSnippets, parseServerArgs };
