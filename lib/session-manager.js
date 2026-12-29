'use strict';

// Research Session & Hard Budget Manager (quick / standard / deep tiers + checkpoint resume)

const TIER_PRESETS = {
  quick: {
    tier: 'quick',
    label: '速查',
    max_rounds: 1,
    max_queries_per_platform: 2,
    max_total_posts: 30,
    max_inspected_posts: 3,
    max_media_extracts: 2,
    confirm_before_run: false,
  },
  standard: {
    tier: 'standard',
    label: '标准',
    max_rounds: 2,
    max_queries_per_platform: 4,
    max_total_posts: 120,
    max_inspected_posts: 15,
    max_media_extracts: 5,
    confirm_before_run: true,
  },
  deep: {
    tier: 'deep',
    label: '深度',
    max_rounds: 3,
    max_queries_per_platform: 8,
    max_total_posts: 300,
    max_inspected_posts: 40,
    max_media_extracts: 12,
    confirm_before_run: true,
  },
};

function getTierBudget(tier, overrides = {}) {
  const key = TIER_PRESETS[String(tier || '').toLowerCase()] ? String(tier).toLowerCase() : 'standard';
  const base = Object.assign({}, TIER_PRESETS[key]);
  if (overrides && typeof overrides === 'object') {
    for (const k of ['max_rounds', 'max_queries_per_platform', 'max_total_posts', 'max_inspected_posts', 'max_media_extracts']) {
      if (overrides[k] != null && Number.isFinite(Number(overrides[k])) && Number(overrides[k]) > 0) {
        base[k] = Math.floor(Number(overrides[k]));
      }
    }
  }
  return base;
}

class SessionManager {
  constructor(corpus) {
    if (!corpus) throw new Error('SessionManager requires CorpusDB instance');
    this.corpus = corpus;
  }

  create({ topic, tier = 'standard', budgetOverrides = null, notes = '' }) {
    const cleanTopic = String(topic || '').trim();
    if (!cleanTopic) throw new Error('创建调研会话必须提供 topic（调研主题）');
    const budget = getTierBudget(tier, budgetOverrides);
    return this.corpus.createSession({
      topic: cleanTopic,
      tier: budget.tier,
      budget,
      notes,
    });
  }

  get(sessionId) {
    return this.corpus.getSession(sessionId);
  }

  list(limit = 20) {
    return this.corpus.listSessions(limit);
  }

  close(sessionId, notes = '') {
    const cur = this.corpus.getSession(sessionId);
    if (!cur) throw new Error('未找到调研会话：' + sessionId);
    return this.corpus.updateSession(sessionId, {
      status: 'closed',
      notes: notes || cur.notes,
    });
  }

  computeRemaining(session) {
    if (!session) return null;
    const b = session.budget || TIER_PRESETS.standard;
    const u = session.usage || {};
    const byPlat = u.searches_by_platform || {};
    return {
      posts_remaining: Math.max(0, Number(b.max_total_posts || 120) - Number(u.total_posts_fetched || 0)),
      inspects_remaining: Math.max(0, Number(b.max_inspected_posts || 15) - Number(u.inspected_posts || 0)),
      media_extracts_remaining: Math.max(0, Number(b.max_media_extracts || 5) - Number(u.media_extracts || 0)),
      queries_used_by_platform: byPlat,
      max_queries_per_platform: Number(b.max_queries_per_platform || 4),
    };
  }

