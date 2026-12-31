'use strict';

// Unified Local SQLite Corpus Store for MediaCrawler MCP Hub V2.
// Primary engine: Node built-in `node:sqlite` (Node >= 22.5, zero third-party npm deps).
// Automatic fallback: stdlib Python `sqlite3` bridge (`lib/sqlite_bridge.py`) for Node 18-22.4.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  IS_WIN,
  getSessionHome,
  findInPath,
  resolveMediaCrawlerRunner,
} = require('./platform-env');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS research_sessions (
  session_id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'standard',
  status TEXT NOT NULL DEFAULT 'active',
  budget_json TEXT NOT NULL DEFAULT '{}',
  usage_json TEXT NOT NULL DEFAULT '{}',
  checkpoints_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS crawl_runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL,
  engine TEXT NOT NULL,
  action TEXT NOT NULL,
  query_or_target TEXT NOT NULL DEFAULT '',
  depth TEXT NOT NULL DEFAULT 'quick',
  status TEXT NOT NULL,
  error_code TEXT NOT NULL DEFAULT 'OK',
  fetched_count INTEGER NOT NULL DEFAULT 0,
  new_count INTEGER NOT NULL DEFAULT 0,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS posts (
  post_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  native_id TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  author_id TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  published_at INTEGER NOT NULL DEFAULT 0,
  like_count INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,
  collect_count INTEGER NOT NULL DEFAULT 0,
  share_count INTEGER NOT NULL DEFAULT 0,
  quality_score REAL NOT NULL DEFAULT 0,
  ad_risk_score REAL NOT NULL DEFAULT 0,
  ad_flags_json TEXT NOT NULL DEFAULT '[]',
  source_engine TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  raw_json TEXT NOT NULL DEFAULT '{}',
  fetched_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS comments (
  comment_id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL,
  parent_comment_id TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL DEFAULT '',
  ip_location TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  like_count INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER NOT NULL DEFAULT 0,
  sentiment_hint REAL NOT NULL DEFAULT 0,
  flags_json TEXT NOT NULL DEFAULT '[]',
  fetched_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS media_assets (
  asset_id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL,
  asset_type TEXT NOT NULL,
  remote_url TEXT NOT NULL DEFAULT '',
  local_path TEXT NOT NULL DEFAULT '',
  extracted_text TEXT NOT NULL DEFAULT '',
  extractor TEXT NOT NULL DEFAULT '',
  extracted_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS session_posts (
  session_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  round_tag TEXT NOT NULL DEFAULT 'round1',
  matched_query TEXT NOT NULL DEFAULT '',
  ai_triage_status TEXT NOT NULL DEFAULT 'new',
  ai_note TEXT NOT NULL DEFAULT '',
  linked_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, post_id)
);

CREATE TABLE IF NOT EXISTS run_posts (
  run_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  PRIMARY KEY (run_id, post_id)
);

CREATE TABLE IF NOT EXISTS evidence_claims (
  claim_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  entity_name TEXT NOT NULL DEFAULT '',
  claim_text TEXT NOT NULL,
  stance TEXT NOT NULL DEFAULT 'neutral',
  supporting_ids_json TEXT NOT NULL DEFAULT '[]',
  counter_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_posts_platform ON posts(platform);
CREATE INDEX IF NOT EXISTS idx_posts_hash ON posts(content_hash);
CREATE INDEX IF NOT EXISTS idx_posts_quality ON posts(quality_score DESC);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id);
CREATE INDEX IF NOT EXISTS idx_session_posts_sid ON session_posts(session_id);
CREATE INDEX IF NOT EXISTS idx_runs_lookup ON crawl_runs(platform, action, query_or_target, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_post ON media_assets(post_id);
`;

function tryLoadNodeSqlite() {
  try {
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') return mod.DatabaseSync;
  } catch (e) {}
  return null;
}

class NativeSqliteDriver {
  constructor(dbPath) {
    const DatabaseSync = tryLoadNodeSqlite();
    if (!DatabaseSync) throw new Error('node:sqlite not available');
    this.kind = 'node:sqlite';
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  }

  exec(sql) {
    this.db.exec(sql);
  }

  run(sql, params = []) {
    return this.db.prepare(sql).run(...params);
  }

  get(sql, params = []) {
    const row = this.db.prepare(sql).get(...params);
    return row ? Object.assign({}, row) : null;
  }

  all(sql, params = []) {
    return this.db.prepare(sql).all(...params).map((r) => Object.assign({}, r));
  }

  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) {}
      throw e;
    }
  }

  close() {
    try { this.db.close(); } catch (e) {}
  }
}

class PythonSqliteDriver {
  constructor(dbPath) {
    this.kind = 'python-sqlite3';
    this.dbPath = dbPath;
    this.bridgeScript = path.join(__dirname, 'sqlite_bridge.py');
    const runner = resolveMediaCrawlerRunner();
    if (runner.available && runner.kind !== 'uv') {
      this.pythonBin = runner.cmd;
    } else {
      this.pythonBin = findInPath(IS_WIN ? ['python.exe', 'python3.exe'] : ['python3', 'python']);
    }
    if (!this.pythonBin) {
      throw new Error('需要 Node >= 22.5（内置 node:sqlite）或 Python 3 以启用 SQLite 语料库');
    }
  }

  _batch(ops) {
    const raw = execFileSync(this.pythonBin, [this.bridgeScript], {
      input: JSON.stringify({ db_path: this.dbPath, ops }),
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30000,
    });
    const parsed = JSON.parse(raw);
    return parsed.results || [];
  }

  exec(sql) {
    this._batch([{ kind: 'exec', sql }]);
  }

  run(sql, params = []) {
    return this._batch([{ kind: 'run', sql, params }])[0];
  }

  get(sql, params = []) {
    return this._batch([{ kind: 'get', sql, params }])[0];
  }

  all(sql, params = []) {
    return this._batch([{ kind: 'all', sql, params }])[0] || [];
  }

  transaction(fn) {
    return fn();
  }

  close() {}
}

// 旧版规则打过的广告 / 褒贬标记还留在老数据里，读的时候一律不认
const FACT_FLAGS = new Set(['COPY_PASTE_MATRIX', 'SPARSE_TEXT_IMAGE_HEAVY']);
const factFlags = (json) => safeJsonParse(json, []).filter((f) => FACT_FLAGS.has(f));

function safeJsonParse(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch (e) {
    return fallback;
  }
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function extractTopTokens(texts, limit = 15) {
  const counts = new Map();
  const stop = new Set([
    '的', '了', '是', '在', '我', '有', '和', '就', '不', '人', '都', '一', '一个', '上', '也', '很', '到', '说', '要', '去',
    '你', '会', '着', '没有', '看', '好', '自己', '这', '那', '真的', '推荐', '分享', '大家', '感觉', '可以', '什么', '怎么',
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'your', 'about', 'what', 'http', 'https', 'com',
  ]);
  for (const raw of texts) {
    const s = String(raw || '');
    // Capture hashtags explicitly first
    for (const m of s.matchAll(/#([^#\s\[\]]{2,18})/g)) {
      const tag = m[1].trim();
      if (tag && !stop.has(tag.toLowerCase())) {
        counts.set(`#${tag}`, (counts.get(`#${tag}`) || 0) + 1);
      }
    }
    // Capture CJK phrases & Latin words
    for (const m of s.matchAll(/[\u4e00-\u9fa5]{2,8}|[a-zA-Z][a-zA-Z0-9_-]{2,18}/g)) {
      const tok = m[0].trim();
      if (!tok || stop.has(tok.toLowerCase())) continue;
      counts.set(tok, (counts.get(tok) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([token, count]) => ({ token, count }));
}

class CorpusDB {
  constructor(options = {}) {
    const defaultPath = process.env.MEDIA_HUB_CORPUS_DB
      || path.join(options.sessionHome || getSessionHome(), 'corpus.sqlite');
    this.dbPath = path.resolve(options.dbPath || defaultPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });

    if (options.forcePythonDriver) {
      this.driver = new PythonSqliteDriver(this.dbPath);
    } else if (tryLoadNodeSqlite()) {
      this.driver = new NativeSqliteDriver(this.dbPath);
    } else {
      this.driver = new PythonSqliteDriver(this.dbPath);
    }
    this.driverKind = this.driver.kind;
    this.driver.exec(SCHEMA_SQL);
  }

  close() {
    if (this.driver) this.driver.close();
  }

  // ==================== Sessions ====================

  createSession({ sessionId, topic, tier = 'standard', budget = {}, notes = '' }) {
    const id = sessionId || makeId('rs');
    const ts = nowSec();
    const usage = {
      rounds: 0,
      searches_by_platform: {},
      total_posts_fetched: 0,
      inspected_posts: 0,
      media_extracts: 0,
    };
    this.driver.run(
      `INSERT INTO research_sessions
        (session_id, topic, tier, status, budget_json, usage_json, checkpoints_json, notes, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, '[]', ?, ?, ?)`,
      [id, String(topic || '').trim(), String(tier), JSON.stringify(budget), JSON.stringify(usage), String(notes || ''), ts, ts]
    );
    return this.getSession(id);
  }

  getSession(sessionId) {
    const row = this.driver.get('SELECT * FROM research_sessions WHERE session_id = ?', [String(sessionId || '')]);
    if (!row) return null;
    return this._hydrateSession(row);
  }

  listSessions(limit = 20) {
    const rows = this.driver.all(
      `SELECT s.*,
        (SELECT COUNT(*) FROM session_posts sp WHERE sp.session_id = s.session_id) AS post_count,
        (SELECT COUNT(*) FROM crawl_runs r WHERE r.session_id = s.session_id) AS run_count
       FROM research_sessions s
       ORDER BY s.updated_at DESC
       LIMIT ?`,
      [Math.min(100, Math.max(1, Number(limit) || 20))]
    );
    return rows.map((r) => Object.assign(this._hydrateSession(r), {
      post_count: Number(r.post_count || 0),
      run_count: Number(r.run_count || 0),
    }));
  }

  _hydrateSession(row) {
    return {
      session_id: row.session_id,
      topic: row.topic,
      tier: row.tier,
      status: row.status,
      budget: safeJsonParse(row.budget_json, {}),
      usage: safeJsonParse(row.usage_json, {}),
      checkpoints: safeJsonParse(row.checkpoints_json, []),
      notes: row.notes || '',
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  updateSession(sessionId, patch = {}) {
    const cur = this.getSession(sessionId);
    if (!cur) throw new Error('未找到调研会话：' + sessionId);
    const nextStatus = patch.status != null ? String(patch.status) : cur.status;
    const nextBudget = patch.budget != null ? patch.budget : cur.budget;
    const nextUsage = patch.usage != null ? patch.usage : cur.usage;
    const nextCheckpoints = patch.checkpoints != null ? patch.checkpoints : cur.checkpoints;
    const nextNotes = patch.notes != null ? String(patch.notes) : cur.notes;
    const ts = nowSec();
    this.driver.run(
      `UPDATE research_sessions
       SET status = ?, budget_json = ?, usage_json = ?, checkpoints_json = ?, notes = ?, updated_at = ?
       WHERE session_id = ?`,
      [nextStatus, JSON.stringify(nextBudget), JSON.stringify(nextUsage), JSON.stringify(nextCheckpoints), nextNotes, ts, sessionId]
    );
    return this.getSession(sessionId);
  }

  addCheckpoint(sessionId, checkpoint) {
    const cur = this.getSession(sessionId);
    if (!cur) return null;
    const list = Array.isArray(cur.checkpoints) ? cur.checkpoints.slice() : [];
    const cp = Object.assign({
      checkpoint_id: makeId('cp'),
      status: 'pending',
      created_at: nowSec(),
    }, checkpoint);
    list.push(cp);
    return this.updateSession(sessionId, { checkpoints: list });
  }

  // ==================== Crawl Runs & TTL Cache ====================

  recordCrawlRun({ sessionId = '', platform, engine, action, queryOrTarget = '', depth = 'quick', status, errorCode = 'OK', fetchedCount = 0, newCount = 0, elapsedMs = 0, postIds = [] }) {
    const runId = makeId('run');
    const ts = nowSec();
    this.driver.run(
      `INSERT INTO crawl_runs
        (run_id, session_id, platform, engine, action, query_or_target, depth, status, error_code, fetched_count, new_count, elapsed_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [runId, String(sessionId || ''), String(platform), String(engine), String(action), String(queryOrTarget), String(depth), String(status), String(errorCode), Number(fetchedCount) || 0, Number(newCount) || 0, Number(elapsedMs) || 0, ts]
    );
    this.driver.transaction(() => {
      for (const pid of postIds) this.driver.run('INSERT OR IGNORE INTO run_posts (run_id, post_id) VALUES (?, ?)', [runId, pid]);
    });
    return runId;
  }

  findFreshRun({ platform, action, queryOrTarget, depth = 'quick', ttlSec = 43200 }) {
    if (ttlSec <= 0) return null;
    const cutoff = nowSec() - ttlSec;
    const rows = this.driver.all(
      `SELECT * FROM crawl_runs
       WHERE platform = ? AND action = ? AND query_or_target = ? AND status = 'ok' AND created_at >= ?
         AND EXISTS (SELECT 1 FROM run_posts rp WHERE rp.run_id = crawl_runs.run_id)
       ORDER BY created_at DESC LIMIT 5`,
      [String(platform), String(action), String(queryOrTarget), cutoff]
    );
    if (!rows.length) return null;
    if (depth === 'deep') {
      return rows.find((r) => r.depth === 'deep') || null;
    }
    return rows[0];
  }

  listRuns(sessionId, limit = 50) {
    if (sessionId) {
      return this.driver.all(
        'SELECT * FROM crawl_runs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?',
        [String(sessionId), limit]
      );
    }
    return this.driver.all('SELECT * FROM crawl_runs ORDER BY created_at DESC LIMIT ?', [limit]);
  }

  // ==================== Posts & Comments Upsert ====================

  upsertPosts(posts, { sessionId = '', roundTag = 'round1', matchedQuery = '' } = {}) {
    const list = Array.isArray(posts) ? posts : [];
    let inserted = 0;
    let updated = 0;
    const touchedIds = [];

    this.driver.transaction(() => {
      const ts = nowSec();
      for (const p of list) {
        if (!p || !p.post_id) continue;
        touchedIds.push(p.post_id);
        const existing = this.driver.get('SELECT * FROM posts WHERE post_id = ?', [p.post_id]);
        let mergedFlags = Array.isArray(p.ad_flags) ? [...p.ad_flags] : [];
        let quality = Number(p.quality_score || 0);

        if (!existing) {
          inserted++;
          this.driver.run(
            `INSERT INTO posts
              (post_id, platform, native_id, url, author_id, author_name, title, body, published_at,
               like_count, comment_count, collect_count, share_count,
               quality_score, ad_flags_json, source_engine, content_hash, raw_json, fetched_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              p.post_id, p.platform, p.native_id || '', p.url || '', p.author_id || '', p.author_name || '',
              p.title || '', p.body || '', p.published_at || 0,
              p.like_count || 0, p.comment_count || 0, p.collect_count || 0, p.share_count || 0,
              quality, JSON.stringify([...new Set(mergedFlags)]),
              p.source_engine || '', p.content_hash || '', p.raw_json || '{}', p.fetched_at || ts,
            ]
          );
        } else {
          updated++;
          mergedFlags = [...new Set(factFlags(existing.ad_flags_json).concat(mergedFlags))];
          quality = Math.max(Number(existing.quality_score || 0), quality);
          // Prefer longer non-empty text and higher engagement metrics on merge
          const title = (p.title && p.title.length >= (existing.title || '').length) ? p.title : existing.title;
          const body = (p.body && p.body.length >= (existing.body || '').length) ? p.body : existing.body;
          const url = (p.url && p.url.length >= (existing.url || '').length) ? p.url : existing.url;
          this.driver.run(
            `UPDATE posts SET
               url = ?, author_id = ?, author_name = ?, title = ?, body = ?,
               published_at = ?, like_count = ?, comment_count = ?, collect_count = ?, share_count = ?,
               quality_score = ?, ad_flags_json = ?,
               source_engine = ?, content_hash = ?, fetched_at = ?
             WHERE post_id = ?`,
            [
              url,
              p.author_id || existing.author_id,
              p.author_name || existing.author_name,
              title,
              body,
              p.published_at || existing.published_at,
              Math.max(existing.like_count || 0, p.like_count || 0),
              Math.max(existing.comment_count || 0, p.comment_count || 0),
              Math.max(existing.collect_count || 0, p.collect_count || 0),
              Math.max(existing.share_count || 0, p.share_count || 0),
              quality,
              JSON.stringify(mergedFlags),
              existing.source_engine === 'mediacrawler' ? existing.source_engine : (p.source_engine || existing.source_engine),
              p.content_hash || existing.content_hash,
              p.fetched_at || ts,
              p.post_id,
            ]
          );
        }

        // Register remote media URLs for lazy extraction later
        if (Array.isArray(p.media_urls)) {
          for (let i = 0; i < Math.min(9, p.media_urls.length); i++) {
            const mUrl = p.media_urls[i];
            const assetId = `${p.post_id}:m:${i}`;
            const assetType = /\.(mp4|m3u8|flv)(\?|$)/i.test(mUrl) ? 'video' : 'image';
            this.driver.run(
              `INSERT OR IGNORE INTO media_assets
                (asset_id, post_id, asset_type, remote_url, local_path, extracted_text, extractor, extracted_at)
               VALUES (?, ?, ?, ?, '', '', '', 0)`,
              [assetId, p.post_id, assetType, mUrl]
            );
          }
        }

        if (sessionId) {
          this.driver.run(
            `INSERT INTO session_posts (session_id, post_id, round_tag, matched_query, ai_triage_status, ai_note, linked_at)
             VALUES (?, ?, ?, ?, 'new', '', ?)
             ON CONFLICT(session_id, post_id) DO UPDATE SET
               matched_query = CASE WHEN session_posts.matched_query = '' THEN excluded.matched_query ELSE session_posts.matched_query END`,
            [sessionId, p.post_id, String(roundTag || 'round1'), String(matchedQuery || ''), ts]
          );
        }
      }

      // 不同作者发了相同文案 (COPY_PASTE_MATRIX)
      const hashes = [...new Set(list.map((p) => p && p.content_hash).filter(Boolean))];
      for (const h of hashes) {
        const dupRows = this.driver.all(
          'SELECT post_id, author_id, author_name, ad_flags_json FROM posts WHERE content_hash = ?',
          [h]
        );
        const distinctAuthors = new Set(dupRows.map((r) => (r.author_id || r.author_name || r.post_id)).filter(Boolean));
        if (dupRows.length >= 2 && distinctAuthors.size >= 2) {
          for (const dr of dupRows) {
            const fl = factFlags(dr.ad_flags_json);
            if (!fl.includes('COPY_PASTE_MATRIX')) {
              this.driver.run('UPDATE posts SET ad_flags_json = ? WHERE post_id = ?', [JSON.stringify(fl.concat('COPY_PASTE_MATRIX')), dr.post_id]);
            }
          }
        }
      }
    });

    return {
      fetched: list.length,
      inserted,
      updated,
      deduped: Math.max(0, list.length - inserted),
      postIds: [...new Set(touchedIds)],
    };
  }

  upsertComments(comments) {
    const list = Array.isArray(comments) ? comments : [];
    let inserted = 0;
    const touchedPosts = new Set();

    this.driver.transaction(() => {
      const ts = nowSec();
      for (const c of list) {
        if (!c || !c.comment_id || !c.post_id) continue;
        touchedPosts.add(c.post_id);
        const existing = this.driver.get('SELECT comment_id FROM comments WHERE comment_id = ?', [c.comment_id]);
        if (!existing) inserted++;
        this.driver.run(
          `INSERT INTO comments
            (comment_id, post_id, parent_comment_id, author_name, ip_location, body, like_count, published_at, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(comment_id) DO UPDATE SET
             like_count = MAX(comments.like_count, excluded.like_count),
             body = CASE WHEN LENGTH(excluded.body) > LENGTH(comments.body) THEN excluded.body ELSE comments.body END,
             fetched_at = excluded.fetched_at`,
          [
            c.comment_id, c.post_id, c.parent_comment_id || '', c.author_name || '',
            c.ip_location || '', c.body || '', c.like_count || 0, c.published_at || 0,
            c.fetched_at || ts,
          ]
        );
      }

    });

    return {
      fetched: list.length,
      inserted,
      postsUpdated: [...touchedPosts],
    };
  }

  // ==================== Media Assets ====================

  upsertMediaAsset({ assetId, postId, assetType, remoteUrl = '', localPath = '', extractedText = '', extractor = '' }) {
    const id = assetId || `${postId}:${assetType}:${crypto.createHash('sha1').update(remoteUrl || localPath || extractor).digest('hex').slice(0, 8)}`;
    const ts = extractedText || localPath ? nowSec() : 0;
    this.driver.run(
      `INSERT INTO media_assets (asset_id, post_id, asset_type, remote_url, local_path, extracted_text, extractor, extracted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(asset_id) DO UPDATE SET
         local_path = CASE WHEN excluded.local_path != '' THEN excluded.local_path ELSE media_assets.local_path END,
         extracted_text = CASE WHEN excluded.extracted_text != '' THEN excluded.extracted_text ELSE media_assets.extracted_text END,
         extractor = CASE WHEN excluded.extractor != '' THEN excluded.extractor ELSE media_assets.extractor END,
         extracted_at = CASE WHEN excluded.extracted_at > 0 THEN excluded.extracted_at ELSE media_assets.extracted_at END`,
      [id, String(postId), String(assetType), String(remoteUrl), String(localPath), String(extractedText), String(extractor), ts]
    );
    return id;
  }

  getMediaAssets(postId) {
    return this.driver.all('SELECT * FROM media_assets WHERE post_id = ? ORDER BY asset_id ASC', [String(postId)]);
  }

  // ==================== AI Slice Queries & Overview ====================

  /** 缓存命中：取回那次搜索的帖子（按平台原来的顺序），并挂到当前会话 */
  reuseRun(runId, { sessionId = '', matchedQuery = '' } = {}) {
    const ids = this.driver.all('SELECT post_id FROM run_posts WHERE run_id = ? ORDER BY rowid', [runId]).map((r) => r.post_id);
    if (sessionId) {
      this.driver.transaction(() => {
        for (const id of ids) {
          this.driver.run(
            `INSERT OR IGNORE INTO session_posts (session_id, post_id, round_tag, matched_query, ai_triage_status, ai_note, linked_at)
             VALUES (?, ?, 'cached', ?, 'new', '', ?)`,
            [sessionId, id, String(matchedQuery), nowSec()]
          );
        }
      });
    }
    return ids;
  }

  getSessionOverview(sessionId) {
    const session = sessionId ? this.getSession(sessionId) : null;
    const whereClause = sessionId ? 'JOIN session_posts sp ON sp.post_id = p.post_id WHERE sp.session_id = ?' : '';
    const params = sessionId ? [sessionId] : [];

    const byPlatform = this.driver.all(
      `SELECT p.platform,
              COUNT(*) AS post_count,
              SUM(p.like_count) AS total_likes,
              SUM((SELECT COUNT(*) FROM comments c WHERE c.post_id = p.post_id)) AS comment_count
       FROM posts p ${whereClause}
       GROUP BY p.platform
       ORDER BY post_count DESC`,
      params
    );

    const sampleTexts = this.driver.all(
      `SELECT p.title, p.body
       FROM posts p ${whereClause}
       ORDER BY p.quality_score DESC LIMIT 200`,
      params
    );

    const topPosts = this.queryCorpus({
      session_id: sessionId || '',
      sort: 'quality',
      limit: 10,
      offset: 0,
      body_max_chars: 140,
    }).items;

    const sparseImageCandidates = this.queryCorpus({
      session_id: sessionId || '',
      only_flag: 'SPARSE_TEXT_IMAGE_HEAVY',
      sort: 'likes',
      limit: 5,
      body_max_chars: 100,
    }).items;

    const runs = this.listRuns(sessionId || '', 20);

    return {
      session,
      total_posts: byPlatform.reduce((s, r) => s + Number(r.post_count || 0), 0),
      total_comments: byPlatform.reduce((s, r) => s + Number(r.comment_count || 0), 0),
      by_platform: byPlatform,
      top_tokens: extractTopTokens(sampleTexts.map((r) => `${r.title} ${r.body.slice(0, 200)}`), 15),
      top_posts_preview: topPosts,
      sparse_image_candidates: sparseImageCandidates,
      recent_runs: runs.map((r) => ({
        run_id: r.run_id,
        platform: r.platform,
        engine: r.engine,
        action: r.action,
        query: r.query_or_target,
        status: r.status,
        error_code: r.error_code,
        fetched: r.fetched_count,
        new: r.new_count,
        elapsed_ms: r.elapsed_ms,
      })),
    };
  }

  queryCorpus(opts = {}) {
    const o = opts || {};
    const where = [];
    const params = [];
    let joinSql = '';

    if (o.session_id) {
      joinSql = 'JOIN session_posts sp ON sp.post_id = p.post_id';
      where.push('sp.session_id = ?');
      params.push(String(o.session_id));
      if (o.round_tag) {
        where.push('sp.round_tag = ?');
        params.push(String(o.round_tag));
      }
    }
    if (o.platform) {
      const plats = Array.isArray(o.platform) ? o.platform : String(o.platform).split(',').map((s) => s.trim()).filter(Boolean);
      if (plats.length === 1) {
        where.push('p.platform = ?');
        params.push(plats[0]);
      } else if (plats.length > 1) {
        where.push(`p.platform IN (${plats.map(() => '?').join(',')})`);
        params.push(...plats);
      }
    }
    if (Array.isArray(o.post_ids)) {
      where.push(`p.post_id IN (${o.post_ids.map(() => '?').join(',') || "''"})`);
      params.push(...o.post_ids);
    }
    // 空格隔开的词要全部命中；标题、正文、作者、评论、当初的搜索词都算
    for (const w of String(o.keyword || '').split(/\s+/).filter(Boolean)) {
      const kw = `%${w}%`;
      where.push(`(p.title LIKE ? OR p.body LIKE ? OR p.author_name LIKE ?
        OR EXISTS (SELECT 1 FROM comments c WHERE c.post_id = p.post_id AND c.body LIKE ?)
        OR EXISTS (SELECT 1 FROM run_posts rp JOIN crawl_runs cr ON cr.run_id = rp.run_id WHERE rp.post_id = p.post_id AND cr.action = 'search' AND cr.query_or_target LIKE ?))`);
      params.push(kw, kw, kw, kw, kw);
    }
    if (o.min_likes != null && Number(o.min_likes) > 0) {
      where.push('p.like_count >= ?');
      params.push(Number(o.min_likes));
    }
    if (o.only_flag) {
      where.push('p.ad_flags_json LIKE ?');
      params.push(`%${String(o.only_flag)}%`);
    }
    if (o.has_comments) {
      where.push('EXISTS (SELECT 1 FROM comments c WHERE c.post_id = p.post_id)');
    }

    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const sortMap = {
      quality: 'p.quality_score DESC, p.like_count DESC',
      likes: 'p.like_count DESC, p.comment_count DESC',
      comments: 'p.comment_count DESC, p.like_count DESC',
      time: 'p.published_at DESC, p.fetched_at DESC',
    };
    const orderSql = sortMap[String(o.sort || 'quality')] || sortMap.quality;
    const limit = Math.min(100, Math.max(1, Number(o.limit || 20)));
    const offset = Math.max(0, Number(o.offset || 0));
    const bodyMax = Math.min(8000, Math.max(60, Number(o.body_max_chars || 320)));

    const totalRow = this.driver.get(`SELECT COUNT(*) AS total FROM posts p ${joinSql} ${whereSql}`, params);
    const total = Number(totalRow && totalRow.total || 0);

    const rows = this.driver.all(
      `SELECT p.*,
              (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.post_id) AS stored_comments,
              (SELECT COUNT(*) FROM posts d WHERE d.content_hash = p.content_hash AND d.content_hash != '' AND d.post_id != p.post_id) AS dup_count,
              (SELECT COUNT(*) FROM media_assets m WHERE m.post_id = p.post_id AND (m.local_path != '' OR m.extracted_text != '')) AS extracted_media
       FROM posts p
       ${joinSql}
       ${whereSql}
       ORDER BY ${orderSql}
       LIMIT ? OFFSET ?`,
      params.concat([limit, offset])
    );

    const includeComments = Math.min(100, Math.max(0, Number(o.include_top_comments || 0)));
    const items = rows.map((r) => {
      const bodyStr = String(r.body || '');
      const item = {
        post_id: r.post_id,
        platform: r.platform,
        title: r.title,
        body: bodyStr.length > bodyMax ? bodyStr.slice(0, bodyMax) + '…' : bodyStr,
        body_truncated: bodyStr.length > bodyMax,
        body_chars: bodyStr.length,
        url: r.url,
        author: r.author_name,
        published_at: r.published_at,
        metrics: {
          likes: r.like_count,
          comments: r.comment_count,
          collects: r.collect_count,
          shares: r.share_count,
        },
        quality_score: r.quality_score,
        ad_flags: factFlags(r.ad_flags_json),
        dup_count: Number(r.dup_count || 0),
        source_engine: r.source_engine,
        stored_comments: Number(r.stored_comments || 0),
        extracted_media: Number(r.extracted_media || 0),
      };
      if (includeComments > 0 && item.stored_comments > 0) {
        item.top_comments = this.getCommentsForPost(r.post_id, { limit: includeComments });
      }
      return item;
    });

    return { total, limit, offset, items };
  }

  getPost(postId) {
    const r = this.driver.get('SELECT * FROM posts WHERE post_id = ?', [String(postId || '')]);
    return r || null;
  }

  getCommentsForPost(postId, { limit = 20 } = {}) {
    const rows = this.driver.all(
      `SELECT comment_id, post_id, parent_comment_id, author_name, ip_location, body, like_count, published_at
       FROM comments
       WHERE post_id = ?
       ORDER BY like_count DESC
       LIMIT ?`,
      [String(postId), Math.min(100, Math.max(1, Number(limit) || 20))]
    );
    return rows.map((c) => ({
      comment_id: c.comment_id,
      parent_comment_id: c.parent_comment_id || '',
      author: c.author_name,
      ip_location: c.ip_location,
      body: c.body,
      likes: c.like_count,
    }));
  }

  citeEvidence({ postIds = [], commentIds = [], sessionId = '', saveClaim = null } = {}) {
    const verifiedPosts = [];
    const missingPosts = [];
    for (const pid of (postIds || [])) {
      const p = this.getPost(pid);
      if (!p) {
        missingPosts.push(pid);
      } else {
        verifiedPosts.push({
          post_id: p.post_id,
          platform: p.platform,
          title: p.title,
          excerpt: String(p.body || '').slice(0, 240),
          author: p.author_name,
          url: p.url,
          likes: p.like_count,
          comments: p.comment_count,
        });
      }
    }

    const verifiedComments = [];
    const missingComments = [];
    for (const cid of (commentIds || [])) {
      const c = this.driver.get(
        `SELECT c.*, p.url AS post_url, p.title AS post_title, p.platform AS platform
         FROM comments c LEFT JOIN posts p ON p.post_id = c.post_id
         WHERE c.comment_id = ?`,
        [String(cid)]
      );
      if (!c) {
        missingComments.push(cid);
      } else {
        verifiedComments.push({
          comment_id: c.comment_id,
          post_id: c.post_id,
          platform: c.platform || '',
          post_title: c.post_title || '',
          post_url: c.post_url || '',
          author: c.author_name,
          body: c.body,
          likes: c.like_count,
        });
      }
    }

    let claimId = null;
    if (saveClaim && sessionId && saveClaim.claim_text) {
      claimId = makeId('clm');
      this.driver.run(
        `INSERT INTO evidence_claims (claim_id, session_id, entity_name, claim_text, stance, supporting_ids_json, counter_ids_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          claimId,
          String(sessionId),
          String(saveClaim.entity_name || ''),
          String(saveClaim.claim_text),
          String(saveClaim.stance || 'neutral'),
          JSON.stringify(verifiedPosts.map((p) => p.post_id).concat(verifiedComments.map((c) => c.comment_id))),
          JSON.stringify(Array.isArray(saveClaim.counter_ids) ? saveClaim.counter_ids : []),
          nowSec(),
        ]
      );
    }

    return {
      ok: missingPosts.length === 0 && missingComments.length === 0,
      verified_posts: verifiedPosts,
      verified_comments: verifiedComments,
      missing_post_ids: missingPosts,
      missing_comment_ids: missingComments,
      claim_id: claimId,
    };
  }

  getGlobalStats() {
    const counts = this.driver.get(
      `SELECT
        (SELECT COUNT(*) FROM research_sessions) AS sessions,
        (SELECT COUNT(*) FROM posts) AS posts,
        (SELECT COUNT(*) FROM comments) AS comments,
        (SELECT COUNT(*) FROM media_assets WHERE local_path != '' OR extracted_text != '') AS media_extracted,
        (SELECT COUNT(*) FROM crawl_runs) AS runs`
    ) || {};
    const byPlatform = this.driver.all(
      'SELECT platform, COUNT(*) AS count FROM posts GROUP BY platform ORDER BY count DESC'
    );
    return {
      dbPath: this.dbPath,
      driver: this.driverKind,
      sessions: Number(counts.sessions || 0),
      posts: Number(counts.posts || 0),
      comments: Number(counts.comments || 0),
      media_extracted: Number(counts.media_extracted || 0),
      runs: Number(counts.runs || 0),
      by_platform: byPlatform,
    };
  }
}

module.exports = {
  CorpusDB,
  SCHEMA_SQL,
  tryLoadNodeSqlite,
};
