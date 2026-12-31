'use strict';

// Dual-Engine Unified Intent Router (Agent-Reach + MediaCrawler -> SQLite Corpus)
// Implements automatic routing, safe fallback (never bypassing NEED_LOGIN / RATE_LIMITED / PLATFORM_BLOCKED),
// TTL cache reuse, unified browser scheduling, and compact token-efficient summaries.

const { findAgentReachBinary } = require('./platform-env');
const MediaHub = require('./media-hub');
const normalizer = require('./normalizer');
const { SessionManager } = require('./session-manager');

const MC_PLATFORMS = new Set(['xiaohongshu', 'bilibili', 'douyin', 'zhihu', 'weibo', 'kuaishou', 'tieba']);
const REACH_PLATFORMS = new Set([
  'xiaohongshu', 'bilibili', 'twitter', 'reddit', 'v2ex', 'github',
  'youtube', 'boss', 'linkedin', 'xueqiu', 'instagram', 'facebook', 'xiaoyuzhou', 'web',
]);

// Error codes where falling back to another engine is FORBIDDEN (safety / compliance boundary)
const NO_FALLBACK_CODES = new Set(['NEED_LOGIN', 'AUTH_EXPIRED', 'RATE_LIMITED', 'PLATFORM_BLOCKED', 'CIRCUIT_OPEN']);

function resolveRoute(platform, intent, opts = {}) {
  const plat = normalizer.canonicalizePlatform(platform);
  const depth = String(opts.depth || 'quick').toLowerCase();
  const reachInstalled = opts.reachInstalled !== undefined ? !!opts.reachInstalled : !!findAgentReachBinary();
  const mcSupported = MC_PLATFORMS.has(plat);
  const reachSupported = REACH_PLATFORMS.has(plat) && reachInstalled;

  if (intent === 'search') {
    if (plat === 'xiaohongshu' || plat === 'bilibili') {
      if (depth === 'deep') return mcSupported ? ['mediacrawler'] : (reachSupported ? ['agent-reach'] : []);
      const chain = [];
      if (reachSupported) chain.push('agent-reach');
      if (mcSupported) chain.push('mediacrawler');
      return chain;
    }
    if (mcSupported) return ['mediacrawler'];
    if (reachSupported) return ['agent-reach'];
    return [];
  }

  if (intent === 'inspect') {
    const withComments = opts.withComments !== false;
    const withSubComments = !!opts.withSubComments;
    const maxComments = Number(opts.maxComments || 20);
    if (plat === 'xiaohongshu') {
      if (withSubComments || maxComments > 20 || depth === 'deep') {
        return mcSupported ? ['mediacrawler'] : (reachSupported ? ['agent-reach'] : []);
      }
      const chain = [];
      if (reachSupported) chain.push('agent-reach');
      if (mcSupported) chain.push('mediacrawler');
      return chain;
    }
    if (plat === 'bilibili') {
      // Agent-Reach does not expose a unified comments action for Bilibili
      if (withComments || withSubComments) {
        return mcSupported ? ['mediacrawler'] : (reachSupported ? ['agent-reach'] : []);
      }
      const chain = [];
      if (reachSupported) chain.push('agent-reach');
      if (mcSupported) chain.push('mediacrawler');
      return chain;
    }
    if (mcSupported) return ['mediacrawler'];
    if (reachSupported) return ['agent-reach'];
    return [];
  }

  if (intent === 'creator') {
    if (mcSupported) return ['mediacrawler'];
    if (reachSupported) return ['agent-reach'];
    return [];
  }

  return [];
}

// 微博按链接抓只认编号，其他平台给完整链接
const crawlTarget = (p) => (p.platform === 'weibo' ? p.native_id : p.url || p.native_id);

function classifyReachError(res) {
  if (!res) return { code: 'UPSTREAM_BROKEN', message: 'empty response' };
  const err = res.error;
  if (err && typeof err === 'object') {
    return {
      code: String(err.code || 'UPSTREAM_BROKEN').toUpperCase(),
      message: String(err.message || err.hint || 'Agent-Reach error'),
    };
  }
  if (typeof err === 'string' && err) {
    return { code: 'UPSTREAM_BROKEN', message: err };
  }
  return { code: 'UPSTREAM_BROKEN', message: String(res.stderr || 'Agent-Reach failed').slice(0, 200) };
}

