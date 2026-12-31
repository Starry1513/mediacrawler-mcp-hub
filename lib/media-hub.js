'use strict';

// Standalone Cross-Platform Media Login Hub & MediaCrawler Orchestrator
// Extracted & generalized from Constellation (群星) media adapter.
// Supports Windows, macOS, and Linux — works standalone with pure Chrome/Edge CDP (port 9225),
// and seamlessly integrates with Agent Reach when installed.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const {
  IS_WIN,
  HOME,
  ROOT_DIR,
  getSessionHome,
  getDataDir,
  getMediaCrawlerDir,
  getCdpPort,
  buildSubprocessEnv,
  findAgentReachBinary,
  findAgentReachPython,
  findBiliCliPython,
  resolveMediaCrawlerRunner,
  killProcessTree,
  spawnManaged,
} = require('./platform-env');
const { CdpBrowserManager, normalizeDomainMatch } = require('./cdp-browser');
const { CorpusDB } = require('./corpus-db');
const normalizer = require('./normalizer');

const REACH_NO_BROWSER_CHANNELS = new Set(['github', 'v2ex', 'youtube', 'web', 'xiaoyuzhou']);

function reachNeedsBrowser(channel, action = 'search') {
  const ch = canonicalPlatform(channel);
  const act = String(action || 'search').trim().toLowerCase();
  if (REACH_NO_BROWSER_CHANNELS.has(ch)) return false;
  if (ch === 'bilibili' && act !== 'subtitle') return false;
  if (ch === 'xueqiu' && act === 'quote') return false;
  return true;
}

const MC_PLAT_MAP = {
  xiaohongshu: 'xhs', xhs: 'xhs',
  douyin: 'dy', dy: 'dy',
  kuaishou: 'ks', ks: 'ks',
  bilibili: 'bili', bili: 'bili',
  weibo: 'wb', wb: 'wb',
  tieba: 'tieba',
  zhihu: 'zhihu',
};

const MC_CANONICAL = {
  xhs: 'xiaohongshu', dy: 'douyin', ks: 'kuaishou',
  bili: 'bilibili', wb: 'weibo', tieba: 'tieba', zhihu: 'zhihu',
};

function canonicalPlatform(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (MC_CANONICAL[s]) return MC_CANONICAL[s];
  if (MC_PLAT_MAP[s] && MC_CANONICAL[MC_PLAT_MAP[s]]) return MC_CANONICAL[MC_PLAT_MAP[s]];
  return s;
}

const PLATFORM_META = {
  xiaohongshu: {
    name: '小红书',
    icon: '📕',
    order: 1,
    engine: 'both',
    loginUrl: 'https://www.xiaohongshu.com/',
    intlLoginUrl: 'https://www.rednote.com/',
    desc: 'MediaCrawler + Reach · 小红书搜索、笔记详情、评论与创作者（支持国内版/海外版自动识别）',
    domains: ['xiaohongshu.com', 'rednote.com'],
    authCookies: ['web_session', 'id_token'],
  },
  bilibili: {
    name: 'B站 Bilibili',
    icon: '📺',
    order: 2,
    engine: 'both',
    loginUrl: 'https://passport.bilibili.com/login',
    desc: 'MediaCrawler + Reach · B站视频搜索、详情、评论与 UP 主数据',
    domains: ['bilibili.com'],
    authCookies: ['SESSDATA', 'DedeUserID'],
  },
  douyin: {
    name: '抖音',
    icon: '🎵',
    order: 3,
    engine: 'mediacrawler',
    loginUrl: 'https://www.douyin.com/',
    desc: 'MediaCrawler · 抖音搜索、视频详情、评论与创作者',
    domains: ['douyin.com'],
    authCookies: ['sessionid', 'sessionid_ss', 'passport_csrf_token'],
  },
  zhihu: {
    name: '知乎',
    icon: '🧠',
    order: 4,
    engine: 'mediacrawler',
    loginUrl: 'https://www.zhihu.com/signin',
    desc: 'MediaCrawler · 知乎搜索、回答、文章、评论与创作者',
    domains: ['zhihu.com'],
    authCookies: ['z_c0'],
  },
  weibo: {
    name: '微博',
    icon: '🔥',
    order: 5,
    engine: 'mediacrawler',
    loginUrl: 'https://weibo.com/',
    desc: 'MediaCrawler · 微博搜索、帖子详情、评论与创作者',
    domains: ['weibo.com', 'weibo.cn'],
    authCookies: ['SUB', 'SUBP'],
  },
  kuaishou: {
    name: '快手',
    icon: '⚡',
    order: 6,
    engine: 'mediacrawler',
    loginUrl: 'https://www.kuaishou.com/',
    desc: 'MediaCrawler · 快手搜索、视频详情、评论与创作者',
    domains: ['kuaishou.com'],
    authCookies: ['passToken', 'userId'],
  },
  tieba: {
    name: '百度贴吧',
    icon: '💬',
    order: 7,
    engine: 'mediacrawler',
    loginUrl: 'https://tieba.baidu.com/',
    desc: 'MediaCrawler · 贴吧搜索、帖子详情、回复与创作者',
    domains: ['tieba.baidu.com', 'baidu.com'],
    authCookies: ['BDUSS', 'STOKEN'],
  },
  twitter: {
    name: 'X / Twitter',
    icon: '𝕏',
    order: 8,
    engine: 'reach',
    loginUrl: 'https://x.com/i/flow/login',
    desc: 'Agent Reach · X / Twitter 推文检索与阅读',
    domains: ['x.com', 'twitter.com'],
    authCookies: ['auth_token', 'ct0'],
  },
  reddit: {
    name: 'Reddit',
    icon: '🤖',
    order: 9,
    engine: 'reach',
    loginUrl: 'https://www.reddit.com/login/',
    desc: 'Agent Reach · Reddit 社区帖子与评论检索',
    domains: ['reddit.com'],
    authCookies: ['reddit_session', 'token_v2'],
  },
  boss: {
    name: 'BOSS直聘',
    icon: '💼',
    order: 10,
    engine: 'reach',
    loginUrl: 'https://www.zhipin.com/web/user/',
    desc: 'Agent Reach · 招聘岗位检索',
    domains: ['zhipin.com'],
    authCookies: ['wt2', 'zp_at'],
  },
  linkedin: {
    name: 'LinkedIn',
    icon: '🔗',
    order: 11,
    engine: 'reach',
    loginUrl: 'https://www.linkedin.com/login',
    desc: 'Agent Reach · 领英岗位与档案检索',
    domains: ['linkedin.com'],
    authCookies: ['li_at'],
  },
  xueqiu: {
    name: '雪球',
    icon: '📈',
    order: 12,
    engine: 'reach',
    loginUrl: 'https://xueqiu.com/',
    desc: 'Agent Reach · 股票行情与讨论检索',
    domains: ['xueqiu.com'],
    authCookies: ['xq_a_token'],
  },
  instagram: {
    name: 'Instagram',
    icon: '📷',
    order: 13,
    engine: 'reach',
    loginUrl: 'https://www.instagram.com/accounts/login/',
    desc: 'Agent Reach · Instagram 内容检索',
    domains: ['instagram.com'],
    authCookies: ['sessionid', 'ds_user_id'],
  },
  facebook: {
    name: 'Facebook',
    icon: '📘',
    order: 14,
    engine: 'reach',
    loginUrl: 'https://www.facebook.com/login/',
    desc: 'Agent Reach · Facebook 公开页与帖子',
    domains: ['facebook.com'],
    authCookies: ['c_user', 'xs'],
  },
  youtube: {
    name: 'YouTube',
    icon: '▶️',
    order: 15,
    engine: 'reach',
    loginUrl: 'https://www.youtube.com/',
    desc: 'Agent Reach · YouTube 搜索、字幕与转录',
    domains: ['youtube.com', 'google.com'],
    authCookies: ['SAPISID', 'SID'],
  },
  github: {
    name: 'GitHub',
    icon: '🐙',
    order: 16,
    engine: 'reach',
    loginUrl: 'https://github.com/login',
    desc: 'Agent Reach · GitHub 仓库与 Issue 检索',
    domains: ['github.com'],
    authCookies: ['user_session'],
  },
  v2ex: {
    name: 'V2EX',
    icon: '💭',
    order: 17,
    engine: 'reach',
    loginUrl: 'https://www.v2ex.com/signin',
    desc: 'Agent Reach · V2EX 热门与节点主题',
    domains: ['v2ex.com'],
    authCookies: ['A2'],
  },
  xiaoyuzhou: {
    name: '小宇宙播客',
    icon: '🎙️',
    order: 18,
    engine: 'reach',
    loginUrl: 'https://www.xiaoyuzhoufm.com/',
    desc: 'Agent Reach · 小宇宙播客单集与转录',
    domains: ['xiaoyuzhoufm.com'],
    authCookies: [],
  },
  web: {
    name: '通用网页',
    icon: '🌐',
    order: 19,
    engine: 'reach',
    desc: 'Agent Reach · 任意公开网页正文提取',
    domains: [],
    authCookies: [],
  },
};

const AI_PRESETS = [
  { id: 'claude', name: 'Claude Code', dir: path.join(HOME, '.claude', 'skills'), match: '.claude' },
  { id: 'gemini', name: 'Gemini / Antigravity', dir: path.join(HOME, '.gemini', 'skills'), match: '.gemini' },
  { id: 'codex', name: 'Codex / OpenAI Agents', dir: path.join(HOME, '.agents', 'skills'), match: '.agents' },
  { id: 'copilot', name: 'GitHub Copilot', dir: path.join(HOME, '.copilot', 'skills'), match: '.copilot' },
  { id: 'cursor', name: 'Cursor', dir: path.join(HOME, '.cursor', 'skills'), match: '.cursor' },
  { id: 'windsurf', name: 'Windsurf', dir: path.join(HOME, '.codeium', 'windsurf', 'skills'), match: 'windsurf' },
];

function fmtRemain(sec) {
  if (sec <= 0) return '已过期';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d >= 1) return `还剩 ${d} 天 ${h} 小时`;
  if (h >= 1) return `还剩 ${h} 小时 ${m} 分`;
  return `还剩 ${Math.max(1, m)} 分钟`;
}