  checkBudget(sessionId, kind, { platform = '', count = 1 } = {}) {
    if (!sessionId) return { allowed: true };
    const sess = this.corpus.getSession(sessionId);
    if (!sess) return { allowed: false, code: 'SESSION_NOT_FOUND', message: '未找到调研会话：' + sessionId };
    if (sess.status === 'closed') {
      return { allowed: false, code: 'SESSION_CLOSED', message: '该调研会话已关闭，请创建新会话或重新开启' };
    }
    const b = sess.budget || TIER_PRESETS.standard;
    const u = sess.usage || {};
    const n = Math.max(1, Number(count || 1));

    if (kind === 'search') {
      const usedPlat = Number((u.searches_by_platform && u.searches_by_platform[platform]) || 0);
      if (usedPlat + 1 > Number(b.max_queries_per_platform || 4)) {
        return {
          allowed: false,
          code: 'BUDGET_EXHAUSTED',
          message: `平台 ${platform} 已达本档位（${sess.tier}）单平台最大搜索词上限（${b.max_queries_per_platform} 个）`,
          remaining: this.computeRemaining(sess),
        };
      }
      if (Number(u.total_posts_fetched || 0) >= Number(b.max_total_posts || 120)) {
        return {
          allowed: false,
          code: 'BUDGET_EXHAUSTED',
          message: `本会话已达总抓帖上限（${b.max_total_posts} 条），请直接基于当前语料库分析或升级档位`,
          remaining: this.computeRemaining(sess),
        };
      }
    } else if (kind === 'inspect') {
      if (Number(u.inspected_posts || 0) + n > Number(b.max_inspected_posts || 15)) {
        return {
          allowed: false,
          code: 'BUDGET_EXHAUSTED',
          message: `本会话已达深度追查帖子上限（${b.max_inspected_posts} 帖）`,
          remaining: this.computeRemaining(sess),
        };
      }
    } else if (kind === 'media') {
      if (Number(u.media_extracts || 0) + n > Number(b.max_media_extracts || 5)) {
        return {
          allowed: false,
          code: 'BUDGET_EXHAUSTED',
          message: `本会话已达按需多模态提取上限（${b.max_media_extracts} 帖）`,
          remaining: this.computeRemaining(sess),
        };
      }
    }
    return { allowed: true, session: sess };
  }

  recordUsage(sessionId, kind, { platform = '', postsAdded = 0, count = 1 } = {}) {
    if (!sessionId) return null;
    const sess = this.corpus.getSession(sessionId);
    if (!sess) return null;
    const u = Object.assign({
      rounds: 0,
      searches_by_platform: {},
      total_posts_fetched: 0,
      inspected_posts: 0,
      media_extracts: 0,
    }, sess.usage || {});
    u.searches_by_platform = Object.assign({}, u.searches_by_platform || {});

    if (kind === 'search') {
      if (platform) u.searches_by_platform[platform] = Number(u.searches_by_platform[platform] || 0) + 1;
      u.total_posts_fetched = Number(u.total_posts_fetched || 0) + Number(postsAdded || 0);
    } else if (kind === 'inspect') {
      u.inspected_posts = Number(u.inspected_posts || 0) + Number(count || 1);
    } else if (kind === 'media') {
      u.media_extracts = Number(u.media_extracts || 0) + Number(count || 1);
    }
    return this.corpus.updateSession(sessionId, { usage: u });
  }

  recordCheckpoint(sessionId, { platform, action, queryOrTarget, depth = 'quick', errorCode, reason, args = {} }) {
    if (!sessionId) return null;
    const sess = this.corpus.getSession(sessionId);
    if (!sess) return null;
    const list = Array.isArray(sess.checkpoints) ? sess.checkpoints.slice() : [];
    // Deduplicate pending checkpoints for identical (platform, action, queryOrTarget)
    const exists = list.find(
      (c) => c.status === 'pending' && c.platform === platform && c.action === action && c.query_or_target === queryOrTarget
    );
    if (exists) {
      exists.error_code = errorCode || exists.error_code;
      exists.reason = reason || exists.reason;
      exists.updated_at = Math.floor(Date.now() / 1000);
      return this.corpus.updateSession(sessionId, { checkpoints: list });
    }
    return this.corpus.addCheckpoint(sessionId, {
      platform,
      action,
      query_or_target: queryOrTarget,
      depth,
      error_code: errorCode || 'ERR',
      reason: String(reason || '').slice(0, 260),
      args,
    });
  }

  markCheckpoint(sessionId, checkpointId, status, note = '') {
    const sess = this.corpus.getSession(sessionId);
    if (!sess) return null;
    const list = (sess.checkpoints || []).map((c) => {
      if (c.checkpoint_id !== checkpointId) return c;
      return Object.assign({}, c, {
        status,
        note,
        resolved_at: Math.floor(Date.now() / 1000),
      });
    });
    return this.corpus.updateSession(sessionId, { checkpoints: list });
  }

  getPendingCheckpoints(sessionId) {
    const sess = this.corpus.getSession(sessionId);
    if (!sess) return [];
    return (sess.checkpoints || []).filter((c) => c.status === 'pending');
  }
}

SessionManager.TIER_PRESETS = TIER_PRESETS;
SessionManager.getTierBudget = getTierBudget;

module.exports = {
  SessionManager,
  TIER_PRESETS,
  getTierBudget,
};