function classifyMcError(res) {
  const err = String((res && res.error) || '');
  if (res && res.circuitOpen) return { code: 'CIRCUIT_OPEN', message: err || '平台处于熔断冷却期' };
  if (/没有权限|NEED_LOGIN|TargetClosedError/i.test(err)) return { code: 'NEED_LOGIN', message: err };
  if (/\b(429|461|412)\b|rate.?limit|频繁|限流/i.test(err)) return { code: 'RATE_LIMITED', message: err };
  if (/captcha|滑块|验证|风控/i.test(err)) return { code: 'PLATFORM_BLOCKED', message: err };
  if (/超时|timeout/i.test(err)) return { code: 'TIMEOUT', message: err };
  return { code: 'UPSTREAM_BROKEN', message: err || 'MediaCrawler returned no results' };
}

class ResearchRouter {
  constructor(hub, options = {}) {
    if (!hub) throw new Error('ResearchRouter requires MediaHub instance');
    this.hub = hub;
    this.corpus = options.corpus || hub.corpus;
    this.sessions = options.sessions || new SessionManager(this.corpus);
    this.bridge = options.bridge || null;
    this.defaultCacheTtlSec = options.defaultCacheTtlSec != null ? Number(options.defaultCacheTtlSec) : 43200; // 12h
  }

  _notifyBridge(payload) {
    if (this.bridge && typeof this.bridge.notify === 'function') {
      this.bridge.notify(payload).catch(() => {});
    }
  }

  _reachInstalled() {
    return typeof this.hub._testReachInstalled === 'boolean'
      ? this.hub._testReachInstalled
      : !!findAgentReachBinary();
  }

