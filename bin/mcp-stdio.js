#!/usr/bin/env node
'use strict';

// Cross-Platform Stdio MCP Server (Windows / macOS / Linux)
//
// Usage:
//   Standalone (default, zero pre-started daemon needed):
//     node bin/mcp-stdio.js
//   Proxy to a running HTTP Media Hub (shares in-memory queue & Web UI logs):
//     node bin/mcp-stdio.js --url http://127.0.0.1:18787
//     MEDIA_HUB_URL=http://127.0.0.1:18787 MEDIA_HUB_TOKEN=secret node bin/mcp-stdio.js

const http = require('http');
const https = require('https');
const readline = require('readline');

// CRITICAL: Never let stray console.log() pollute JSON-RPC stdout on Windows/macOS/Linux
console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);

const MediaHub = require('../lib/media-hub');
const { handleJsonRpc } = require('../lib/mcp-server');
const { cleanupAllChildren } = require('../lib/platform-env');

function parseArgs(argv) {
  const opts = {
    url: process.env.MEDIA_HUB_URL || '',
    token: process.env.MEDIA_HUB_TOKEN || '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) {
      opts.url = argv[++i];
    } else if (a.startsWith('--url=')) {
      opts.url = a.slice(6);
    } else if (a === '--token' && argv[i + 1]) {
      opts.token = argv[++i];
    } else if (a.startsWith('--token=')) {
      opts.token = a.slice(8);
    } else if (/^https?:\/\//i.test(a) && !opts.url) {
      opts.url = a;
    }
  }
  return opts;
}

// Raw http/https POST helper — bypasses system HTTP proxies for localhost on Windows/macOS
function postJsonRpc(baseUrl, token, line) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl.replace(/\/+$/, '') + '/mcp');
    const mod = u.protocol === 'https:' ? https : http;
    const bodyBuf = Buffer.from(line, 'utf8');
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Accept': 'application/json, text/event-stream',
      'Content-Length': bodyBuf.length,
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname === 'localhost' ? '127.0.0.1' : u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers,
      timeout: 300000,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode === 202) return resolve(null);
        if (res.statusCode && res.statusCode >= 400) {
          return reject(new Error(`HTTP ${res.statusCode}: ${raw.slice(0, 160)}`));
        }
        resolve(raw);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
    req.write(bodyBuf);
    req.end();
  });
}

function writeOut(objOrStr) {
  const s = typeof objOrStr === 'string'
    ? objOrStr.replace(/\r?\n/g, ' ')
    : JSON.stringify(objOrStr);
  process.stdout.write(s + '\n');
}

function startStdio() {
  const opts = parseArgs(process.argv.slice(2));
  const hub = opts.url ? null : new MediaHub().init();

  process.stdin.setEncoding('utf8');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();

  rl.on('line', (raw) => {
    const line = String(raw || '').replace(/^\uFEFF/, '').trim();
    if (!line) return;
    // 各条并行处理：抓取时 ping 和别的工具照样能答；队列只用来在退出前等全部答完
    queue = Promise.all([queue, (async () => {
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch (e) {
        writeOut({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }

      if (opts.url) {
        try {
          const text = await postJsonRpc(opts.url, opts.token, line);
          if (text) writeOut(text);
        } catch (e) {
          if (parsed && parsed.id != null) {
            writeOut({
              jsonrpc: '2.0',
              id: parsed.id,
              error: { code: -32000, message: `连不上 Media Hub (${opts.url})：${e.message}` },
            });
          }
        }
        return;
      }

      try {
        const out = Array.isArray(parsed)
          ? (await Promise.all(parsed.map((item) => handleJsonRpc(hub, item)))).filter(Boolean)
          : await handleJsonRpc(hub, parsed);
        if (out && (!Array.isArray(out) || out.length > 0)) {
          writeOut(out);
        }
      } catch (e) {
        if (parsed && parsed.id != null) {
          writeOut({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: e && e.message ? e.message : String(e) },
          });
        }
      }
    })()]);
  });

  const shutdown = () => {
    if (hub) hub.close();
    cleanupAllChildren();
  };
  rl.on('close', () => {
    queue.finally(() => {
      shutdown();
      process.stdout.write('', () => process.exit(0));   // macOS 上管道是异步的，写完再退，否则长回复被截断
    });
  });
  process.on('SIGINT', () => { shutdown(); process.exit(0); });
  process.on('SIGTERM', () => { shutdown(); process.exit(0); });
}

if (require.main === module) {
  startStdio();
}

module.exports = { parseArgs, postJsonRpc, startStdio };
