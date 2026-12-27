'use strict';

// Cross-Platform MCP Server (JSON-RPC 2.0) for MediaCrawler + Media Login Hub
// Supports both Stdio transport (Windows/macOS/Linux) and Streamable HTTP (POST /mcp).

const crypto = require('crypto');

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = {
  name: 'mediacrawler-mcp-hub',
  title: 'MediaCrawler · 媒体登录与抓取中枢',
  version: '1.0.0',
};

const INSTRUCTIONS = [
  'MediaCrawler MCP Hub 统一管理多平台共享浏览器登录态（CDP 端口 9225，跨 Windows/macOS/Linux 一次扫码所有 AI 共用）与 MediaCrawler 批量抓取能力。',
  '推荐调用流程：',
  '1. 先调用 media_status 查看各平台是否已登录、Session 有效期、24h 风控灯和开关状态。',
  '2. 如果目标平台未登录或提示 NEED_LOGIN / AUTH_EXPIRED，调用 media_login_browser(platform=...) 弹出共享浏览器登录页请用户扫码，完成后可调用 media_check_platform 或 media_status(force=true) 同步 Cookie。',
  '3. 调用 media_crawl 对小红书(xhs)/抖音(dy)/快手(ks)/B站(bili)/微博(wb)/贴吧(tieba)/知乎(zhihu)执行 search/detail/creator 抓取；批量或抓评论时使用 async=true 立即返回 jobId，再用 media_crawl_status 拉取完整 JSON 结果。',
  '4. 若本机安装了 Agent Reach，也可用 media_reach_search 快速检索 X/Twitter、Reddit、V2EX、GitHub、YouTube、BOSS直聘、雪球等平台。',
].join('\n');

const TOOLS = [
  {
    name: 'media_status',
    description: '查看各媒体平台（小红书/B站/抖音/知乎/微博/快手/贴吧及 Agent Reach 扩展平台）的登录态、Cookie 有效期、重复凭证告警、24h 风控灯、熔断状态、开关状态与共享浏览器(CDP 9225)运行情况',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: '是否强制从共享浏览器同步最新 Cookie 并全量刷新状态，默认 false' },
        platform: { type: 'string', description: '可选：只看单个平台，如 xhs / xiaohongshu / zhihu / bili / dy / wb / ks / tieba' },
      },
    },
  },
  {
    name: 'media_crawl',
    description: '复用共享浏览器(CDP 9225)运行 MediaCrawler 抓取小红书/抖音/快手/B站/微博/贴吧/知乎内容（自动注入 NO_PROXY/UTF-8、串行队列防撞车、10s 同平台冷却、熔断保护与风控记录）。同步模式直接返回解析后的 contents 列表；抓评论或 max_notes>30 时默认自动走异步模式返回 jobId，再用 media_crawl_status 获取结果',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          enum: ['xhs', 'dy', 'ks', 'bili', 'wb', 'tieba', 'zhihu', 'xiaohongshu', 'douyin', 'kuaishou', 'bilibili', 'weibo'],
          description: '目标平台代码或名称',
        },
        keywords: { type: 'string', description: 'search 模式搜索关键词，多个关键词用英文逗号分隔' },
        type: { type: 'string', enum: ['search', 'detail', 'creator'], description: '抓取模式：search（默认）/ detail / creator' },
        max_notes: { type: 'number', description: '每个关键词最多抓取的帖子/视频数量，默认 15（范围 1-200）' },
        start_page: { type: 'number', description: '起始页码，默认 1' },
        get_comment: { type: 'boolean', description: '是否抓取一级评论，默认 false（为 true 时默认启用异步模式防超时）' },
        max_comments: { type: 'number', description: '单帖最多抓取评论数，默认 10（范围 1-100）' },
        get_sub_comment: { type: 'boolean', description: '是否抓取二级回复评论，默认 false' },
        specified_id: { type: 'string', description: 'detail 模式必填：帖子/视频 URL 或 ID，多个用英文逗号分隔' },
        creator_id: { type: 'string', description: 'creator 模式必填：创作者主页 URL 或 ID，多个用英文逗号分隔' },
        sort_type: { type: 'string', enum: ['popularity_descending', 'general', 'time_descending'], description: '小红书排序方式：popularity_descending（高赞热门，默认）/ general（综合）/ time_descending（最新）' },
        xhs_international: { type: 'boolean', description: '可选：是否强制走海外版小红书 rednote.com（不传则根据已保存 Cookie 自动识别）' },
        async: { type: 'boolean', description: '是否异步后台执行并立即返回 jobId（默认：get_comment=true 或 max_notes>30 时为 true）' },
        read_rows: { type: 'number', description: '同步模式下直接在响应里返回多少条解析后的内容，默认 20（最大 100）' },
        save_data_path: { type: 'string', description: '可选：自定义 JSONL 保存目录' },
      },
      required: ['platform'],
    },
  },
  {
    name: 'media_crawl_status',
    description: '查询 media_crawl 异步抓取任务的进度与结果；完成后直接返回解析好的 contents（帖子/视频）和 comments（评论）列表。不传 job_id 则列出最近任务',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'media_crawl 返回的 jobId；不传则列出最近 15 个任务' },
        read_rows: { type: 'number', description: '完成后最多返回多少条内容与评论，默认 30（最大 200）' },
      },
    },
  },
  {
    name: 'media_login_browser',
    description: '拉起共享浏览器(CDP 9225)并直接打开指定平台的登录页让用户扫码登录（若存在失效/冲突 Cookie 会先自动清理）。一次登录后 MediaCrawler、MCP 和所有 AI 客户端共用同一会话',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', description: '平台标识，如 xhs / xiaohongshu / bilibili / douyin / zhihu / weibo / kuaishou / tieba / twitter / reddit' },
        international: { type: 'boolean', description: '小红书专用：是否打开海外版 rednote.com 登录页，默认 false（打开 xiaohongshu.com）' },
      },
      required: ['platform'],
    },
  },
  {
    name: 'media_check_platform',
    description: '从共享浏览器同步最新 Cookie 并校验指定平台的登录状态与凭证有效期',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', description: '平台标识，如 xiaohongshu / bilibili / douyin / zhihu / weibo / kuaishou / tieba' },
      },
      required: ['platform'],
    },
  },
  {
    name: 'media_platform_toggle',
    description: '开启或关闭指定平台的访问开关；关闭后所有抓取和检索工具都会跳过并拒绝访问该平台',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', description: '平台标识，如 xiaohongshu / douyin / zhihu / bilibili' },
        enabled: { type: 'boolean', description: 'true 开启，false 关闭' },
      },
      required: ['platform', 'enabled'],
    },
  },
  {
    name: 'media_browser_control',
    description: '控制共享浏览器(CDP 9225)：查看运行状态(status)、启动唤醒(start)、同步 Cookie 到本地会话文件(sync_cookies)、或安全休眠关闭(stop)',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'start', 'sync_cookies', 'stop'], description: '要执行的动作' },
      },
      required: ['action'],
    },
  },
  {
    name: 'media_reach_search',
    description: '通过本机 Agent Reach CLI（若已安装）快速检索或读取多平台内容（xiaohongshu / bilibili / twitter / reddit / v2ex / github / youtube / boss / linkedin / xueqiu / web），受开关与熔断器保护',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: '渠道名，如 xiaohongshu / bilibili / twitter / reddit / v2ex / github / youtube / web' },
        action: { type: 'string', description: '动作，默认 search（也支持 read / hot / node / jobs）' },
        query: { type: 'string', description: '搜索关键词或 URL' },
        limit: { type: 'number', description: '返回条数，默认 10（最大 30）' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'media_reset_circuit',
    description: '手动重置某平台（或全部平台 all）的风控/登录失效熔断器（例如用户重新扫码登录后立即恢复调用）',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', description: '平台标识或 "all"（默认 "all"）' },
      },
    },
  },
];