  async _execSearchSingle(platform, query, opts) {
    const plat = normalizer.canonicalizePlatform(platform);
    const depth = String(opts.depth || 'quick').toLowerCase();
    const limit = Math.min(200, Math.max(1, Number(opts.limit || 10)));
    const sessionId = opts.session_id || '';
    const roundTag = opts.round_tag || 'round1';
    const ttlSec = opts.force_refresh ? 0 : (opts.cache_ttl_sec != null ? Number(opts.cache_ttl_sec) : this.defaultCacheTtlSec);

    // 1. Check disabled & circuit state
    if (this.hub.readDisabledSet().has(plat)) {
      return { ok: false, platform: plat, query, error_code: 'PLATFORM_DISABLED', error: `平台 ${plat} 已在 Media Hub 关闭` };
    }
    const circuit = this.hub.checkCircuit(plat);
    if (circuit && !opts.bypass_circuit) {
      if (sessionId) {
        this.sessions.recordCheckpoint(sessionId, {
          platform: plat, action: 'search', queryOrTarget: query, depth,
          errorCode: circuit.code || 'CIRCUIT_OPEN', reason: circuit.message,
          args: { limit, sort: opts.sort },
        });
      }
      return { ok: false, platform: plat, query, error_code: circuit.code || 'CIRCUIT_OPEN', error: circuit.message, checkpointed: !!sessionId };
    }

    // 2. Hard budget check
    const budgetCheck = this.sessions.checkBudget(sessionId, 'search', { platform: plat });
    if (!budgetCheck.allowed) {
      return { ok: false, platform: plat, query, error_code: budgetCheck.code, error: budgetCheck.message, remaining: budgetCheck.remaining };
    }

    // 3. TTL cache hit check
    const freshRun = this.corpus.findFreshRun({ platform: plat, action: 'search', queryOrTarget: query, depth, ttlSec });
    if (freshRun) {
      const postIds = this.corpus.reuseRun(freshRun.run_id, { sessionId, matchedQuery: query });
      return { ok: true, platform: plat, query, engine: 'cache', cache_hit: true, fetched: postIds.length, inserted: 0, deduped: postIds.length, post_ids: postIds };
    }

    // 4. Resolve engine chain & execute with safe fallback
    const chain = resolveRoute(plat, 'search', { depth, reachInstalled: this._reachInstalled() });
    if (!chain.length) {
      return {
        ok: false,
        platform: plat,
        query,
        error_code: 'UNSUPPORTED_PLATFORM',
        error: `平台 ${plat} 暂无可用后端（请检查是否安装了 Agent-Reach 或 MediaCrawler）`,
      };
    }

    let lastErr = null;
    for (let i = 0; i < chain.length; i++) {
      const engine = chain[i];
      const t0 = Date.now();
      try {
        if (engine === 'agent-reach') {
          const needsBrowser = MediaHub.reachNeedsBrowser(plat, 'search');
          const res = await this.hub.enqueue(plat, () => this.hub.reachSearch({
            channel: plat,
            action: plat === 'linkedin' ? 'jobs' : 'search',
            query,
            limit: Math.min(30, limit),
          }), { needsBrowser });
          const elapsedMs = Date.now() - t0;
          const items = (res && Array.isArray(res.items)) ? res.items : [];
          if (res && res.ok && items.length > 0) {
            const normPosts = items.map((it) => normalizer.normalizeReachItem(plat, it));
            const stats = this.corpus.upsertPosts(normPosts, { sessionId, roundTag, matchedQuery: query });
            this.corpus.recordCrawlRun({
              sessionId, platform: plat, engine, action: 'search', queryOrTarget: query, depth,
              status: 'ok', errorCode: 'OK', fetchedCount: stats.fetched, newCount: stats.inserted, elapsedMs, postIds: stats.postIds,
            });
            this.sessions.recordUsage(sessionId, 'search', { platform: plat, postsAdded: stats.inserted });
            return {
              ok: true,
              platform: plat,
              query,
              engine,
              fallback_used: i > 0,
              fetched: stats.fetched,
              inserted: stats.inserted,
              deduped: stats.deduped,
              post_ids: stats.postIds,
              elapsed_ms: elapsedMs,
            };
          }
          const errInfo = (res && res.ok && items.length === 0)
            ? { code: 'EMPTY', message: 'Agent-Reach returned 0 items' }
            : classifyReachError(res);
          lastErr = Object.assign({ engine }, errInfo);
          this.corpus.recordCrawlRun({
            sessionId, platform: plat, engine, action: 'search', queryOrTarget: query, depth,
            status: 'error', errorCode: errInfo.code, fetchedCount: 0, newCount: 0, elapsedMs,
          });
          if (NO_FALLBACK_CODES.has(errInfo.code)) break;
        } else if (engine === 'mediacrawler') {
          const mcRes = await this.hub.enqueue(plat, () => this.hub.crawl({
            platform: plat,
            keywords: query,
            type: 'search',
            max_notes: limit,
            get_comment: false,
            sort_type: opts.sort || 'popularity_descending',
            xhs_international: opts.xhs_international,
            read_rows: 0,
            _skipAutoIngest: true,
          }), { needsBrowser: true });
          const elapsedMs = Date.now() - t0;
          if (mcRes && mcRes.ok && mcRes.files && mcRes.files.length > 0) {
            const fullRows = this.hub._readJsonlFromFiles(mcRes.files, 10000);
            const normPosts = fullRows.contents.map((r) => normalizer.normalizeMediaCrawlerPost(plat, r));
            const normComments = fullRows.comments.map((r) => normalizer.normalizeMediaCrawlerComment(plat, r));
            const pStats = this.corpus.upsertPosts(normPosts, { sessionId, roundTag, matchedQuery: query });
            const cStats = normComments.length ? this.corpus.upsertComments(normComments) : { fetched: 0, inserted: 0 };
            this.corpus.recordCrawlRun({
              sessionId, platform: plat, engine, action: 'search', queryOrTarget: query, depth,
              status: 'ok', errorCode: 'OK', fetchedCount: pStats.fetched, newCount: pStats.inserted, elapsedMs, postIds: pStats.postIds,
            });
            this.sessions.recordUsage(sessionId, 'search', { platform: plat, postsAdded: pStats.inserted });
            return {
              ok: true,
              platform: plat,
              query,
              engine,
              fallback_used: i > 0,
              fetched: pStats.fetched,
              inserted: pStats.inserted,
              deduped: pStats.deduped,
              comments_fetched: cStats.fetched,
              post_ids: pStats.postIds,
              elapsed_ms: elapsedMs,
            };
          }
          const errInfo = classifyMcError(mcRes);
          lastErr = Object.assign({ engine }, errInfo);
          this.corpus.recordCrawlRun({
            sessionId, platform: plat, engine, action: 'search', queryOrTarget: query, depth,
            status: 'error', errorCode: errInfo.code, fetchedCount: 0, newCount: 0, elapsedMs,
          });
          if (NO_FALLBACK_CODES.has(errInfo.code)) break;
        }
      } catch (e) {
        const elapsedMs = Date.now() - t0;
        lastErr = { engine, code: 'UPSTREAM_BROKEN', message: e && e.message ? e.message : String(e) };
        this.corpus.recordCrawlRun({
          sessionId, platform: plat, engine, action: 'search', queryOrTarget: query, depth,
          status: 'error', errorCode: 'UPSTREAM_BROKEN', fetchedCount: 0, newCount: 0, elapsedMs,
        });
      }
    }

    const finalCode = (lastErr && lastErr.code) || 'UPSTREAM_BROKEN';
    const finalMsg = (lastErr && lastErr.message) || 'search failed';
    if (sessionId) {
      this.sessions.recordCheckpoint(sessionId, {
        platform: plat,
        action: 'search',
        queryOrTarget: query,
        depth,
        errorCode: finalCode,
        reason: finalMsg,
        args: { limit, sort: opts.sort },
      });
      if (NO_FALLBACK_CODES.has(finalCode)) {
        this._notifyBridge({
          title: `⚠️ 调研断点 · ${plat}`,
          body: `${finalCode}：已保存断点（搜索词「${query.slice(0, 24)}」），处理后可断点续跑`,
          level: 'warn',
          platform: plat,
          sessionId,
          event: finalCode,
        });
      }
    }
    return {
      ok: false,
      platform: plat,
      query,
      engine: lastErr ? lastErr.engine : chain[0],
      error_code: finalCode,
      error: finalMsg,
      checkpointed: !!sessionId,
    };
  }