function fmtDate(ts) {
  if (!ts || ts <= 0) return null;
  const dt = new Date(ts * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function readRiskLightsFromFile(riskFile) {
  const out = {};
  if (!fs.existsSync(riskFile)) return out;
  const now = Date.now();
  const dayAgo = now - 86400 * 1000;
  try {
    const lines = fs.readFileSync(riskFile, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let r;
      try { r = JSON.parse(line); } catch (e) { continue; }
      const rawP = String(r.platform || '').toLowerCase();
      const p = MC_CANONICAL[rawP] || rawP;
      if (!p) continue;
      const t = Date.parse(r.ts || '') || 0;
      const cur = out[p] || { req24h: 0, fail24h: 0, latest: null };
      const isLocalTimeout = String(r.code || '').toUpperCase() === 'TIMEOUT' || /temporarily paused after TIMEOUT|did not finish within/i.test(String(r.detail || ''));
      if (t >= dayAgo) {
        cur.req24h += (Number(r.requests) || 1);
        if (r.event !== 'crawl_ok' && !isLocalTimeout) cur.fail24h += 1;
      }
      if (!cur.latest || t >= (cur.latest._t || 0)) {
        const ev = String(r.event || 'crawl_ok');
        let level = 'ok';
        let label = '风控正常';
        if (isLocalTimeout) { level = 'info'; label = '本地超时/冷却'; }
        else if (ev === 'rate_limited') { level = 'warn'; label = '限流预警'; }
        else if (ev === 'platform_blocked' || ev === 'captcha') { level = 'bad'; label = '触发风控'; }
        else if (ev === 'auth_expired') { level = 'bad'; label = '登录失效'; }
        else if (ev === 'upstream_broken') { level = 'warn'; label = '上游异常'; }
        cur.latest = {
          _t: t,
          ts: r.ts || '',
          source: r.source || '',
          event: ev,
          code: r.code || '',
          level,
          label,
          detail: String(r.detail || '').slice(0, 120),
        };
      }
      out[p] = cur;
    }
  } catch (e) {}
  for (const k of Object.keys(out)) {
    if (out[k].latest) delete out[k].latest._t;
  }
  return out;
}

function readSessionMetaFromHome(sessionHome, riskMap = null) {
  const sessFile = path.join(sessionHome, 'browser', 'session.json');
  const stateFile = path.join(sessionHome, 'state.json');
  let cookies = [];
  let state = {};
  let sessMtimeMs = 0;
  try {
    const st = fs.statSync(sessFile);
    sessMtimeMs = st.mtimeMs || 0;
    cookies = (JSON.parse(fs.readFileSync(sessFile, 'utf8')).cookies) || [];
  } catch (e) {}
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch (e) {}
  const nowSec = Math.floor(Date.now() / 1000);

  const out = {};
  for (const [id, meta] of Object.entries(PLATFORM_META)) {
    const doms = meta.domains || [];
    const matched = doms.length ? cookies.filter((c) => normalizeDomainMatch(c.domain, doms)) : [];
    const authNames = new Set((meta.authCookies || []).map((x) => x.toLowerCase()));
    const authFound = matched.filter((c) => authNames.has(String(c.name || '').toLowerCase()));

    let stateCode = 'NONE';
    let stateLabel = '无会话';
    let expiresAt = null;
    let expiresText = null;
    let remainSec = null;
    let remainText = null;
    const authCookieNames = [...new Set(authFound.map((c) => c.name))];
    const cookieFreq = {};
    for (const c of authFound) {
      const k = `${String(c.domain || '').toLowerCase()}|${c.name}`;
      cookieFreq[k] = (cookieFreq[k] || 0) + 1;
    }
    const duplicateAuthCookies = [...new Set(Object.keys(cookieFreq).filter((k) => cookieFreq[k] > 1).map((k) => k.split('|')[1]))];

    if (authFound.length > 0) {
      const timed = authFound.filter((c) => typeof c.expires === 'number' && c.expires > 0);
      if (timed.length > 0) {
        const soonest = Math.min(...timed.map((c) => c.expires));
        expiresAt = Math.floor(soonest);
        remainSec = expiresAt - nowSec;
        expiresText = fmtDate(expiresAt);
        remainText = fmtRemain(remainSec);
        if (remainSec <= 0) {
          stateCode = 'EXPIRED';
          stateLabel = '会话已过期';
        } else if (remainSec < 86400 * 3) {
          stateCode = 'EXPIRING';
          stateLabel = '即将过期';
        } else {
          stateCode = 'ACTIVE';
          stateLabel = 'Session 有效';
        }
      } else {
        stateCode = 'SESSION_ONLY';
        stateLabel = '临时会话（随浏览器关闭失效）';
        remainText = '会话级';
      }
    } else if (matched.length > 0) {
      const timed = matched.filter((c) => typeof c.expires === 'number' && c.expires > nowSec);
      const maxExp = timed.length ? Math.floor(Math.max(...timed.map((c) => c.expires))) : null;
      stateCode = 'GUEST';
      stateLabel = '仅访客 Cookie（未登录）';
      expiresAt = maxExp;
      expiresText = maxExp ? fmtDate(maxExp) : null;
      remainSec = maxExp ? (maxExp - nowSec) : null;
      remainText = remainSec ? fmtRemain(remainSec) : null;
    }

    const chk = (state.checks || {})[id] || null;
    const cd = (state.cooldowns || {})[id] || null;
    const reuse = (state.session_reuse || {})[id] || null;
    let cooldownRemain = null;
    if (cd && typeof cd === 'object') {
      const until = cd.until || cd.expires_at || cd.retry_at;
      if (typeof until === 'number' && until > nowSec) cooldownRemain = fmtRemain(Math.floor(until - nowSec));
    }

    let sourceType = null;
    let sourceLabel = null;
    if (reuse && reuse.source) {
      sourceType = reuse.source;
      if (reuse.source === 'manual') sourceLabel = '共享浏览器手动登录';
      else if (reuse.source === 'saved-reach-session' || reuse.source === 'saved-profile') sourceLabel = '历史共享会话';
      else if (String(reuse.source).startsWith('starlink:')) sourceLabel = '跨机同步 (' + String(reuse.source).slice(9) + ')';
      else sourceLabel = 'Chrome 导入 (' + reuse.source + ')';
    } else if (authFound.length > 0) {
      sourceLabel = '共享浏览器 CDP 会话';
    }

    const latestRisk = riskMap && riskMap[id] && riskMap[id].latest;
    const authExpiredAt = (latestRisk && (latestRisk.event === 'auth_expired' || String(latestRisk.code || '').toUpperCase() === 'NEED_LOGIN'))
      ? (Date.parse(latestRisk.ts || '') || 0)
      : 0;
    const sourceAtMs = (reuse && reuse.at) ? (Date.parse(reuse.at) || 0) : 0;
    if (authExpiredAt > 0 && authExpiredAt >= sourceAtMs) {
      stateCode = 'AUTH_EXPIRED';
      stateLabel = '登录已失效（需重新扫码）';
    }

    // Track matched cookie domains (useful e.g. to auto-detect rednote.com vs xiaohongshu.com)
    const authDomains = [...new Set(authFound.map((c) => String(c.domain || '').toLowerCase().replace(/^\./, '')))];
    const idTokenDomains = [...new Set(authFound.filter((c) => String(c.name || '').toLowerCase() === 'id_token').map((c) => String(c.domain || '').toLowerCase().replace(/^\./, '')))];

    out[id] = {
      code: stateCode,
      label: stateLabel,
      cookieCount: matched.length,
      authCookies: authCookieNames,
      authDomains,
      idTokenDomains,
      duplicateAuthCookies,
      expiresAt,
      expiresText,
      remainSec,
      remainText,
      sourceType,
      sourceLabel,
      sourceAt: reuse ? (reuse.at || null) : null,
      checkStatus: chk ? (chk.status || (chk.ok === true ? 'OK' : chk.ok === false ? 'FAIL' : null)) : null,
      cooldownRemain,
      authExpiredAt: authExpiredAt > 0 ? authExpiredAt : null,
    };
  }
  return { byPlatform: out, localBrowserSource: state.local_browser_source || null, sessMtimeMs };
}

class MediaHub {
  constructor(options = {}) {
    this.sessionHome = path.resolve(options.sessionHome || getSessionHome());
    this.dataDir = path.resolve(options.dataDir || getDataDir());
    this.mcDir = path.resolve(options.mcDir || getMediaCrawlerDir());
    this.cdpPort = Number(options.cdpPort || getCdpPort());
    this.riskFile = path.resolve(options.riskFile || process.env.MEDIA_HUB_RISK_LOG || process.env.AGENT_REACH_RISK_LOG || path.join(this.sessionHome, 'risk_events.jsonl'));
    this.disabledFile = path.resolve(options.disabledFile || path.join(this.dataDir, 'media_disabled.json'));
    this.jobsFile = path.resolve(options.jobsFile || path.join(this.dataDir, 'crawl_jobs.json'));
    this.iconDir = path.resolve(options.iconDir || path.join(ROOT_DIR, 'ui', 'icons', 'media'));
    this.cdp = options.cdp || new CdpBrowserManager({ port: this.cdpPort, sessionHome: this.sessionHome });
    this.cooldownMs = options.cooldownMs != null ? Number(options.cooldownMs) : 10000;
    this.browserWarmupSettleMs = options.browserWarmupSettleMs != null ? Number(options.browserWarmupSettleMs) : 1200;
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;
    this.crawlGuard = options.crawlGuard || null;
    this.corpus = options.corpus !== undefined
      ? options.corpus
      : (options.disableCorpus ? null : new CorpusDB({ sessionHome: this.sessionHome, dbPath: options.corpusDbPath }));

    this.cache = null;
    this.cacheAt = 0;
    this._snapshotInflight = null;
    this._browserWarmupInflight = null;
    this.logs = [];
    this.busy = null;
    this.task = null;
    this._queue = Promise.resolve();
    this._nonBrowserQueues = new Map();
    this._lastPlatAt = {};
    this._breakers = new Map();
    this._watchers = [];
    this.jobs = new Map();
    this._loadJobs();
  }

  init() {
    this._setupWatchers();
    return this;
  }

  close() {
    for (const w of this._watchers) {
      try { w.close(); } catch (e) {}
    }
    this._watchers = [];
    if (this.corpus && typeof this.corpus.close === 'function') {
      try { this.corpus.close(); } catch (e) {}
    }
  }

  _loadJobs() {
    try {
      if (!fs.existsSync(this.jobsFile)) return;
      const arr = JSON.parse(fs.readFileSync(this.jobsFile, 'utf8'));
      if (Array.isArray(arr)) {
        for (const j of arr.slice(-30)) {
          if (j && j.jobId) this.jobs.set(j.jobId, j);
        }
      }
    } catch (e) {}
  }

  _saveJobs() {
    try {
      fs.mkdirSync(path.dirname(this.jobsFile), { recursive: true });
      const arr = [...this.jobs.values()].slice(-30).map((j) => Object.assign({}, j, {
        // Keep jobs file compact; full rows stay on disk in JSONL
        result: j.result ? {
          ok: j.result.ok,
          platform: j.result.platform,
          mcPlatform: j.result.mcPlatform,
          saveDir: j.result.saveDir,
          totalLines: j.result.totalLines,
          files: j.result.files,
          error: j.result.error,
        } : null,
      }));
      fs.writeFileSync(this.jobsFile, JSON.stringify(arr, null, 2), 'utf8');
    } catch (e) {}
  }

  readDisabledSet() {
    try {
      if (!fs.existsSync(this.disabledFile)) return new Set();
      const arr = JSON.parse(fs.readFileSync(this.disabledFile, 'utf8'));
      if (Array.isArray(arr)) return new Set(arr.map((x) => canonicalPlatform(x)).filter(Boolean));
    } catch (e) {}
    return new Set();
  }

  writeDisabledSet(set) {
    fs.mkdirSync(path.dirname(this.disabledFile), { recursive: true });
    const arr = [...set].sort();
    fs.writeFileSync(this.disabledFile, JSON.stringify(arr, null, 2), 'utf8');
    return arr;
  }

  appendRiskEvent({ platform, source, event, requests = 1, code = 'OK', detail = '' }) {
    try {
      fs.mkdirSync(path.dirname(this.riskFile), { recursive: true });
      const rec = {
        ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        platform: String(platform || 'unknown'),
        source: String(source || 'mediacrawler-hub'),
        event: String(event || 'crawl_ok'),
        requests: Number(requests) || 1,
        code: String(code || 'OK'),
        detail: String(detail || '').slice(0, 300),
      };
      fs.appendFileSync(this.riskFile, JSON.stringify(rec) + '\n', 'utf8');
    } catch (e) {}
  }

  readRiskLights() {
    return readRiskLightsFromFile(this.riskFile);
  }

  readSessionMeta(riskMap = null) {
    return readSessionMetaFromHome(this.sessionHome, riskMap);
  }

  // Record a manual login timestamp in state.json so AUTH_EXPIRED auto-recovers
  _recordManualLogin(platform) {
    const stateFile = path.join(this.sessionHome, 'state.json');
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      let st = {};
      if (fs.existsSync(stateFile)) {
        st = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {};
      }
      if (!st.session_reuse || typeof st.session_reuse !== 'object') st.session_reuse = {};
      st.session_reuse[platform] = {
        source: 'manual',
        at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      };
      fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch (e) {}
  }

  // Platform-level Circuit Breaker + Exponential Backoff
  checkCircuit(platform) {
    const canon = canonicalPlatform(platform);
    const b = this._breakers.get(canon);
    if (!b) return null;
    const now = Date.now();
    if (b.reason === 'auth_expired') {
      let loginAt = 0;
      try {
        const st = JSON.parse(fs.readFileSync(path.join(this.sessionHome, 'state.json'), 'utf8')) || {};
        const at = st.session_reuse && st.session_reuse[canon] && st.session_reuse[canon].at;
        if (at) loginAt = Date.parse(at) || 0;
      } catch (e) {}
      if (loginAt > b.openedAt + 1000) {
        this._breakers.delete(canon);
        return null;
      }
      const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
      return {
        code: 'NEED_LOGIN',
        reason: 'auth_expired',
        message: `${pname} 登录已失效（已熔断拦截），请在 Media Hub 面板重新扫码登录后再试`,
      };
    }
    if (b.until && now < b.until) {
      const remain = Math.max(1, Math.ceil((b.until - now) / 1000));
      const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
      return {
        code: b.code || 'CIRCUIT_OPEN',
        reason: b.reason,
        retryAfterSec: remain,
        message: `${pname} 处于冷却熔断期（${b.reason}，还剩 ${remain}s），暂不重复请求`,
      };
    }
    return null;
  }

  recordCircuitResult(platform, event, code = 'OK', retryAfterSec = 0) {
    const canon = canonicalPlatform(platform);
    if (!canon) return;
    if (event === 'crawl_ok') {
      this._breakers.delete(canon);
      return;
    }
    const now = Date.now();
    const prev = this._breakers.get(canon) || { fails: 0 };
    if (event === 'auth_expired' || String(code).toUpperCase() === 'NEED_LOGIN') {
      this._breakers.set(canon, { fails: prev.fails + 1, reason: 'auth_expired', code: 'NEED_LOGIN', openedAt: now, until: 0 });
      return;
    }
    const fails = Math.min(prev.fails + 1, 6);
    if (event === 'rate_limited' || event === 'platform_blocked' || event === 'captcha') {
      const waitMs = Math.max(retryAfterSec * 1000, 120000);
      this._breakers.set(canon, { fails, reason: event, code, openedAt: now, until: now + waitMs });
      return;
    }
    // TIMEOUT / upstream_broken: 15s -> 30s -> 60s -> 120s -> 300s
    const backoffMs = Math.min(300000, 15000 * Math.pow(2, fails - 1));
    this._breakers.set(canon, { fails, reason: event, code, openedAt: now, until: now + backoffMs });
  }

  resetCircuit(platform) {
    if (!platform || platform === 'all') {
      this._breakers.clear();
      return { ok: true, reset: 'all' };
    }
    const canon = canonicalPlatform(platform);
    if (canon) this._breakers.delete(canon);
    return { ok: true, reset: canon };
  }

  getCircuits() {
    const out = {};
    for (const [k] of this._breakers) {
      const c = this.checkCircuit(k);
      if (c) out[k] = c;
    }
    return out;
  }

  _setupWatchers() {
    const targets = [
      path.join(this.sessionHome, 'browser'),
      this.sessionHome,
      path.dirname(this.disabledFile),
    ];
    let debounce = null;
    const trigger = () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        if (this.onChange) this.onChange();
      }, 500);
      if (debounce.unref) debounce.unref();
    };
    for (const dir of targets) {
      try {
        if (!fs.existsSync(dir)) continue;
        const w = fs.watch(dir, (_ev, fname) => {
          if (!fname || /^(session\.json|state\.json|risk_events\.jsonl|media_disabled\.json)$/.test(String(fname))) {
            trigger();
          }
        });
        w.on('error', () => {});
        if (w.unref) w.unref();
        this._watchers.push(w);
      } catch (e) {}
    }
  }

  // Single-flight warmup guard for shared CDP 9225 browser.
  // Prevents MediaCrawler & Agent-Reach from racing on cold startup after 10m idle sleep.
  async ensureBrowserReady(reason = 'task') {
    if (this._browserWarmupInflight) return this._browserWarmupInflight;
    this._browserWarmupInflight = (async () => {
      const st = await this.cdp.status();
      if (st && st.running) {
        if (this.cdp.hasPendingCookieInject && this.cdp.hasPendingCookieInject()) {
          await this.cdp.flushPendingCookies().catch(() => {});
        }
        return { ok: true, alreadyRunning: true, port: this.cdpPort };
      }
      const opened = await this.openInSharedBrowser('about:blank');
      if (!opened || !opened.ok) {
        throw new Error('无法唤醒共享浏览器（端口 ' + this.cdpPort + '）：' + ((opened && opened.err) || '请检查 Chrome/Edge 是否已安装'));
      }
      // Wait for CDP endpoint to respond cleanly and allow OpenCLI extension handshake to settle
      const deadline = Date.now() + 15000;
      let ready = false;
      while (Date.now() < deadline) {
        const cur = await this.cdp.status();
        if (cur && cur.running) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      if (ready && this.cdp.hasPendingCookieInject && this.cdp.hasPendingCookieInject()) {
        await this.cdp.flushPendingCookies().catch(() => {});
      }
      if (ready && this.browserWarmupSettleMs > 0) {
        await new Promise((r) => setTimeout(r, this.browserWarmupSettleMs));
      }
      this.addLog('browser warmup', ready, `${reason} -> CDP ${this.cdpPort} ${ready ? 'ready' : 'pending'}`);
      return { ok: ready, launched: true, port: this.cdpPort };
    })();
    try {
      return await this._browserWarmupInflight;
    } finally {
      this._browserWarmupInflight = null;
    }
  }

  // Serial queue + same-platform cooldown lock protecting shared CDP 9225 browser.
  // Non-browser channels (GitHub/V2EX/YouTube/Web/bili-cli search) run on independent per-platform lanes.
  enqueue(platform, fn, opts = {}) {
    const plat = String(platform || 'default').toLowerCase();
    const needsBrowser = opts.needsBrowser !== false;
    if (!needsBrowser) {
      const prev = this._nonBrowserQueues.get(plat) || Promise.resolve();
      const paceMs = Math.min(this.cooldownMs, 1500);
      const run = prev.then(async () => {
        const last = this._lastPlatAt[plat] || 0;
        const gap = paceMs - (Date.now() - last);
        if (last > 0 && gap > 0) {
          await new Promise((r) => setTimeout(r, gap));
        }
        try {
          return await fn();
        } finally {
          this._lastPlatAt[plat] = Date.now();
        }
      });
      this._nonBrowserQueues.set(plat, run.catch(() => {}));
      return run;
    }
    const run = this._queue.then(async () => {
      const last = this._lastPlatAt[plat] || 0;
      const gap = this.cooldownMs - (Date.now() - last);
      if (last > 0 && gap > 0) {
        await new Promise((r) => setTimeout(r, gap));
      }
      try {
        return await fn();
      } finally {
        this._lastPlatAt[plat] = Date.now();
      }
    });
    this._queue = run.catch(() => {});
    return run;
  }

  addLog(cmd, ok, summary) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    this.logs.unshift({ time, cmd, ok: !!ok, summary: String(summary || '').slice(0, 220) });
    if (this.logs.length > 50) this.logs.length = 50;
  }

  serveIcon(id, res) {
    const safe = String(id || '').replace(/[^a-z0-9_-]/gi, '').toLowerCase();
    const f = path.join(this.iconDir, safe + '.svg');
    const fallback = path.join(this.iconDir, 'web.svg');
    const target = fs.existsSync(f) ? f : (fs.existsSync(fallback) ? fallback : null);
    if (!target) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    fs.createReadStream(target).pipe(res);
  }

  runReach(args, timeoutMs = 120000, onLine = null) {
    return new Promise((resolve) => {
      const bin = findAgentReachBinary();
      if (!bin) {
        return resolve({ exitCode: 127, stdout: '', stderr: 'agent-reach not installed', json: null, errMsg: 'agent-reach 未安装（已自动启用内置 CDP 模式）' });
      }
      const env = buildSubprocessEnv();
      const child = spawnManaged(bin, args, { env });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);

      const emitLines = (chunk) => {
        if (!onLine) return;
        const lines = String(chunk || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        for (const l of lines) {
          if (!l.startsWith('{')) onLine(l);
        }
      };
      child.stdout.on('data', (d) => { const s = d.toString('utf8'); stdout += s; emitLines(s); });
      child.stderr.on('data', (d) => { const s = d.toString('utf8'); stderr += s; emitLines(s); });
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ exitCode: 1, stdout: stdout.trim(), stderr: stderr.trim(), json: null, errMsg: err.message });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const out = stdout.trim();
        let json = null;
        if (out) {
          try { json = JSON.parse(out); } catch (e) {
            const lastLine = out.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
            if (lastLine) try { json = JSON.parse(lastLine); } catch (e2) {}
          }
        }
        resolve({
          exitCode: timedOut ? 124 : (typeof code === 'number' ? code : 1),
          stdout: out,
          stderr: stderr.trim(),
          json,
          errMsg: timedOut ? '执行超时' : null,
        });
      });
    });
  }

  syncBiliFromSharedSession() {
    const sessFile = path.join(this.sessionHome, 'browser', 'session.json');
    const biliPy = findBiliCliPython(this.sessionHome);
    if (!fs.existsSync(sessFile) || !biliPy) return Promise.resolve({ synced: false, reason: 'no_files' });
    let cookies = [];
    try { cookies = (JSON.parse(fs.readFileSync(sessFile, 'utf8')).cookies) || []; } catch (e) { return Promise.resolve({ synced: false, reason: 'parse_err' }); }
    const jar = {};
    for (const c of cookies) {
      if (normalizeDomainMatch(c.domain, ['bilibili.com'])) jar[c.name] = c.value;
    }
    if (!jar.SESSDATA) return Promise.resolve({ synced: false, reason: 'no_sessdata' });
    const biliHome = path.join(this.sessionHome, 'sessions', 'bili-cli');
    try { fs.mkdirSync(biliHome, { recursive: true }); } catch (e) {}
    const pyCode = [
      'import json,sys',
      'from bili_cli.auth import save_credential',
      'from bilibili_api import Credential',
      'd=json.load(sys.stdin)',
      "save_credential(Credential(sessdata=d.get('SESSDATA',''),bili_jct=d.get('bili_jct',''),ac_time_value=d.get('ac_time_value',''),buvid3=d.get('buvid3',''),buvid4=d.get('buvid4',''),dedeuserid=d.get('DedeUserID','')))",
      "print('SYNCED')",
    ].join(';');
    return new Promise((resolve) => {
      const child = spawnManaged(biliPy, ['-c', pyCode], {
        env: buildSubprocessEnv({
          HOME: biliHome,
          USERPROFILE: biliHome,
          XDG_CONFIG_HOME: path.join(biliHome, '.config'),
          XDG_DATA_HOME: path.join(biliHome, '.local', 'share'),
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      child.stdout.on('data', (d) => { out += d.toString('utf8'); });
      child.stderr.on('data', (d) => { err += d.toString('utf8'); });
      child.on('close', (code) => resolve({ synced: code === 0 && out.includes('SYNCED'), err: err.trim() }));
      child.on('error', (e) => resolve({ synced: false, err: e.message }));
      child.stdin.write(JSON.stringify(jar));
      child.stdin.end();
    });
  }

  async openInSharedBrowser(targetUrl) {
    // Prefer Agent Reach's browser.start when installed (preserves CloakBrowser & auto-sync daemon),
    // otherwise seamlessly launch/open via built-in cross-platform CDP manager (Windows/macOS/Linux).
    const reachPy = findAgentReachPython();
    if (reachPy) {
      const pyCode = `from agent_reach.runtime import browser; browser.start(${JSON.stringify(targetUrl)}); print('OPENED')`;
      const res = await new Promise((resolve) => {
        execFile(reachPy, ['-c', pyCode], {
          env: buildSubprocessEnv(),
          timeout: 120000,
          windowsHide: true,
        }, (err, stdout, stderr) => {
          resolve({ ok: !err && String(stdout || '').includes('OPENED'), err: (stderr || (err && err.message) || '').trim() });
        });
      });
      if (res.ok) return res;
    }
    try {
      await this.cdp.openUrl(targetUrl);
      return { ok: true, via: 'cdp' };
    } catch (e) {
      return { ok: false, err: e.message };
    }
  }

  async clearDomainsInSharedBrowser(domains) {
    const reachPy = findAgentReachPython();
    if (reachPy) {
      const pyCode = `from agent_reach.runtime import browser; browser.clear_site(${JSON.stringify(domains)}); print('CLEARED')`;
      const res = await new Promise((resolve) => {
        execFile(reachPy, ['-c', pyCode], {
          env: buildSubprocessEnv(),
          timeout: 60000,
          windowsHide: true,
        }, (err, stdout, stderr) => {
          resolve({ ok: !err && String(stdout || '').includes('CLEARED'), err: (stderr || (err && err.message) || '').trim() });
        });
      });
      if (res.ok) return res;
    }
    try {
      const r = await this.cdp.clearDomains(domains);
      return { ok: r.ok, cleared: r.cleared, via: 'cdp' };
    } catch (e) {
      return { ok: false, err: e.message };
    }
  }

  _mergeLiveMeta(base) {
    const disabledSet = this.readDisabledSet();
    const riskMap = this.readRiskLights();
    const sessMeta = this.readSessionMeta(riskMap);
    const sessMap = sessMeta.byPlatform;
    const circuits = this.getCircuits();
    const platforms = (base.platforms || []).map((p) => {
      const sess = sessMap[p.id] || p.session;
      const isAuthExpired = !!(sess && (sess.code === 'AUTH_EXPIRED' || sess.code === 'EXPIRED'));
      const effectiveLoggedIn = isAuthExpired
        ? false
        : (p._cliLoggedIn === true || (sess && (sess.code === 'ACTIVE' || sess.code === 'EXPIRING' || sess.code === 'SESSION_ONLY')));
      return Object.assign({}, p, {
        icon: `/api/media/icon/${p.id}.svg`,
        enabled: !disabledSet.has(p.id),
        session: sess,
        loggedIn: effectiveLoggedIn,
        risk: riskMap[p.id] || null,
        circuit: circuits[p.id] || null,
      });
    });
    return Object.assign({}, base, {
      platforms,
      localBrowserSource: sessMeta.localBrowserSource,
      activeCount: platforms.filter((p) => p.enabled && p.status !== 'not_added').length,
      enabledCount: platforms.filter((p) => p.enabled).length,
      disabledCount: platforms.filter((p) => !p.enabled).length,
      loggedInCount: platforms.filter((p) => p.enabled && p.loggedIn === true).length,
      busy: this.busy,
      logs: this.logs,
    });
  }

  async snapshot(force = false) {
    if (!force && this.cache && (Date.now() - this.cacheAt < 300000)) {
      return this._mergeLiveMeta(this.cache);
    }
    if (this._snapshotInflight) return this._snapshotInflight;
    this._snapshotInflight = this._fetchFullSnapshot().finally(() => {
      this._snapshotInflight = null;
    });
    return this._snapshotInflight;
  }

  async _fetchFullSnapshot() {
    const disabledSet = this.readDisabledSet();
    const reachBin = findAgentReachBinary();
    const cdpStatus = await this.cdp.status();
    // If browser is running and we don't have agent-reach (or on force refresh), sync cookies to session.json!
    if (cdpStatus.running) {
      await this.cdp.syncCookiesToSessionFile().catch(() => {});
    }

    let doc = { json: null }, ch = { json: null }, br = { json: null }, sk = { json: null }, prof = { json: null };
    if (reachBin) {
      [doc, ch, br, sk, prof] = await Promise.all([
        this.runReach(['doctor'], 20000),
        this.runReach(['channels'], 20000),
        this.runReach(['browser', 'status'], 15000),
        this.runReach(['skill'], 15000),
        this.runReach(['browser', 'profiles'], 10000),
      ]);
    }

    const reachInstalled = !!(doc.json && doc.json.ok);
    const docRes = (doc.json && doc.json.result) || {};
    const docMap = {};
    for (const c of (docRes.channels || [])) docMap[c.channel] = c;

    const metaMap = {};
    for (const c of ((ch.json && ch.json.channels) || [])) metaMap[c.name] = c;

    const keys = [...new Set([...Object.keys(PLATFORM_META), ...Object.keys(docMap), ...Object.keys(metaMap)])];
    keys.sort((a, b) => ((PLATFORM_META[a] && PLATFORM_META[a].order) || 99) - ((PLATFORM_META[b] && PLATFORM_META[b].order) || 99) || a.localeCompare(b));

    const riskMap = this.readRiskLights();
    const sessMeta = this.readSessionMeta(riskMap);
    const sessMap = sessMeta.byPlatform;
    const circuits = this.getCircuits();

    if (sessMap.bilibili && (sessMap.bilibili.code === 'ACTIVE' || sessMap.bilibili.code === 'EXPIRING')) {
      this.syncBiliFromSharedSession().catch(() => {});
    }

    const platforms = keys.map((id) => {
      const d = docMap[id] || {};
      const m = metaMap[id] || {};
      const pm = PLATFORM_META[id] || { name: id, engine: 'reach' };
      const isMC = pm.engine === 'mediacrawler' || pm.engine === 'both';
      const isPureMC = pm.engine === 'mediacrawler';
      const sess = sessMap[id] || null;
      const isAuthExpired = !!(sess && (sess.code === 'AUTH_EXPIRED' || sess.code === 'EXPIRED'));
      const cliLoggedIn = !!(m.login && m.login.logged_in === true);
      const effectiveLoggedIn = isAuthExpired
        ? false
        : (cliLoggedIn || (sess && (sess.code === 'ACTIVE' || sess.code === 'EXPIRING' || sess.code === 'SESSION_ONLY')));

      let status;
      if (isPureMC || (!reachInstalled && isMC)) {
        status = effectiveLoggedIn ? 'ready' : 'unverified';
      } else if (!reachInstalled) {
        status = effectiveLoggedIn ? 'ready' : 'not_added';
      } else {
        status = d.status || 'unknown';
      }

      return {
        id,
        name: pm.name,
        icon: `/api/media/icon/${id}.svg`,
        enabled: !disabledSet.has(id),
        engine: pm.engine || 'reach',
        description: m.description || pm.desc || '',
        level: isMC ? 'default' : (d.level || m.level || 'optional'),
        status,
        problems: d.problems || [],
        hint: d.hint || (!reachInstalled && !isMC ? '需安装 agent-reach CLI 启用该扩展平台' : ''),
        supportsLogin: isMC ? true : (reachInstalled ? !!m.login : !!(pm.authCookies && pm.authCookies.length)),
        _cliLoggedIn: cliLoggedIn,
        loggedIn: effectiveLoggedIn,
        loginVia: isMC ? 'browser' : (m.login ? m.login.via : 'browser'),
        session: sess,
        risk: riskMap[id] || null,
        circuit: circuits[id] || null,
      };
    });

    const skillRes = (sk.json && sk.json.result) || {};
    const links = skillRes.links || [];
    const aiPresets = AI_PRESETS.map((p) => {
      let linked = false;
      if (p.id === 'codex') {
        linked = !!skillRes.installed;
      } else {
        linked = fs.existsSync(path.join(p.dir, 'agent-reach')) || links.some((l) => l.includes(p.match));
      }
      return {
        id: p.id,
        name: p.name,
        dir: p.dir,
        displayDir: p.dir.replace(HOME, '~'),
        linked,
      };
    });

    const profilesRaw = (prof.json && prof.json.result && prof.json.result.profiles) || [];
    const chromeProfiles = profilesRaw.filter((p) => !p.dedicated).map((p) => p.id);
    const runner = resolveMediaCrawlerRunner(this.mcDir);
    const mcInstalled = fs.existsSync(path.join(this.mcDir, 'main.py'));

    const browserState = Object.assign({}, (br.json && br.json.result) || {}, {
      running: cdpStatus.running || !!(br.json && br.json.result && br.json.result.running),
      port: this.cdpPort,
      cdpUrl: cdpStatus.cdpUrl,
      profile_dir: (br.json && br.json.result && br.json.result.profile_dir) || cdpStatus.profile_dir,
      executable: cdpStatus.executable,
      openTabs: cdpStatus.openTabs,
      browser: cdpStatus.browser,
    });

    const data = {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      rootDir: ROOT_DIR,
      sessionHome: this.sessionHome,
      installed: reachInstalled || mcInstalled,
      reachInstalled,
      version: docRes.version || null,
      mediacrawler: {
        installed: mcInstalled,
        dir: this.mcDir,
        runnerKind: runner.kind,
        runnerCmd: runner.cmd,
        runnerAvailable: runner.available,
      },
      platforms,
      browser: browserState,
      chromeProfiles,
      localBrowserSource: sessMeta.localBrowserSource,
      skill: skillRes,
      aiPresets,
      activeCount: platforms.filter((p) => p.enabled && p.status !== 'not_added').length,
      enabledCount: platforms.filter((p) => p.enabled).length,
      disabledCount: platforms.filter((p) => !p.enabled).length,
      loggedInCount: platforms.filter((p) => p.enabled && p.loggedIn === true).length,
      at: Date.now(),
    };
    this.cache = data;
    this.cacheAt = Date.now();
    return Object.assign({}, data, { busy: this.busy, logs: this.logs });
  }

  async runAction(body) {
    const op = String((body && body.op) || '');
    const ch = String((body && body.channel) || '').trim();
    const checkCh = () => {
      if (!/^[a-z0-9_-]{1,32}$/.test(ch)) throw new Error('无效的平台标识：' + ch);
    };
    const ensureEnabled = () => {
      const canon = canonicalPlatform(ch);
      if (this.readDisabledSet().has(canon)) {
        const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
        throw new Error(`平台 ${pname} 已关闭，请先打开该平台的开关`);
      }
    };

    if (op === 'toggle') {
      checkCh();
      const canon = canonicalPlatform(ch);
      const set = this.readDisabledSet();
      const nextEnabled = body.enabled !== undefined ? !!body.enabled : set.has(canon);
      if (nextEnabled) set.delete(canon); else set.add(canon);
      this.writeDisabledSet(set);
      const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
      const msg = nextEnabled ? `已开启 ${pname}` : `已关闭 ${pname}（AI 与抓取任务将跳过此平台）`;
      this.addLog(`media toggle ${canon} ${nextEnabled ? 'on' : 'off'}`, true, msg);
      const view = await this.snapshot(false);
      return Object.assign(view, { actionOk: true, message: msg });
    }

    if (op === 'resetCircuit') {
      const target = ch || 'all';
      this.resetCircuit(target);
      const msg = target === 'all' ? '已重置所有平台熔断器' : `已重置 ${target} 熔断器`;
      this.addLog(`resetCircuit ${target}`, true, msg);
      const view = await this.snapshot(false);
      return Object.assign(view, { actionOk: true, message: msg });
    }

    if (op === 'syncCookies') {
      const r = await this.cdp.syncCookiesToSessionFile();
      const msg = r.ok ? `已从共享浏览器同步 ${r.count} 条 Cookie 到 session.json` : '共享浏览器未运行，无法同步 Cookie';
      this.addLog('cdp syncCookies', r.ok, msg);
      const view = await this.snapshot(true);
      return Object.assign(view, { actionOk: r.ok, message: msg });
    }

    if (op === 'browserSetup') {
      this.busy = '正在启动共享浏览器';
      this.task = { op, channel: null, label: '启动共享浏览器 (CDP 9225)', startedAt: Date.now(), stage: '正在拉起共享浏览器…', lastLine: '' };
      try {
        const reachBin = findAgentReachBinary();
        let ok = false;
        let msg = '';
        if (reachBin && body && body.useReachSetup) {
          const res = await this.runReach(['browser', 'setup'], 300000, (line) => {
            if (this.task) this.task.lastLine = line.slice(0, 140);
          });
          ok = res.json ? !!res.json.ok : res.exitCode === 0;
          msg = ok ? '共享浏览器初始化完成' : (res.stderr || res.errMsg || '初始化失败');
        } else {
          const r = await this.cdp.ensureRunning('about:blank');
          ok = !!r.ok;
          msg = r.launched ? `共享浏览器已启动（CDP 端口 ${this.cdpPort}）` : `共享浏览器已在运行中（CDP 端口 ${this.cdpPort}）`;
        }
        this.addLog('browser setup', ok, msg);
        const view = await this.snapshot(true);
        return Object.assign(view, { actionOk: ok, message: msg });
      } catch (e) {
        this.addLog('browser setup', false, e.message);
        const view = await this.snapshot(false);
        return Object.assign(view, { actionOk: false, message: e.message });
      } finally {
        this.busy = null;
        this.task = null;
      }
    }

    if (op === 'browserStop') {
      this.busy = '正在休眠共享浏览器';
      this.task = { op, channel: null, label: '休眠共享浏览器', startedAt: Date.now(), stage: '正在保存 Cookie 并关闭共享浏览器…', lastLine: '' };
      try {
        const reachBin = findAgentReachBinary();
        if (reachBin) {
          await this.cdp.syncCookiesToSessionFile().catch(() => {});
          const res = await this.runReach(['browser', 'stop'], 30000);
          if (res.exitCode === 0) {
            const msg = '共享浏览器已休眠（已保存登录态）';
            this.addLog('agent-reach browser stop', true, msg);
            const view = await this.snapshot(true);
            return Object.assign(view, { actionOk: true, message: msg });
          }
        }
        await this.cdp.stop();
        const msg = '共享浏览器已休眠（已保存 Cookie 到 session.json）';
        this.addLog('cdp browser stop', true, msg);
        const view = await this.snapshot(true);
        return Object.assign(view, { actionOk: true, message: msg });
      } finally {
        this.busy = null;
        this.task = null;
      }
    }

    if (op === 'login') {
      checkCh();
      ensureEnabled();
      const canon = canonicalPlatform(ch);
      const pm = PLATFORM_META[canon];
      const curSess = this.readSessionMeta(this.readRiskLights()).byPlatform[canon];
      const needsClean = !!(curSess && (curSess.code === 'AUTH_EXPIRED' || (curSess.duplicateAuthCookies && curSess.duplicateAuthCookies.length > 0)));
      if (needsClean && pm && pm.domains && pm.domains.length) {
        const clr = await this.clearDomainsInSharedBrowser(pm.domains);
        this.addLog(`pre-clean ${canon}`, clr.ok, clr.ok ? '登录前已自动清理冲突/失效的旧 Cookie' : ('清理旧 Cookie 失败：' + (clr.err || '')));
      }

      const reachBin = findAgentReachBinary();
      const useDirectBrowser = !reachBin || canon === 'bilibili' || (pm && pm.engine === 'mediacrawler') || (body && body.direct === true);
      if (useDirectBrowser && pm && pm.loginUrl) {
        const useIntl = canon === 'xiaohongshu' && (body && body.international === true);
        const targetUrl = useIntl && pm.intlLoginUrl ? pm.intlLoginUrl : pm.loginUrl;
        const pname = pm.name || canon;
        this.busy = `正在用共享浏览器打开 ${pname} 登录页`;
        this.task = { op, channel: canon, label: `打开 ${pname} 共享浏览器登录`, startedAt: Date.now(), stage: `正在拉起共享浏览器并打开 ${targetUrl}…`, lastLine: '' };
        try {
          const r = await this.openInSharedBrowser(targetUrl);
          if (r.ok) {
            this.resetCircuit(canon);
            this._recordManualLogin(canon);
            this.appendRiskEvent({ platform: canon, source: 'mediacrawler-hub', event: 'crawl_ok', requests: 1, code: 'OK', detail: 'login browser opened' });
          }
          const msg = r.ok
            ? `已在共享浏览器打开 ${pname} 登录页！扫码登录完成后点「刷新状态」即可同步 Cookie（MediaCrawler / MCP / 所有 AI 共用）`
            : ('拉起共享浏览器失败：' + (r.err || '未知错误'));
          this.addLog(`shared-browser open ${canon} login`, r.ok, msg);
          const view = await this.snapshot(true);
          return Object.assign(view, { actionOk: r.ok, message: msg });
        } finally {
          this.busy = null;
          this.task = null;
        }
      }
    }

    if (op === 'logout') {
      checkCh();
      const canon = canonicalPlatform(ch);
      const pm = PLATFORM_META[canon];
      const reachBin = findAgentReachBinary();
      if (!reachBin || (pm && pm.engine === 'mediacrawler')) {
        this.busy = `正在退出 ${(pm && pm.name) || canon}`;
        this.task = { op, channel: canon, label: `退出 ${(pm && pm.name) || canon} 登录`, startedAt: Date.now(), stage: '正在清理共享浏览器中该站点的 Cookie…', lastLine: '' };
        try {
          const r = await this.clearDomainsInSharedBrowser((pm && pm.domains) || []);
          this.resetCircuit(canon);
          if (r.ok) {
            this.appendRiskEvent({ platform: canon, source: 'mediacrawler-hub', event: 'auth_expired', requests: 1, code: 'NEED_LOGIN', detail: '已手动退出登录' });
          }
          const msg = r.ok ? `已清理 ${(pm && pm.name) || canon} 登录态` : ('清理失败：' + (r.err || '未知错误'));
          this.addLog(`shared-browser clear ${canon}`, r.ok, msg);
          const view = await this.snapshot(true);
          return Object.assign(view, { actionOk: r.ok, message: msg });
        } finally {
          this.busy = null;
          this.task = null;
        }
      }
    }

    if (op === 'check') {
      checkCh();
      ensureEnabled();
      const canon = canonicalPlatform(ch);
      const pm = PLATFORM_META[canon];
      const reachBin = findAgentReachBinary();
      if (!reachBin || (pm && pm.engine === 'mediacrawler')) {
        // Standalone CDP cookie check: sync cookies from running browser and inspect auth cookie state
        const cdpSt = await this.cdp.status();
        if (cdpSt.running) await this.cdp.syncCookiesToSessionFile().catch(() => {});
        const sess = this.readSessionMeta(this.readRiskLights()).byPlatform[canon];
        const ok = !!(sess && (sess.code === 'ACTIVE' || sess.code === 'EXPIRING' || sess.code === 'SESSION_ONLY'));
        const msg = ok
          ? `${(pm && pm.name) || canon} 会话有效（凭证: ${(sess.authCookies || []).join(', ') || '已检测'}${sess.remainText ? '，' + sess.remainText : ''}）`
          : `${(pm && pm.name) || canon} 尚未检测到有效登录凭证（当前状态: ${sess ? sess.code : 'NONE'}），请点击「扫码登录」`;
        this.addLog(`check ${canon}`, ok, msg);
        const view = await this.snapshot(true);
        return Object.assign(view, { actionOk: ok, message: msg });
      }
    }

    // Remaining actions delegate to agent-reach CLI
    let args = null;
    let label = op;
    let timeoutMs = 120000;
    if (op === 'add') { checkCh(); ensureEnabled(); args = ['add', ch]; label = `添加渠道 ${ch}`; timeoutMs = 300000; }
    else if (op === 'remove') { checkCh(); args = ['remove', ch]; label = `移除 ${ch}`; }
    else if (op === 'login') { checkCh(); ensureEnabled(); args = ['login', ch]; label = `打开 ${ch} 登录窗口`; timeoutMs = 300000; }
    else if (op === 'loginImport') { checkCh(); ensureEnabled(); args = ['login', ch, '--import-existing']; label = `从 Chrome 导入 ${ch} 登录`; }
    else if (op === 'loginSync') { checkCh(); ensureEnabled(); args = ['login', ch, '--sync']; label = `同步 ${ch} 登录态`; }
    else if (op === 'logout') { checkCh(); args = ['logout', ch]; label = `退出 ${ch} 登录`; }
    else if (op === 'check') { checkCh(); ensureEnabled(); args = ['check', ch]; label = `实测 ${ch}`; timeoutMs = 60000; }
    else if (op === 'browserUse') {
      const pid = String((body && body.profile) || '').trim();
      if (!pid || !/^[\w.:@-]{1,120}$/.test(pid)) throw new Error('无效的 Chrome Profile ID');
      args = ['browser', 'use', pid];
      label = `切换 Chrome 导入来源为 ${pid}`;
    } else if (op === 'skillLink') {
      let dir = String((body && body.dir) || '').trim();
      if (!dir) throw new Error('请填写 Skill 目录路径');
      if (dir.startsWith('~')) dir = path.join(HOME, dir.slice(1));
      args = ['skill', 'link', dir];
      label = `绑定 AI 目录 ${dir}`;
    } else if (op === 'skillUnlink') {
      let dir = String((body && body.dir) || '').trim();
      if (!dir) throw new Error('缺少 Skill 目录路径');
      if (dir.startsWith('~')) dir = path.join(HOME, dir.slice(1));
      args = ['skill', 'unlink', dir];
      label = `解绑 AI 目录 ${dir}`;
    } else {
      throw new Error('不支持的操作：' + op);
    }

    const stageHint = op === 'add'
      ? '正在安装渠道依赖，请稍候…'
      : op === 'login'
      ? '正在拉起共享浏览器登录页，请在弹出窗口中完成扫码/登录…'
      : '正在执行，请稍候…';

    this.busy = label;
    this.task = { op, channel: ch || null, label, startedAt: Date.now(), stage: stageHint, lastLine: '' };
    try {
      const res = await this.runReach(args, timeoutMs, (line) => {
        if (this.task) this.task.lastLine = line.slice(0, 140);
      });
      const j = res.json;
      const ok = j ? !!j.ok : (res.exitCode === 0);
      const errCode = j && j.error ? String(j.error.code || 'ERR').toUpperCase() : (ok ? 'OK' : 'ERR');
      const msg = j
        ? (j.ok
          ? (j.result && (j.result.message || j.result.next) ? String(j.result.message || j.result.next) : `${label}完成`)
          : ((j.error && (j.error.hint || j.error.message || j.error.code)) || `${label}失败`))
        : (ok ? `${label}完成` : (res.stderr || res.stdout || res.errMsg || `退出码 ${res.exitCode}`));

      if (ch) {
        const canon = canonicalPlatform(ch);
        if (op === 'check') {
          const event = ok ? 'crawl_ok'
            : errCode === 'NEED_LOGIN' ? 'auth_expired'
            : errCode === 'RATE_LIMITED' ? 'rate_limited'
            : errCode === 'PLATFORM_BLOCKED' ? 'platform_blocked'
            : 'upstream_broken';
          this.appendRiskEvent({ platform: canon, source: 'agent-reach', event, requests: 1, code: errCode, detail: `check -> ${msg}` });
          this.recordCircuitResult(canon, event, errCode);
        } else if ((op === 'login' || op === 'loginImport' || op === 'loginSync') && ok) {
          this.resetCircuit(canon);
          this.appendRiskEvent({ platform: canon, source: 'agent-reach', event: 'crawl_ok', requests: 1, code: 'OK', detail: `${op} -> 登录已更新` });
        } else if (op === 'logout' && ok) {
          this.resetCircuit(canon);
          this.appendRiskEvent({ platform: canon, source: 'agent-reach', event: 'auth_expired', requests: 1, code: 'NEED_LOGIN', detail: '已手动退出登录' });
        }
      }
      this.addLog('agent-reach ' + args.join(' '), ok, msg);
      const view = await this.snapshot(true);
      return Object.assign(view, { actionOk: ok, message: msg });
    } finally {
      this.busy = null;
      this.task = null;
    }
  }

  progress() {
    if (!this.task) return { busy: false };
    return {
      busy: true,
      op: this.task.op,
      channel: this.task.channel,
      label: this.task.label,
      stage: this.task.stage,
      lastLine: this.task.lastLine,
      elapsedSec: Math.max(0, Math.floor((Date.now() - this.task.startedAt) / 1000)),
    };
  }

  async reportEvent(body) {
    const canon = canonicalPlatform(body && (body.platform || body.channel));
    if (!canon) throw new Error('缺少 platform 参数');
    const code = String((body && body.code) || 'OK').toUpperCase();
    const event = String((body && body.event) || (
      code === 'NEED_LOGIN' ? 'auth_expired'
        : code === 'RATE_LIMITED' ? 'rate_limited'
        : code === 'PLATFORM_BLOCKED' ? 'platform_blocked'
        : code === 'OK' ? 'crawl_ok'
        : 'upstream_broken'
    ));
    const source = String((body && body.source) || 'mediacrawler-hub');
    const detail = String((body && body.detail) || '');
    const requests = Math.max(1, Number((body && body.requests) || 1) || 1);
    this.appendRiskEvent({ platform: canon, source, event, requests, code, detail });
    this.recordCircuitResult(canon, event, code, Number((body && body.retryAfterSec) || 0) || 0);
    this.addLog(`report ${canon} ${event}`, event === 'crawl_ok', `${code}${detail ? ': ' + detail : ''}`);
    if (this.onChange) this.onChange();
    return this.snapshot(false);
  }

  _resolveXhsInternational(explicitFlag) {
    if (typeof explicitFlag === 'boolean') return explicitFlag;
    if (process.env.MC_XHS_INTERNATIONAL !== undefined && process.env.MC_XHS_INTERNATIONAL !== '') {
      return ['1', 'true', 'yes', 'on'].includes(String(process.env.MC_XHS_INTERNATIONAL).trim().toLowerCase());
    }
    // Smart auto-detection from session.json: prefer rednote.com when rednote holds id_token (or only rednote has auth cookies)
    const sess = this.readSessionMeta().byPlatform.xiaohongshu;
    const doms = (sess && sess.authDomains) || [];
    const idDoms = (sess && sess.idTokenDomains) || [];
    const isRed = (d) => d === 'rednote.com' || d.endsWith('.rednote.com');
    const isXhs = (d) => d === 'xiaohongshu.com' || d.endsWith('.xiaohongshu.com');
    if (idDoms.some(isRed) && !idDoms.some(isXhs)) return true;
    return doms.some(isRed) && !doms.some(isXhs);
  }

  handleCrawl(args) {
    const a = args || {};
    const getComment = !!(a.get_comment === true || String(a.get_comment).toLowerCase() === 'true' || String(a.get_comment).toLowerCase() === 'yes');
    const maxNotes = Number(a.max_notes || a.crawler_max_notes_count || 15);
    const useAsync = typeof a.async === 'boolean' ? a.async : (getComment || maxNotes > 30);
    if (useAsync) return this.startCrawlJob(a);
    return this.enqueue(canonicalPlatform(a.platform || 'xhs'), () => this.crawl(a));
  }

  startCrawlJob(args) {
    const a = args || {};
    const rawPlat = String(a.platform || 'xhs').trim().toLowerCase();
    const mcPlat = MC_PLAT_MAP[rawPlat];
    if (!mcPlat) throw new Error('不支持的 MediaCrawler 平台：' + rawPlat + '（支持 xhs/dy/ks/bili/wb/tieba/zhihu）');
    const canonPlat = MC_CANONICAL[mcPlat] || rawPlat;
    if (this.readDisabledSet().has(canonPlat)) {
      const pname = (PLATFORM_META[canonPlat] && PLATFORM_META[canonPlat].name) || canonPlat;
      throw new Error(`平台 ${pname} 已在 Media Hub 关闭，如需抓取请先打开开关`);
    }
    const blocked = this.checkCircuit(canonPlat);
    if (blocked && !a.bypassCircuit) {
      return { ok: false, platform: canonPlat, mcPlatform: mcPlat, circuitOpen: true, totalLines: 0, files: [], contents: [], error: blocked.message };
    }
    const remoteLock = (this.crawlGuard && typeof this.crawlGuard.check === 'function')
      ? this.crawlGuard.check(canonPlat)
      : null;
    if (remoteLock && !a.bypassRemoteLock) {
      return { ok: false, platform: canonPlat, mcPlatform: mcPlat, remoteLocked: true, lock: remoteLock, totalLines: 0, files: [], contents: [], error: remoteLock.message };
    }
    const type = ['search', 'detail', 'creator'].includes(String(a.type)) ? String(a.type) : 'search';
    const keywords = String(a.keywords || '').trim();
    if (type === 'search' && !keywords) throw new Error('search 模式必须提供 keywords');
    if (type === 'detail' && !a.specified_id) throw new Error('detail 模式必须提供 specified_id');
    if (type === 'creator' && !a.creator_id) throw new Error('creator 模式必须提供 creator_id');

    const saveDir = String(a.save_data_path || path.join(this.dataDir, 'crawls', `${mcPlat}_${Date.now()}`)).trim();
    const jobId = `crawl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const job = {
      jobId,
      status: 'queued',
      platform: canonPlat,
      mcPlatform: mcPlat,
      type,
      keywords,
      maxNotes: Number(a.max_notes || a.crawler_max_notes_count || 15),
      getComment: !!(a.get_comment === true || String(a.get_comment).toLowerCase() === 'true' || String(a.get_comment).toLowerCase() === 'yes'),
      saveDir,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
    };
    this.jobs.set(jobId, job);
    if (this.jobs.size > 30) {
      const oldest = this.jobs.keys().next().value;
      if (oldest) this.jobs.delete(oldest);
    }
    this._saveJobs();

    const jobArgs = Object.assign({}, a, { save_data_path: saveDir });
    this.enqueue(canonPlat, async () => {
      job.status = 'running';
      job.startedAt = Date.now();
      this._saveJobs();
      try {
        const res = await this.crawl(jobArgs);
        job.result = res;
        job.status = res.ok ? 'done' : 'error';
        if (!res.ok) job.error = res.error || 'crawl failed';
      } catch (e) {
        job.status = 'error';
        job.error = e.message;
      } finally {
        job.finishedAt = Date.now();
        this._saveJobs();
      }
    }).catch(() => {});

    return {
      ok: true,
      async: true,
      jobId,
      status: 'queued',
      platform: canonPlat,
      saveDir,
      tip: '后台抓取任务已创建，请稍候调用 media_crawl_status（传 job_id）查看进度并拉取抓取结果。',
    };
  }

  _readJsonlFromFiles(files, maxRows) {
    const contents = [];
    const comments = [];
    for (const f of (files || [])) {
      try {
        if (!fs.existsSync(f.path)) continue;
        const lines = fs.readFileSync(f.path, 'utf8').split(/\r?\n/).filter(Boolean).slice(0, maxRows);
        const parsed = lines.map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
        if (/comment/i.test(path.basename(f.path))) comments.push(...parsed);
        else contents.push(...parsed);
      } catch (e) {}
    }
    return {
      contents: contents.slice(0, maxRows),
      comments: comments.slice(0, maxRows),
    };
  }

  crawlStatus(args) {
    const a = args || {};
    const jobId = String(a.job_id || a.jobId || '').trim();
    const readRows = Math.min(200, Math.max(0, Number(a.read_rows != null ? a.read_rows : 30)));
    if (!jobId) {
      return {
        ok: true,
        jobs: [...this.jobs.values()].reverse().slice(0, 15).map((j) => ({
          jobId: j.jobId,
          status: j.status,
          platform: j.platform,
          type: j.type,
          keywords: j.keywords,
          getComment: j.getComment,
          saveDir: j.saveDir,
          elapsedSec: Math.floor(((j.finishedAt || Date.now()) - j.createdAt) / 1000),
          totalLines: j.result ? j.result.totalLines : 0,
          error: j.error || null,
        })),
      };
    }
    const job = this.jobs.get(jobId);
    if (!job) throw new Error('未找到抓取任务：' + jobId);
    const elapsedSec = Math.floor(((job.finishedAt || Date.now()) - job.createdAt) / 1000);
    const out = {
      ok: true,
      jobId: job.jobId,
      status: job.status,
      platform: job.platform,
      type: job.type,
      keywords: job.keywords,
      getComment: job.getComment,
      saveDir: job.saveDir,
      elapsedSec,
      error: job.error,
      files: job.result ? job.result.files : [],
      totalLines: job.result ? job.result.totalLines : 0,
    };
    if (job.status === 'done' && job.result && readRows > 0) {
      const rows = this._readJsonlFromFiles(job.result.files, readRows);
      out.contents = rows.contents;
      out.comments = rows.comments;
    }
    return out;
  }

  async reachSearch(args) {
    const a = args || {};
    const channel = String(a.channel || '').trim();
    const action = String(a.action || 'search').trim();
    const query = String(a.query || a.target || a.node || '').trim();
    const limit = Math.min(30, Math.max(1, Number(a.limit || 10)));
    if (!/^[a-z0-9_-]{1,32}$/.test(channel)) throw new Error('无效的 channel');
    if (!/^[a-z0-9_-]{1,32}$/.test(action)) throw new Error('无效的 action');
    const canon = canonicalPlatform(channel);
    if (this.readDisabledSet().has(canon)) {
      const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
      throw new Error(`平台 ${pname} 已在 Media Hub 关闭，如需调用请先打开开关`);
    }
    const blocked = this.checkCircuit(canon);
    if (blocked && !a.bypassCircuit) {
      return { ok: false, channel: canon, circuitOpen: true, error: { code: blocked.code, message: blocked.message, retry_after_seconds: blocked.retryAfterSec || 0 } };
    }

    const cliArgs = [channel, action];
    if (query) cliArgs.push(query);
    if (['search', 'hot', 'node', 'tweets', 'posts', 'jobs', 'comments', 'hot_posts', 'hot_stocks', 'subreddit'].includes(action)) {
      cliArgs.push('--limit', String(limit));
    }
    if (a.backend && /^[a-z0-9_-]{1,32}$/i.test(String(a.backend))) {
      cliArgs.push('--backend', String(a.backend));
    }
    if (reachNeedsBrowser(canon, action)) {
      await this.ensureBrowserReady(`agent-reach:${canon}:${action}`).catch(() => {});
    }
    const res = await this.runReach(cliArgs, Number(a.timeout_ms || 90000));
    const j = res.json;
    const ok = j ? !!j.ok : (res.exitCode === 0);
    const errCode = j && j.error ? String(j.error.code || 'ERR').toUpperCase() : (ok ? 'OK' : 'ERR');
    const event = ok ? 'crawl_ok'
      : errCode === 'NEED_LOGIN' ? 'auth_expired'
      : errCode === 'RATE_LIMITED' ? 'rate_limited'
      : errCode === 'PLATFORM_BLOCKED' ? 'platform_blocked'
      : 'upstream_broken';
    const items = (j && Array.isArray(j.items)) ? j.items : [];
    const retryAfterSec = Number((j && j.error && j.error.retry_after_seconds) || 0) || 0;
    this.appendRiskEvent({
      platform: canon,
      source: 'agent-reach',
      event,
      requests: Math.max(1, items.length),
      code: errCode,
      detail: `${action} ${query.slice(0, 60)} -> ${ok ? items.length + ' items' : ((j && j.error && j.error.message) || res.stderr || res.errMsg || '')}`,
    });
    this.recordCircuitResult(canon, event, errCode, retryAfterSec);
    this.addLog('agent-reach ' + cliArgs.join(' '), ok, ok ? `返回 ${items.length} 条` : errCode);
    if (this.onChange) this.onChange();
    return j || { ok, stdout: res.stdout.slice(0, 2000), stderr: res.stderr.slice(0, 500), error: res.errMsg || undefined };
  }

  async crawl(args) {
    const a = args || {};
    const rawPlat = String(a.platform || 'xhs').trim().toLowerCase();
    const mcPlat = MC_PLAT_MAP[rawPlat];
    if (!mcPlat) throw new Error('不支持的 MediaCrawler 平台：' + rawPlat + '（支持 xhs/dy/ks/bili/wb/tieba/zhihu）');
    const canonPlat = MC_CANONICAL[mcPlat] || rawPlat;
    if (this.readDisabledSet().has(canonPlat)) {
      const pname = (PLATFORM_META[canonPlat] && PLATFORM_META[canonPlat].name) || canonPlat;
      throw new Error(`平台 ${pname} 已在 Media Hub 关闭，如需抓取请先打开开关`);
    }
    const blocked = this.checkCircuit(canonPlat);
    if (blocked && !a.bypassCircuit) {
      return { ok: false, platform: canonPlat, mcPlatform: mcPlat, circuitOpen: true, totalLines: 0, files: [], contents: [], error: blocked.message };
    }
    const remoteLock = (this.crawlGuard && typeof this.crawlGuard.check === 'function')
      ? this.crawlGuard.check(canonPlat)
      : null;
    if (remoteLock && !a.bypassRemoteLock) {
      return { ok: false, platform: canonPlat, mcPlatform: mcPlat, remoteLocked: true, lock: remoteLock, totalLines: 0, files: [], contents: [], error: remoteLock.message };
    }
    const type = ['search', 'detail', 'creator'].includes(String(a.type)) ? String(a.type) : 'search';
    const keywords = String(a.keywords || '').trim();
    if (type === 'search' && !keywords) throw new Error('search 模式必须提供 keywords');
    if (type === 'detail' && !a.specified_id) throw new Error('detail 模式必须提供 specified_id');
    if (type === 'creator' && !a.creator_id) throw new Error('creator 模式必须提供 creator_id');

    const getComment = (a.get_comment === true || String(a.get_comment).toLowerCase() === 'true' || String(a.get_comment).toLowerCase() === 'yes') ? 'yes' : 'no';
    const getSubComment = (a.get_sub_comment === true || String(a.get_sub_comment).toLowerCase() === 'true' || String(a.get_sub_comment).toLowerCase() === 'yes') ? 'yes' : 'no';
    const getMedia = (a.get_media === true || String(a.get_media).toLowerCase() === 'true' || String(a.get_media).toLowerCase() === 'yes');
    const maxNotes = Math.min(200, Math.max(1, Number(a.max_notes || a.crawler_max_notes_count || 15)));
    const startPage = Math.max(1, Number(a.start_page || a.start || 1));
    const maxComments = Math.min(100, Math.max(1, Number(a.max_comments || a.max_comments_count_singlenotes || 10)));
    const readRows = Math.min(100, Math.max(0, Number(a.read_rows != null ? a.read_rows : 20)));
    const saveDir = path.resolve(String(a.save_data_path || path.join(this.dataDir, 'crawls', `${mcPlat}_${Date.now()}`)).trim());

    if (!fs.existsSync(path.join(this.mcDir, 'main.py'))) {
      throw new Error('未找到 MediaCrawler main.py：' + this.mcDir);
    }
    fs.mkdirSync(saveDir, { recursive: true });

    // 1. Ensure shared CDP browser on port 9225 is running via Single-Flight warmup guard
    await this.ensureBrowserReady(`mediacrawler:${canonPlat}:${type}`);

    // 2. Build cross-platform MediaCrawler command (Windows/macOS/Linux)
    const runner = resolveMediaCrawlerRunner(this.mcDir);
    if (!runner.available) {
      throw new Error('未检测到 Python 或 uv 环境，请先运行安装脚本（macOS/Linux: bash scripts/setup.sh；Windows: powershell -File scripts\\setup.ps1）');
    }

    const mcArgs = runner.prefixArgs.concat([
      '--platform', mcPlat,
      '--type', type,
      '--save_data_option', 'jsonl',
      '--get_comment', getComment,
      '--get_sub_comment', getSubComment,
      '--crawler_max_notes_count', String(maxNotes),
      '--start', String(startPage),
      '--max_comments_count_singlenotes', String(maxComments),
      '--save_data_path', saveDir,
    ]);
    if (getMedia) mcArgs.push('--get_media', 'true');
    if (type === 'search') mcArgs.push('--keywords', keywords);
    else if (type === 'detail' && a.specified_id) mcArgs.push('--specified_id', String(a.specified_id));
    else if (type === 'creator' && a.creator_id) mcArgs.push('--creator_id', String(a.creator_id));

    const extraEnv = {
      MC_CDP_DEBUG_PORT: String(this.cdpPort),
      MC_CDP_CONNECT_EXISTING: '1',
      MC_AUTO_CLOSE_BROWSER: '0',
      MEDIA_HUB_RISK_LOG: this.riskFile,
      AGENT_REACH_RISK_LOG: this.riskFile,
    };
    if (mcPlat === 'xhs') {
      extraEnv.MC_XHS_INTERNATIONAL = this._resolveXhsInternational(a.xhs_international) ? '1' : '0';
      if (a.sort_type && ['general', 'popularity_descending', 'time_descending'].includes(String(a.sort_type))) {
        extraEnv.MC_XHS_SORT_TYPE = String(a.sort_type);
      }
    }
    const env = buildSubprocessEnv(extraEnv);
    const timeoutMs = Math.min(600000, Math.max(180000, Number(a.timeout_ms || 240000)));

    let leaseToken = null;
    if (this.crawlGuard && typeof this.crawlGuard.acquire === 'function') {
      leaseToken = await this.crawlGuard.acquire(canonPlat, { type, keywords });
    }
    let runRes;
    try {
      runRes = await new Promise((resolve) => {
        const child = spawnManaged(runner.cmd, mcArgs, { cwd: this.mcDir, env });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs);
        child.stdout.on('data', (d) => { stdout += d.toString('utf8'); if (stdout.length > 8 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024); });
        child.stderr.on('data', (d) => { stderr += d.toString('utf8'); if (stderr.length > 4 * 1024 * 1024) stderr = stderr.slice(-2 * 1024 * 1024); });
        child.on('error', (err) => {
          clearTimeout(timer);
          resolve({ exitCode: 1, stdout, stderr, errMsg: err.message });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ exitCode: timedOut ? 124 : (typeof code === 'number' ? code : 1), stdout, stderr, errMsg: timedOut ? 'MediaCrawler 执行超时' : null });
        });
      });
    } finally {
      await this.cdp.syncCookiesToSessionFile().catch(() => {});
      if (this.crawlGuard && typeof this.crawlGuard.release === 'function') {
        await Promise.resolve(this.crawlGuard.release(canonPlat, { leaseToken })).catch(() => {});
      }
    }

    // 3. Collect JSONL output files and any downloaded media files
    const files = [];
    const mediaFiles = [];
    let totalLines = 0;
    const walk = (dir) => {
      try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full);
          else if (ent.name.endsWith('.jsonl')) {
            const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/).filter(Boolean);
            totalLines += lines.length;
            files.push({ path: full, count: lines.length });
          } else if (/\.(jpg|jpeg|png|webp|gif|mp4|m4a|mp3)$/i.test(ent.name)) {
            mediaFiles.push(full);
          }
        }
      } catch (e) {}
    };
    walk(saveDir);

    const parsed = readRows > 0 ? this._readJsonlFromFiles(files, readRows) : { contents: [], comments: [] };

    // Auto-ingest full JSONL into unified SQLite corpus unless explicitly managed by Router
    let corpusIngest = null;
    if (this.corpus && a.ingest_corpus !== false && !a._skipAutoIngest && files.length > 0) {
      try {
        const fullRows = this._readJsonlFromFiles(files, 10000);
        const normPosts = fullRows.contents.map((r) => normalizer.normalizeMediaCrawlerPost(canonPlat, r));
        const normComments = fullRows.comments.map((r) => normalizer.normalizeMediaCrawlerComment(canonPlat, r));
        const pStats = this.corpus.upsertPosts(normPosts, {
          sessionId: a.session_id || '',
          roundTag: a.round_tag || 'direct',
          matchedQuery: keywords || String(a.specified_id || a.creator_id || ''),
        });
        const cStats = normComments.length ? this.corpus.upsertComments(normComments) : { fetched: 0, inserted: 0 };
        corpusIngest = { posts: pStats, comments: cStats };
      } catch (e) {}
    }

    // 4. Classify risk / auth result and log to risk_events.jsonl
    // INFO 行里有帖子正文，正文出现「登录」「验证」会误判，只看警告和报错
    const combined = (runRes.stdout + '\n' + runRes.stderr + '\n' + (runRes.errMsg || '')).split(/\r?\n/).filter((l) => l.trim() && !/ INFO \(/.test(l)).join('\n').slice(-2500);
    // 超时但已经抓到一部分，就用抓到的，不整批丢掉
    const ok = (runRes.exitCode === 0 || (runRes.exitCode === 124 && totalLines > 0)) && (totalLines > 0 || !/Error|Traceback/i.test(combined));
    let event = 'crawl_ok';
    let code = 'OK';
    if (!ok) {
      if (/没有权限|NEED_LOGIN|TargetClosedError/i.test(combined)) { event = 'auth_expired'; code = 'NEED_LOGIN'; }
      else if (/\b(429|461|412)\b|rate.?limit|频繁|限流/i.test(combined)) { event = 'rate_limited'; code = 'RATE_LIMITED'; }
      else if (/captcha|滑块|验证|风控/i.test(combined)) { event = 'platform_blocked'; code = 'PLATFORM_BLOCKED'; }
      else { event = 'upstream_broken'; code = 'CRAWL_ERR'; }
    }
    this.appendRiskEvent({
      platform: canonPlat,
      source: 'mediacrawler',
      event,
      requests: Math.max(1, totalLines),
      code,
      detail: `${type} kw="${keywords.slice(0, 50)}" comments=${getComment === 'yes'} -> ${ok ? totalLines + ' rows' : combined.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ')}`,
    });
    this.recordCircuitResult(canonPlat, event, code);
    this.addLog(`mediacrawler ${mcPlat} ${type}`, ok, ok ? `抓取 ${totalLines} 条 -> ${saveDir}` : code);
    if (this.onChange) this.onChange();

    return {
      ok,
      platform: canonPlat,
      mcPlatform: mcPlat,
      runner: runner.kind,
      saveDir,
      totalLines,
      files,
      mediaFiles,
      contents: parsed.contents,
      comments: parsed.comments,
      corpusIngest,
      error: ok ? null : combined.slice(-800),
    };
  }
}

MediaHub.PLATFORM_META = PLATFORM_META;
MediaHub.MC_PLAT_MAP = MC_PLAT_MAP;
MediaHub.MC_CANONICAL = MC_CANONICAL;
MediaHub.canonicalPlatform = canonicalPlatform;
MediaHub.reachNeedsBrowser = reachNeedsBrowser;
MediaHub.readSessionMeta = readSessionMetaFromHome;
MediaHub.readRiskLights = readRiskLightsFromFile;

module.exports = MediaHub;