function textResult(value) {
  return {
    content: [
      {
        type: 'text',
        text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
      },
    ],
  };
}

function summarizeStatus(snap, platformFilter) {
  const canonicalFilter = platformFilter ? snap.platforms.find((p) => p.id === platformFilter || p.id === require('./media-hub').canonicalPlatform(platformFilter)) : null;
  const list = platformFilter
    ? (canonicalFilter ? [canonicalFilter] : [])
    : snap.platforms;
  return {
    os: `${snap.platform}/${snap.arch}`,
    nodeVersion: snap.nodeVersion,
    sessionHome: snap.sessionHome,
    reachInstalled: snap.reachInstalled,
    mediacrawler: snap.mediacrawler,
    browser: snap.browser,
    summary: {
      total: snap.platforms.length,
      enabled: snap.enabledCount,
      disabled: snap.disabledCount,
      loggedIn: snap.loggedInCount,
      active: snap.activeCount,
    },
    platforms: list.map((p) => ({
      id: p.id,
      name: p.name,
      engine: p.engine,
      enabled: p.enabled,
      loggedIn: p.loggedIn,
      status: p.status,
      session: p.session ? {
        code: p.session.code,
        label: p.session.label,
        authCookies: p.session.authCookies,
        duplicateAuthCookies: p.session.duplicateAuthCookies,
        remainText: p.session.remainText,
        expiresText: p.session.expiresText,
      } : null,
      risk: p.risk || null,
      circuit: p.circuit || null,
    })),
  };
}