  /** 搜完只给讨论最多的 5 条补评论：逐条全抓要三四分钟，还容易被限流 */
  async _fetchTopComments(plat, query, postIds) {
    if (!MC_PLATFORMS.has(plat) || !postIds.length) return null;
    const items = this.corpus.queryCorpus({ post_ids: postIds, sort: 'comments', limit: 100 }).items;
    const have = items.filter((p) => p.stored_comments).length;
    const targets = items.filter((p) => p.metrics.comments > 0 && !p.stored_comments).slice(0, Math.max(0, 5 - have))
      .map((p) => this.corpus.getPost(p.post_id));
    if (!targets.length) return null;
    const t0 = Date.now();
    const res = await this.hub.enqueue(plat, () => this.hub.crawl({
      platform: plat, type: 'detail', specified_id: targets.map(crawlTarget).join(','),
      get_comment: true, max_comments: 10, read_rows: 0, _skipAutoIngest: true,
    }), { needsBrowser: true }).catch((e) => ({ ok: false, error: e.message }));
    const rows = this.hub._readJsonlFromFiles((res && res.files) || [], 10000).comments.map((c) => normalizer.normalizeMediaCrawlerComment(plat, c));
    if (rows.length) this.corpus.upsertComments(rows);
    const err = rows.length || res.ok ? null : classifyMcError(res);
    this.corpus.recordCrawlRun({
      platform: plat, engine: 'mediacrawler', action: 'comments', queryOrTarget: query,
      status: err ? 'error' : 'ok', errorCode: err ? err.code : 'OK', fetchedCount: rows.length, elapsedMs: Date.now() - t0,
    });
    return Object.assign({ kind: 'comments', platform: plat, query }, err
      ? { ok: false, error_code: err.code, error: err.message }
      : { ok: true, fetched: rows.length, post_ids: [...new Set(rows.map((c) => c.post_id))] });
  }

