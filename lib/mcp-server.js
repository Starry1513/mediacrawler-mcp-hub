'use strict';

// Cross-Platform MCP Server (JSON-RPC 2.0) for MediaCrawler + Media Login Hub
// Supports both Stdio transport (Windows/macOS/Linux) and Streamable HTTP (POST /mcp).

const crypto = require('crypto');
const MediaHub = require('./media-hub');
const { getResearchEngine } = require('./research-engine');

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = {
  name: 'mediacrawler-mcp-hub',
  title: 'MediaCrawler · AI 融合调研与媒体登录中枢 V2',
  version: '2.0.0',
};

const INSTRUCTIONS = [
  'MediaCrawler MCP Hub V2 将 Agent-Reach 与 MediaCrawler 深度融合为统一数据检索底座 + 本地 SQLite 语料库，并提供向后兼容的底层抓取工具。',
  '推荐 V2 闭环调研流程（优先使用 research_* 与 corpus_* 工具，更省 Token、自带去重、软广信号标旗、预算硬护栏与断点续跑）：',
  '1. 建会话与体检：调用 research_session(action="create", topic=..., tier="quick|standard|deep") 创建带硬配额的调研会话，并配合 media_status 检查目标平台登录与风控状态（standard/deep 档位先向用户简短确认计划）。',
  '2. 宽搜入库：调用 research_search(session_id, platforms, queries, depth="quick|deep")。底层自动在 Agent-Reach 与 MediaCrawler 间选路/降级，共用 9225 热启动锁，结果归一化并打软广信号写入 SQLite，仅返回精简统计与预览。',
  '3. 全景切片：调用 corpus_overview(session_id) 与 corpus_query(...) 按赞数/互动分/关键词/软广信号/争议度切片审阅，绝不一次灌入原始大 JSON。',
  '4. 二轮深挖与验证：对候选目标调用 research_inspect（深挖评论区验证是否翻车/广子）、research_creator（查作者是否纯接广号）、research_search（跨平台搜避雷/踩坑词），仅对高赞纯图帖或核心视频按需调用 research_media_extract（拉字幕/转写/下图读图并回写缓存）。',
  '5. 证据核验交付：最终结论引用前必须调用 corpus_cite(post_ids, comment_ids) 校验每条引用的原话与链接真实存在；如某平台中途掉登录/触发风控，可先局部降级交付，或在用户扫码后用 research_session(action="resume", execute=true) 断点续跑。',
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
  // ==================== V2 Unified Research & Corpus Tools ====================
  {
    name: 'research_session',
    description: '【V2 调研会话与预算管理】创建(create)、查看(status)、列出(list)、断点续跑(resume)或关闭(close)调研会话。内置 quick(速查) / standard(标准) / deep(深度) 三档硬预算配额与断点记录',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'status', 'list', 'resume', 'close'], description: '会话动作，默认 status' },
        session_id: { type: 'string', description: 'status / resume / close 时必填的会话 ID' },
        topic: { type: 'string', description: 'create 时必填：本次调研主题' },
        tier: { type: 'string', enum: ['quick', 'standard', 'deep'], description: '预算档位：quick(速查) / standard(标准，默认) / deep(深度)' },
        execute: { type: 'boolean', description: 'resume 模式下是否立即执行所有待续跑断点，默认 false（仅列出待续跑清单）' },
        platform: { type: 'string', description: 'resume 模式下可选：只续跑指定平台的断点' },
        notes: { type: 'string', description: '可选备注' },
      },
      required: ['action'],
    },
  },
  {
    name: 'research_search',
    description: '【V2 统一跨平台搜索】同时面向 MediaCrawler 与 Agent-Reach 自动选路与安全降级（共用 9225 冷启动锁 + 12h 缓存复用 + 预算硬限制）。抓取结果自动归一化、去重、标软广信号并写入 SQLite 语料库，仅返回统计摘要与精简 Top 预览，不爆 Token',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '关联的调研会话 ID（建议先用 research_session 创建）' },
        platforms: {
          oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }],
          description: '目标平台列表或逗号分隔字符串，如 ["xiaohongshu","zhihu","bilibili","twitter"]',
        },
        queries: {
          oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }],
          description: '搜索词列表（建议每轮 1-4 个精准词）',
        },
        depth: { type: 'string', enum: ['quick', 'deep'], description: 'quick（快速查，小红书/B站优先 Agent-Reach 失败降级 MediaCrawler）或 deep（深度抓，国内主流直走 MediaCrawler）' },
        limit: { type: 'number', description: '单平台单词抓取上限，默认 quick=10 / deep=25' },
        sort: { type: 'string', enum: ['popularity_descending', 'general', 'time_descending'], description: '小红书排序方式，默认 popularity_descending' },
        get_comment: { type: 'boolean', description: '是否在搜索阶段顺带抓取评论，默认 false（建议二轮对重点帖用 research_inspect 精准深挖评论）' },
        force_refresh: { type: 'boolean', description: '是否忽略 12h 本地缓存强制重抓，默认 false' },
        round_tag: { type: 'string', description: '轮次标签，如 round1 / round2_verify，默认 round1' },
        preview_rows: { type: 'number', description: '返回精简 Top 预览条数，默认 8（0 表示不返回预览）' },
      },
      required: ['platforms', 'queries'],
    },
  },
  {
    name: 'research_inspect',
    description: '【V2 统一单帖深挖与评论核验】按库内 post_ids 或原始 urls 深挖正文与评论区（自动选路，自动计算评论区负面反转/广子吐槽信号 COMMENT_DISAGREEMENT 并回写 SQLite）',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '关联的调研会话 ID' },
        post_ids: { type: 'array', items: { type: 'string' }, description: 'SQLite 语料库中的 post_id 列表（如 ["xiaohongshu:6a65..."]）' },
        urls: { type: 'array', items: { type: 'string' }, description: '原始帖子/视频链接列表' },
        platform: { type: 'string', description: '可选：强制指定平台（通常自动识别）' },
        with_comments: { type: 'boolean', description: '是否抓取评论区，默认 true' },
        with_sub_comments: { type: 'boolean', description: '是否抓取二级回复评论，默认 false' },
        max_comments: { type: 'number', description: '单帖最多抓取评论数，默认 20（范围 1-100）' },
        depth: { type: 'string', enum: ['quick', 'deep'], description: 'quick 或 deep' },
      },
    },
  },
  {
    name: 'research_creator',
    description: '【V2 创作者背景核查】抓取指定作者近期作品并计算疑似接广比例，用于鉴别营销号/矩阵号 vs 真实垂类博主',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '关联的调研会话 ID' },
        platform: { type: 'string', description: '平台名，如 xiaohongshu / bilibili / douyin / zhihu / twitter' },
        creator_id: { type: 'string', description: '创作者主页 URL 或 ID' },
        max_notes: { type: 'number', description: '最多抓取近期作品数，默认 15（最大 50）' },
      },
      required: ['creator_id'],
    },
  },
  {
    name: 'research_media_extract',
    description: '【V2 按需懒加载多模态提取】仅对高价值纯图帖或核心视频/播客按需触发：提字幕(subtitle)、语音转文字(transcribe)、MediaCrawler 定向下图返回本地路径(images)，或由多模态 AI 将看图文字回写缓存(writeback)',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '关联的调研会话 ID' },
        post_ids: { type: 'array', items: { type: 'string' }, description: '库内 post_id 列表' },
        urls: { type: 'array', items: { type: 'string' }, description: '原始帖子/视频/播客链接列表' },
        mode: { type: 'string', enum: ['auto', 'subtitle', 'transcribe', 'images', 'writeback'], description: 'auto 按平台自动选；writeback 用于把 AI 读图/OCR 文本回写入库缓存' },
        writeback_text: { type: 'string', description: 'mode=writeback 时必填：提取出的图片文字或摘要' },
        force_refresh: { type: 'boolean', description: '是否忽略已缓存的提取结果强制重跑，默认 false' },
      },
    },
  },
  {
    name: 'corpus_overview',
    description: '【V2 语料库全景体检】以极低 Token 返回当前调研会话（或全局语料库）的平台分布、高频词/实体、软广标旗统计、评论反转热点、高赞纯图候选及待续跑断点',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '调研会话 ID（留空则统计全局 SQLite 语料库）' },
      },
    },
  },
  {
    name: 'corpus_query',
    description: '【V2 语料库按需切片查询】按平台、关键词、赞数门槛、软广风险阈值、指定标旗、排序与分页，从 SQLite 精准切片拉取精简帖子与高价值评论',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '按会话过滤（留空查全局库）' },
        platform: { type: 'string', description: '平台过滤，支持逗号分隔多个平台' },
        keyword: { type: 'string', description: '标题/正文/作者模糊搜索关键词' },
        min_likes: { type: 'number', description: '最低点赞数门槛' },
        max_ad_risk: { type: 'number', description: '最大软广风险分（0-1，例如传 0.35 排除高疑似广子）' },
        only_flag: { type: 'string', description: '只看包含指定信号的帖子，如 COMMENT_DISAGREEMENT / SPARSE_TEXT_IMAGE_HEAVY / PROMO_KEYWORDS / COPY_PASTE_MATRIX' },
        exclude_flag: { type: 'string', description: '排除包含指定信号的帖子' },
        has_comments: { type: 'boolean', description: '是否仅返回已抓取并入库评论的帖子' },
        sort: { type: 'string', enum: ['quality', 'likes', 'comments', 'time', 'controversy', 'ad_risk'], description: '排序方式，默认 quality' },
        limit: { type: 'number', description: '每页返回条数，默认 20（最大 100）' },
        offset: { type: 'number', description: '分页偏移量，默认 0' },
        body_max_chars: { type: 'number', description: '单条正文截断字符数，默认 320（最大 2000）' },
        include_top_comments: { type: 'number', description: '每条附带库内最高价值评论条数（优先含避雷/质疑评论），默认 0（最大 10）' },
      },
    },
  },
  {
    name: 'corpus_cite',
    description: '【V2 证据强制核验与溯源】输出最终报告前，校验引用的 post_ids 与 comment_ids 在 SQLite 语料库中真实存在，并返回规范原话摘录与可点击原链接（可选把主张持久化到 evidence_claims）',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '可选：关联会话 ID' },
        post_ids: { type: 'array', items: { type: 'string' }, description: '要核验的 post_id 列表' },
        comment_ids: { type: 'array', items: { type: 'string' }, description: '要核验的 comment_id 列表' },
        save_claim: {
          type: 'object',
          description: '可选：顺带保存一条核验后的结构化结论',
          properties: {
            entity_name: { type: 'string' },
            claim_text: { type: 'string' },
            stance: { type: 'string', enum: ['positive', 'negative', 'mixed', 'neutral'] },
            counter_ids: { type: 'array', items: { type: 'string' } },
          },
        },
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
      const canon = MediaHub.canonicalPlatform(args.channel || '');
      const needsBrowser = MediaHub.reachNeedsBrowser(canon, args.action || 'search');
      const res = await hub.enqueue(canon, () => hub.reachSearch(args), { needsBrowser });
      return textResult(res);
    }
    case 'media_reset_circuit': {
      const res = hub.resetCircuit(args.platform || 'all');
      return textResult(res);
    }
    // ==================== V2 Unified Research & Corpus Handlers ====================
    case 'research_session': {
      const eng = getResearchEngine(hub);
      const act = String(args.action || 'status').toLowerCase();
      if (act === 'create') {
        const sess = eng.sessions.create({ topic: args.topic, tier: args.tier || 'standard', notes: args.notes || '' });
        const snap = await hub.snapshot(false);
        const readyPlatforms = (snap.platforms || []).filter((p) => p.enabled && p.loggedIn).map((p) => p.id);
        const needLoginPlatforms = (snap.platforms || []).filter((p) => p.enabled && !p.loggedIn && p.engine !== 'reach').map((p) => p.id);
        return textResult({
          ok: true,
          session: sess,
          remaining: eng.sessions.computeRemaining(sess),
          ready_platforms: readyPlatforms,
          need_login_platforms: needLoginPlatforms,
          tip: sess.budget.confirm_before_run
            ? `已创建 ${sess.budget.label}(${sess.tier}) 档调研会话。建议先向用户展示简短调研计划（目标平台、首轮词、缺登录提醒）确认后再启动批量抓取。`
            : '已创建速查(quick) 档调研会话，可直接开始抓取。',
        });
      }
      if (act === 'list') {
        return textResult({ ok: true, sessions: eng.sessions.list(Number(args.limit || 20)) });
      }
      if (act === 'status') {
        if (!args.session_id) return textResult({ ok: true, sessions: eng.sessions.list(10), corpus: eng.corpus.getGlobalStats() });
        const sess = eng.sessions.get(args.session_id);
        if (!sess) throw new Error('未找到调研会话：' + args.session_id);
        return textResult({
          ok: true,
          session: sess,
          remaining: eng.sessions.computeRemaining(sess),
          pending_checkpoints: eng.sessions.getPendingCheckpoints(args.session_id),
        });
      }
      if (act === 'resume') {
        if (!args.session_id) throw new Error('resume 模式必须提供 session_id');
        const res = await eng.router.resumeSession(args.session_id, {
          execute: !!args.execute,
          platformFilter: args.platform || '',
        });
        return textResult(res);
      }
      if (act === 'close') {
        if (!args.session_id) throw new Error('close 模式必须提供 session_id');
        return textResult({ ok: true, session: eng.sessions.close(args.session_id, args.notes || '') });
      }
      throw new Error('不支持的 research_session action：' + act);
    }
    case 'research_search': {
      const eng = getResearchEngine(hub);
      return textResult(await eng.router.search(args));
    }
    case 'research_inspect': {
      const eng = getResearchEngine(hub);
      return textResult(await eng.router.inspect(args));
    }
    case 'research_creator': {
      const eng = getResearchEngine(hub);
      return textResult(await eng.router.creator(args));
    }
    case 'research_media_extract': {
      const eng = getResearchEngine(hub);
      return textResult(await eng.mediaExtractor.extract(args));
    }
    case 'corpus_overview': {
      const eng = getResearchEngine(hub);
      return textResult(Object.assign({ ok: true }, eng.corpus.getSessionOverview(args.session_id || '')));
    }
    case 'corpus_query': {
      const eng = getResearchEngine(hub);
      return textResult(Object.assign({ ok: true }, eng.corpus.queryCorpus(args)));
    }
    case 'corpus_cite': {
      const eng = getResearchEngine(hub);
      return textResult(eng.corpus.citeEvidence({
        postIds: args.post_ids || [],
        commentIds: args.comment_ids || [],
        sessionId: args.session_id || '',
        saveClaim: args.save_claim || null,
      }));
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