async function callTool(hub, name, rawArgs) {
  let args = rawArgs || {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch (e) { args = {}; }
  }
  switch (name) {
    case 'media_status': {
      const snap = await hub.snapshot(!!args.force);
      return textResult(summarizeStatus(snap, args.platform));
    }
    case 'media_crawl': {
      const res = await hub.handleCrawl(args);
      return textResult(res);
    }
    case 'media_crawl_status': {
      const res = hub.crawlStatus(args);
      return textResult(res);
    }
    case 'media_login_browser': {
      const plat = String(args.platform || '').trim();
      if (!plat) throw new Error('缺少 platform 参数');
      const res = await hub.runAction({ op: 'login', channel: plat, international: !!args.international, direct: true });
      return textResult({
        ok: res.actionOk !== false,
        platform: plat,
        message: res.message,
        browser: res.browser,
      });
    }
    case 'media_check_platform': {
      const plat = String(args.platform || '').trim();
      if (!plat) throw new Error('缺少 platform 参数');
      const res = await hub.runAction({ op: 'check', channel: plat });
      const canon = require('./media-hub').canonicalPlatform(plat);
      const item = (res.platforms || []).find((p) => p.id === canon) || null;
      return textResult({
        ok: res.actionOk !== false,
        platform: canon,
        message: res.message,
        loggedIn: item ? item.loggedIn : false,
        session: item ? item.session : null,
        risk: item ? item.risk : null,
      });
    }
    case 'media_platform_toggle': {
      const plat = String(args.platform || '').trim();
      if (!plat) throw new Error('缺少 platform 参数');
      const res = await hub.runAction({ op: 'toggle', channel: plat, enabled: !!args.enabled });
      return textResult({ ok: res.actionOk !== false, platform: plat, enabled: !!args.enabled, message: res.message });
    }
    case 'media_browser_control': {
      const action = String(args.action || 'status').trim();
      if (action === 'status') {
        return textResult(await hub.cdp.status());
      }
      if (action === 'start') {
        const res = await hub.runAction({ op: 'browserSetup' });
        return textResult({ ok: res.actionOk !== false, message: res.message, browser: res.browser });
      }
      if (action === 'sync_cookies') {
        const res = await hub.runAction({ op: 'syncCookies' });
        return textResult({ ok: res.actionOk !== false, message: res.message });
      }
      if (action === 'stop') {
        const res = await hub.runAction({ op: 'browserStop' });
        return textResult({ ok: res.actionOk !== false, message: res.message, browser: res.browser });
      }
      throw new Error('不支持的 action：' + action);
    }
    case 'media_reach_search': {
      const res = await hub.enqueue(require('./media-hub').canonicalPlatform(args.channel || ''), () => hub.reachSearch(args));
      return textResult(res);
    }
    case 'media_reset_circuit': {
      const res = hub.resetCircuit(args.platform || 'all');
      return textResult(res);
    }
    default:
      throw new Error('未知工具：' + name);
  }
}

async function handleJsonRpc(hub, msg) {
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: msg && msg.id != null ? msg.id : null, error: { code, message } });

  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return err(-32600, 'Invalid Request');
  }
  // JSON-RPC Notification (no id) -> no response
  if (msg.id == null) {
    return null;
  }

  const params = msg.params || {};
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: params.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'resources/list':
      return ok({ resources: [] });
    case 'prompts/list':
      return ok({ prompts: [] });
    case 'tools/call':
      try {
        return ok(await callTool(hub, params.name, params.arguments));
      } catch (e) {
        return ok({
          content: [{ type: 'text', text: '出错：' + (e && e.message ? e.message : String(e)) }],
          isError: true,
        });
      }
    default:
      return err(-32601, 'Method not found: ' + msg.method);
  }
}

function safeTokenEq(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function routeHttp(hub, options, req, res) {
  const opts = options || {};
  const token = String(opts.token || '').trim();
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, Accept',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    return res.end();
  }
  if (token) {
    const got = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
    if (!safeTokenEq(got, token)) {
      res.writeHead(401, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'WWW-Authenticate': 'Bearer' }, cors));
      return res.end(JSON.stringify({ error: 'Unauthorized: invalid or missing Bearer token' }));
    }
  }
  if (req.method !== 'POST') {
    res.writeHead(405, Object.assign({ Allow: 'POST, OPTIONS' }, cors));
    return res.end('Method Not Allowed');
  }
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 4e6) req.destroy();
  });
  req.on('end', async () => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch (e) {
      res.writeHead(400, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors));
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
    }
    try {
      const out = Array.isArray(parsed)
        ? (await Promise.all(parsed.map((item) => handleJsonRpc(hub, item)))).filter(Boolean)
        : await handleJsonRpc(hub, parsed);
      if (!out || (Array.isArray(out) && out.length === 0)) {
        res.writeHead(202, cors);
        return res.end();
      }
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors));
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(500, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors));
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed && parsed.id != null ? parsed.id : null, error: { code: -32603, message: e.message } }));
    }
  });
}

module.exports = {
  PROTOCOL_VERSION,
  SERVER_INFO,
  INSTRUCTIONS,
  TOOLS,
  callTool,
  handleJsonRpc,
  routeHttp,
};