  /** runs：每抓完一组就往里放，调用方可以提前看到已完成的部分 */
  async search(args = {}, runs = []) {
    const platforms = (Array.isArray(args.platforms) ? args.platforms : [args.platform || args.platforms])
      .flatMap((p) => String(p || '').split(','))
      .map((s) => normalizer.canonicalizePlatform(s))
      .filter(Boolean);
    const queries = (Array.isArray(args.queries) ? args.queries : [args.query || args.keywords || args.queries])
      .flatMap((q) => (Array.isArray(q) ? q : [String(q || '')]))
      .map((s) => s.trim())
      .filter(Boolean);

    if (!platforms.length) throw new Error('research_search 必须提供至少一个平台（platforms）');
    if (!queries.length) throw new Error('research_search 必须提供至少一个搜索词（queries）');

    for (const plat of platforms) {
      for (const q of queries) {
        const r = await this._execSearchSingle(plat, q, args);
        runs.push(r);
        const c = r.ok && args.get_comment ? await this._fetchTopComments(plat, q, r.post_ids) : null;
        if (c) runs.push(c);
        // Stop remaining queries on the SAME platform if auth/rate/block tripped
        const failed = [r, c].find((x) => x && !x.ok);
        if (failed && NO_FALLBACK_CODES.has(failed.error_code)) {
          break;
        }
      }
    }

    const okRuns = runs.filter((r) => r.ok);
    const failedRuns = runs.filter((r) => !r.ok);
    const session = args.session_id ? this.sessions.get(args.session_id) : null;
    return {
      ok: okRuns.length > 0,
      partial: okRuns.length > 0 && failedRuns.length > 0,
      session_id: args.session_id || '',
      summary: {
        total_tasks: runs.length,
        succeeded: okRuns.length,
        failed: failedRuns.length,
        total_fetched: okRuns.reduce((s, r) => s + Number(r.fetched || 0), 0),
        total_new: okRuns.reduce((s, r) => s + Number(r.inserted || 0), 0),
        cache_hits: okRuns.filter((r) => r.cache_hit).length,
      },
      runs,
      budget_remaining: session ? this.sessions.computeRemaining(session) : null,
    };
  }

  _inferPlatformFromUrl(url) {
    const u = String(url || '').toLowerCase();
    if (/xiaohongshu\.com|rednote\.com|xhslink\.com/.test(u)) return 'xiaohongshu';
    if (/bilibili\.com|b23\.tv/.test(u)) return 'bilibili';
    if (/douyin\.com|iesdouyin\.com/.test(u)) return 'douyin';
    if (/zhihu\.com/.test(u)) return 'zhihu';
    if (/weibo\.com|weibo\.cn/.test(u)) return 'weibo';
    if (/kuaishou\.com/.test(u)) return 'kuaishou';
    if (/tieba\.baidu\.com/.test(u)) return 'tieba';
    if (/x\.com|twitter\.com/.test(u)) return 'twitter';
    if (/reddit\.com/.test(u)) return 'reddit';
    if (/youtube\.com|youtu\.be/.test(u)) return 'youtube';
    if (/github\.com/.test(u)) return 'github';
    if (/v2ex\.com/.test(u)) return 'v2ex';
    if (/zhipin\.com/.test(u)) return 'boss';
    if (/linkedin\.com/.test(u)) return 'linkedin';
    if (/xueqiu\.com/.test(u)) return 'xueqiu';
    if (/xiaoyuzhoufm\.com/.test(u)) return 'xiaoyuzhou';
    return 'web';
  }

  async inspect(args = {}, results = []) {
    const targets = [];
    for (const pid of (Array.isArray(args.post_ids) ? args.post_ids : (args.post_id ? [args.post_id] : []))) {
      const p = this.corpus.getPost(pid);
      if (p) {
        targets.push({ post_id: p.post_id, platform: p.platform, native_id: p.native_id, url: p.url });
      } else {
        const [plat, ...rest] = String(pid).split(':');
        if (plat && rest.length) {
          targets.push({ post_id: String(pid), platform: normalizer.canonicalizePlatform(plat), native_id: rest.join(':'), url: '' });
        }
      }
    }
    for (const u of (Array.isArray(args.urls) ? args.urls : (args.url ? [args.url] : []))) {
      const url = String(u || '').trim();
      if (!url) continue;
      const plat = normalizer.canonicalizePlatform(args.platform || this._inferPlatformFromUrl(url));
      const nid = normalizer.extractNativeIdFromUrl(plat, url);
      targets.push({ post_id: nid ? `${plat}:${nid}` : '', platform: plat, native_id: nid, url });
    }
    if (!targets.length) throw new Error('research_inspect 必须提供 post_ids 或 urls');

    const sessionId = args.session_id || '';
    const withComments = args.with_comments !== false;
    const withSubComments = !!args.with_sub_comments;
    const maxComments = Math.min(100, Math.max(1, Number(args.max_comments || 20)));
    const depth = String(args.depth || (withSubComments || maxComments > 20 ? 'deep' : 'quick')).toLowerCase();

    const budgetCheck = this.sessions.checkBudget(sessionId, 'inspect', { count: targets.length });
    if (!budgetCheck.allowed) {
      return { ok: false, error_code: budgetCheck.code, error: budgetCheck.message, remaining: budgetCheck.remaining };
    }

    for (const t of targets) {
      const plat = t.platform;
      const chain = resolveRoute(plat, 'inspect', {
        depth,
        withComments,
        withSubComments,
        maxComments,
        reachInstalled: this._reachInstalled(),
      });
      if (!chain.length) {
        results.push({ ok: false, target: t.post_id || t.url, platform: plat, error_code: 'UNSUPPORTED_PLATFORM', error: `平台 ${plat} 暂无可用后端` });
        continue;
      }

      let done = false;
      let lastErr = null;
      for (const engine of chain) {
        const t0 = Date.now();
        try {
          if (engine === 'agent-reach') {
            const targetArg = t.url || t.native_id;
            const needsBrowser = MediaHub.reachNeedsBrowser(plat, 'read');
            const readRes = await this.hub.enqueue(plat, () => this.hub.reachSearch({
              channel: plat,
              action: 'read',
              query: targetArg,
              limit: 1,
            }), { needsBrowser });

            let postId = t.post_id;
            if (readRes && readRes.ok && Array.isArray(readRes.items) && readRes.items.length) {
              const normPosts = readRes.items.map((it) => normalizer.normalizeReachItem(plat, it));
              this.corpus.upsertPosts(normPosts, { sessionId, roundTag: 'inspect', matchedQuery: targetArg });
              postId = normPosts[0].post_id;
            } else if (readRes && !readRes.ok) {
              const errInfo = classifyReachError(readRes);
              lastErr = Object.assign({ engine }, errInfo);
              if (NO_FALLBACK_CODES.has(errInfo.code)) break;
              continue;
            }

            let cInserted = 0;
            if (withComments && plat === 'xiaohongshu' && targetArg) {
              const cRes = await this.hub.enqueue(plat, () => this.hub.reachSearch({
                channel: 'xiaohongshu',
                action: 'comments',
                query: targetArg,
                limit: Math.min(50, maxComments),
              }), { needsBrowser: true });
              if (cRes && cRes.ok && Array.isArray(cRes.items)) {
                const normC = cRes.items.map((it) => normalizer.normalizeReachComment(plat, postId, it));
                cInserted = this.corpus.upsertComments(normC).inserted;
              }
            }

            this.corpus.recordCrawlRun({
              sessionId, platform: plat, engine, action: 'inspect', queryOrTarget: targetArg, depth,
              status: 'ok', errorCode: 'OK', fetchedCount: 1, newCount: cInserted, elapsedMs: Date.now() - t0,
            });
            this.sessions.recordUsage(sessionId, 'inspect', { platform: plat, count: 1 });
            results.push({
              ok: true,
              post_id: postId,
              platform: plat,
              engine,
            });
            done = true;
            break;
          } else if (engine === 'mediacrawler') {
            const specId = crawlTarget(t);
            const mcRes = await this.hub.enqueue(plat, () => this.hub.crawl({
              platform: plat,
              type: 'detail',
              specified_id: specId,
              get_comment: withComments,
              max_comments: maxComments,
              get_sub_comment: withSubComments,
              read_rows: 0,
              _skipAutoIngest: true,
            }), { needsBrowser: true });
            const elapsedMs = Date.now() - t0;
            if (mcRes && mcRes.ok && mcRes.files && mcRes.files.length > 0) {
              const fullRows = this.hub._readJsonlFromFiles(mcRes.files, 10000);
              const normPosts = fullRows.contents.map((r) => normalizer.normalizeMediaCrawlerPost(plat, r));
              const normComments = fullRows.comments.map((r) => normalizer.normalizeMediaCrawlerComment(plat, r));
              const pStats = this.corpus.upsertPosts(normPosts, { sessionId, roundTag: 'inspect', matchedQuery: specId });
              const cStats = normComments.length ? this.corpus.upsertComments(normComments) : { fetched: 0, inserted: 0 };
              const postId = (normPosts[0] && normPosts[0].post_id) || t.post_id;
              this.corpus.recordCrawlRun({
                sessionId, platform: plat, engine, action: 'inspect', queryOrTarget: specId, depth,
                status: 'ok', errorCode: 'OK', fetchedCount: pStats.fetched + cStats.fetched, newCount: cStats.inserted, elapsedMs,
              });
              this.sessions.recordUsage(sessionId, 'inspect', { platform: plat, count: 1 });
              results.push({
                ok: true,
                post_id: postId,
                platform: plat,
                engine,
                comments_fetched: cStats.fetched,
              });
              done = true;
              break;
            }
            const errInfo = classifyMcError(mcRes);
            lastErr = Object.assign({ engine }, errInfo);
            this.corpus.recordCrawlRun({
              sessionId, platform: plat, engine, action: 'inspect', queryOrTarget: specId, depth,
              status: 'error', errorCode: errInfo.code, fetchedCount: 0, newCount: 0, elapsedMs,
            });
            if (NO_FALLBACK_CODES.has(errInfo.code)) break;
          }
        } catch (e) {
          lastErr = { engine, code: 'UPSTREAM_BROKEN', message: e && e.message ? e.message : String(e) };
        }
      }

      if (!done) {
        const errCode = (lastErr && lastErr.code) || 'UPSTREAM_BROKEN';
        const errMsg = (lastErr && lastErr.message) || 'inspect failed';
        if (sessionId) {
          this.sessions.recordCheckpoint(sessionId, {
            platform: plat, action: 'inspect', queryOrTarget: t.post_id || t.url, depth,
            errorCode: errCode, reason: errMsg,
            args: { with_comments: withComments, max_comments: maxComments },
          });
        }
        results.push({ ok: false, target: t.post_id || t.url, platform: plat, error_code: errCode, error: errMsg, checkpointed: !!sessionId });
      }
    }

    const session = sessionId ? this.sessions.get(sessionId) : null;
    return {
      ok: results.some((r) => r.ok),
      session_id: sessionId,
      inspected: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
      budget_remaining: session ? this.sessions.computeRemaining(session) : null,
    };
  }

  async creator(args = {}) {
    const plat = normalizer.canonicalizePlatform(args.platform || this._inferPlatformFromUrl(args.creator_id || args.url));
    const creatorId = String(args.creator_id || args.url || '').trim();
    if (!creatorId) throw new Error('research_creator 必须提供 creator_id 或作者主页链接');

    const sessionId = args.session_id || '';
    const maxNotes = Math.min(50, Math.max(1, Number(args.max_notes || 15)));
    const chain = resolveRoute(plat, 'creator', { reachInstalled: this._reachInstalled() });
    if (!chain.length) {
      return { ok: false, platform: plat, error_code: 'UNSUPPORTED_PLATFORM', error: `平台 ${plat} 不支持创作者主页抓取` };
    }

    const engine = chain[0];
    const t0 = Date.now();
    if (engine === 'mediacrawler') {
      const mcRes = await this.hub.enqueue(plat, () => this.hub.crawl({
        platform: plat,
        type: 'creator',
        creator_id: creatorId,
        max_notes: maxNotes,
        get_comment: false,
        read_rows: 0,
        _skipAutoIngest: true,
      }), { needsBrowser: true });
      const elapsedMs = Date.now() - t0;
      if (mcRes && mcRes.ok && mcRes.files && mcRes.files.length > 0) {
        const fullRows = this.hub._readJsonlFromFiles(mcRes.files, 10000);
        const normPosts = fullRows.contents.map((r) => normalizer.normalizeMediaCrawlerPost(plat, r));
        const stats = this.corpus.upsertPosts(normPosts, { sessionId, roundTag: 'creator', matchedQuery: creatorId });
        this.corpus.recordCrawlRun({
          sessionId, platform: plat, engine, action: 'creator', queryOrTarget: creatorId, depth: 'deep',
          status: 'ok', errorCode: 'OK', fetchedCount: stats.fetched, newCount: stats.inserted, elapsedMs,
        });
        return {
          ok: true,
          platform: plat,
          engine,
          creator_id: creatorId,
          fetched_posts: stats.fetched,
          post_ids: stats.postIds,
        };
      }
      const errInfo = classifyMcError(mcRes);
      return { ok: false, platform: plat, engine, error_code: errInfo.code, error: errInfo.message };
    }

    // Agent-Reach profile / tweets / posts / user
    const actionMap = { twitter: 'tweets', instagram: 'posts', v2ex: 'user' };
    const reachAction = actionMap[plat] || 'profile';
    const res = await this.hub.enqueue(plat, () => this.hub.reachSearch({
      channel: plat,
      action: reachAction,
      query: creatorId,
      limit: Math.min(20, maxNotes),
    }), { needsBrowser: MediaHub.reachNeedsBrowser(plat, reachAction) });
    if (res && res.ok && Array.isArray(res.items)) {
      const normPosts = res.items.map((it) => normalizer.normalizeReachItem(plat, it));
      const stats = this.corpus.upsertPosts(normPosts, { sessionId, roundTag: 'creator', matchedQuery: creatorId });
      return {
        ok: true,
        platform: plat,
        engine,
        creator_id: creatorId,
        fetched_posts: stats.fetched,
        post_ids: stats.postIds,
      };
    }
    const errInfo = classifyReachError(res);
    return { ok: false, platform: plat, engine, error_code: errInfo.code, error: errInfo.message };
  }

  async resumeSession(sessionId, { execute = false, platformFilter = '' } = {}) {
    const sess = this.sessions.get(sessionId);
    if (!sess) throw new Error('未找到调研会话：' + sessionId);
    const pending = this.sessions.getPendingCheckpoints(sessionId).filter(
      (c) => !platformFilter || c.platform === normalizer.canonicalizePlatform(platformFilter)
    );
    if (!execute) {
      return {
        ok: true,
        session_id: sessionId,
        pending_count: pending.length,
        pending_checkpoints: pending,
        tip: pending.length
          ? '如需自动重跑这些断点任务，请传 execute=true（请先确保对应平台已完成扫码登录并重置熔断）。'
          : '该会话没有待续跑的失败断点。',
      };
    }
    const replayed = [];
    for (const cp of pending) {
      let r;
      if (cp.action === 'search') {
        r = await this._execSearchSingle(cp.platform, cp.query_or_target, Object.assign({
          session_id: sessionId,
          depth: cp.depth || 'quick',
          force_refresh: true,
        }, cp.args || {}));
      } else if (cp.action === 'inspect') {
        r = await this.inspect(Object.assign({
          session_id: sessionId,
          post_ids: cp.query_or_target.includes(':') ? [cp.query_or_target] : [],
          urls: /^https?:\/\//i.test(cp.query_or_target) ? [cp.query_or_target] : [],
          depth: cp.depth || 'quick',
        }, cp.args || {}));
      } else {
        r = { ok: false, error: 'unsupported checkpoint action: ' + cp.action };
      }
      if (r && r.ok) {
        this.sessions.markCheckpoint(sessionId, cp.checkpoint_id, 'resolved', 'resumed ok');
      }
      replayed.push({ checkpoint_id: cp.checkpoint_id, platform: cp.platform, action: cp.action, target: cp.query_or_target, ok: !!(r && r.ok), detail: r });
    }
    const resolvedCount = replayed.filter((x) => x.ok).length;
    if (replayed.length > 0) {
      this._notifyBridge({
        title: `✦ 调研断点续跑完成`,
        body: `会话「${sess.topic.slice(0, 24)}」重跑 ${replayed.length} 项，恢复 ${resolvedCount} 项`,
        level: resolvedCount === replayed.length ? 'ok' : 'warn',
        sessionId,
        event: 'resume_done',
      });
    }
    return {
      ok: replayed.some((x) => x.ok) || pending.length === 0,
      session_id: sessionId,
      replayed_count: replayed.length,
      resolved_count: resolvedCount,
      remaining_pending: this.sessions.getPendingCheckpoints(sessionId).length,
      replayed,
    };
  }
}

ResearchRouter.resolveRoute = resolveRoute;
ResearchRouter.NO_FALLBACK_CODES = NO_FALLBACK_CODES;

module.exports = {
  ResearchRouter,
  crawlTarget,
  resolveRoute,
  NO_FALLBACK_CODES,
};
