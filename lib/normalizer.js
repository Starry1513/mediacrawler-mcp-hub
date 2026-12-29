'use strict';

// Cross-platform normalizer + deterministic deduplication & anti-ad signal detector.
// Transforms raw rows from MediaCrawler (7 platforms) and Agent-Reach (14 channels)
// into a unified corpus schema without silently dropping any data.

const crypto = require('crypto');

const MC_TO_CANONICAL = {
  xhs: 'xiaohongshu',
  xiaohongshu: 'xiaohongshu',
  dy: 'douyin',
  douyin: 'douyin',
  ks: 'kuaishou',
  kuaishou: 'kuaishou',
  bili: 'bilibili',
  bilibili: 'bilibili',
  wb: 'weibo',
  weibo: 'weibo',
  tieba: 'tieba',
  zhihu: 'zhihu',
  x: 'twitter',
  twitter: 'twitter',
  yt: 'youtube',
  youtube: 'youtube',
  reddit: 'reddit',
  github: 'github',
  v2ex: 'v2ex',
  boss: 'boss',
  linkedin: 'linkedin',
  xueqiu: 'xueqiu',
  instagram: 'instagram',
  ig: 'instagram',
  facebook: 'facebook',
  fb: 'facebook',
  xiaoyuzhou: 'xiaoyuzhou',
  web: 'web',
};

const IMAGE_HEAVY_PLATFORMS = new Set(['xiaohongshu', 'instagram', 'weibo', 'douyin']);

const PROMO_PATTERNS = [
  /橱窗|小黄车|左下角|商品卡|挂链|戳链接|链接在评论区|置顶链接/i,
  /领券|团购|团价|开团|优惠券|满减|限时福利|专属福利|报我名字|暗号/i,
  /私信发|私信领|评论区扣|扣\s*1\s*发|vx|微信|加我|联系商家/i,
  /好物推荐|必囤清单|无限回购.*闭眼入|冲就完了|品牌方|商业合作|推广|广告|恰饭/i,
];

const PUSHBACK_PATTERNS = [
  /广子|软广|硬广|恰饭|商单|推流|广告味|这是广|接广/i,
  /避雷|踩坑|拔草|翻车|智商税|难吃|不好吃|不好用|别买|劝退|骗人|太坑|退货|垃圾|差评/i,
  /水军|刷的|买赞|托吧|全是托|假评价|机器评/i,
];

const POSITIVE_PATTERNS = [
  /回购|真香|好吃|好用|推荐|良心|宝藏|实测不错|确实好|自来水|亲测/i,
];

function canonicalizePlatform(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return MC_TO_CANONICAL[s] || s || 'web';
}

function parseCount(val) {
  if (val == null || val === '') return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? Math.max(0, Math.round(val)) : 0;
  const s = String(val).trim().replace(/,/g, '').replace(/\+$/, '');
  if (!s || s === '-' || s === 'None' || s === 'null') return 0;
  const m = s.match(/^(-?\d+(?:\.\d+)?)\s*(亿|万|w|k|m)?$/i);
  if (!m) {
    const fallback = Number(s.replace(/[^\d.-]/g, ''));
    return Number.isFinite(fallback) ? Math.max(0, Math.round(fallback)) : 0;
  }
  let n = parseFloat(m[1]);
  const unit = (m[2] || '').toLowerCase();
  if (unit === '亿') n *= 1e8;
  else if (unit === '万' || unit === 'w') n *= 1e4;
  else if (unit === 'k') n *= 1e3;
  else if (unit === 'm') n *= 1e6;
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

function parseTimestampSec(val) {
  if (val == null || val === '') return 0;
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (val <= 0) return 0;
    return val > 1e11 ? Math.floor(val / 1000) : Math.floor(val);
  }
  const s = String(val).trim();
  if (!s) return 0;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed / 1000);
  return 0;
}

function sha1Short(text, len = 16) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, len);
}

function normalizeForHash(title, body) {
  const merged = `${title || ''} ${body || ''}`
    .toLowerCase()
    .replace(/#[^#\s]{1,30}#?/g, ' ')
    .replace(/\[[^\]]{1,12}\]/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
  return merged.slice(0, 220);
}

function computeContentHash(title, body) {
  const norm = normalizeForHash(title, body);
  if (!norm) return '';
  return sha1Short(norm, 20);
}

function extractNativeIdFromUrl(platform, url) {
  const u = String(url || '').trim();
  if (!u) return '';
  if (platform === 'xiaohongshu') {
    const m = u.match(/\/(?:explore|discovery\/item|search_result)\/([a-zA-Z0-9_-]+)/);
    if (m) return m[1];
  } else if (platform === 'bilibili') {
    const m = u.match(/(BV[0-9A-Za-z]{10}|av\d+)/i);
    if (m) return m[1];
  } else if (platform === 'douyin') {
    const m = u.match(/\/(?:video|note)\/(\d+)/);
    if (m) return m[1];
  } else if (platform === 'zhihu') {
    const m = u.match(/\/(?:answer|p|question)\/(\d+)/);
    if (m) return m[1];
  } else if (platform === 'weibo') {
    const m = u.match(/\/(?:detail|status)\/([a-zA-Z0-9]+)/);
    if (m) return m[1];
  } else if (platform === 'twitter') {
    const m = u.match(/\/status\/(\d+)/);
    if (m) return m[1];
  } else if (platform === 'youtube') {
    const m = u.match(/[?&]v=([a-zA-Z0-9_-]{6,})|youtu\.be\/([a-zA-Z0-9_-]{6,})/);
    if (m) return m[1] || m[2];
  } else if (platform === 'reddit') {
    const m = u.match(/\/comments\/([a-zA-Z0-9]+)/);
    if (m) return m[1];
  } else if (platform === 'v2ex') {
    const m = u.match(/\/t\/(\d+)/);
    if (m) return m[1];
  }
  return '';
}

function buildFallbackUrl(platform, nativeId) {
  if (!nativeId) return '';
  switch (platform) {
    case 'xiaohongshu': return `https://www.xiaohongshu.com/explore/${nativeId}`;
    case 'bilibili': return /^BV/i.test(nativeId) ? `https://www.bilibili.com/video/${nativeId}` : `https://www.bilibili.com/video/av${nativeId}`;
    case 'douyin': return `https://www.douyin.com/video/${nativeId}`;
    case 'zhihu': return `https://www.zhihu.com/answer/${nativeId}`;
    case 'weibo': return `https://m.weibo.cn/detail/${nativeId}`;
    case 'kuaishou': return `https://www.kuaishou.com/short-video/${nativeId}`;
    case 'tieba': return `https://tieba.baidu.com/p/${nativeId}`;
    default: return '';
  }
}

function extractMediaUrls(raw) {
  const urls = [];
  if (!raw || typeof raw !== 'object') return urls;
  const pushStr = (v) => {
    if (!v) return;
    if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string' && /^https?:\/\//i.test(item.trim())) urls.push(item.trim());
        else if (item && typeof item === 'object') {
          const u = item.url || item.url_default || item.url_pre || item.src;
          if (typeof u === 'string' && /^https?:\/\//i.test(u.trim())) urls.push(u.trim());
        }
      }
    } else if (typeof v === 'string') {
      for (const part of v.split(',')) {
        const s = part.trim();
        if (/^https?:\/\//i.test(s)) urls.push(s);
      }
    }
  };
  pushStr(raw.image_list);
  pushStr(raw.images);
  pushStr(raw.pictures);
  pushStr(raw.video_cover_url);
  pushStr(raw.cover_url);
  if (typeof raw.video_url === 'string' && /^https?:\/\//i.test(raw.video_url.trim())) {
    urls.push(raw.video_url.trim());
  }
  return [...new Set(urls)];
}

function scorePostSignals(post, mediaUrls = []) {
  const title = String(post.title || '');
  const body = String(post.body || '');
  const text = `${title}\n${body}`.trim();
  const textLen = text.replace(/#[^#\s]{1,30}#?/g, '').replace(/\s+/g, '').length;
  const likes = post.like_count || 0;
  const comments = post.comment_count || 0;
  const collects = post.collect_count || 0;
  const shares = post.share_count || 0;

  const flags = [];
  let adRisk = 0;

  // 1. Promo / affiliate / marketing patterns
  let promoHits = 0;
  for (const re of PROMO_PATTERNS) {
    if (re.test(text)) promoHits++;
  }
  if (promoHits > 0) {
    flags.push('PROMO_KEYWORDS');
    adRisk += Math.min(0.55, 0.25 + (promoHits - 1) * 0.15);
  }

  // 2. High likes with anomalously few comments (typical boosted/bought-like post)
  if (likes >= 500 && (comments <= 5 || (comments / Math.max(1, likes)) < 0.004)) {
    flags.push('HIGH_LIKE_LOW_COMMENT');
    adRisk += 0.3;
  }

  // 3. Excessive hashtags with sparse prose
  const hashtagMatches = text.match(/#[^#\s]{1,25}/g) || [];
  if (hashtagMatches.length >= 8 && textLen < 80) {
    flags.push('EXCESSIVE_HASHTAGS');
    adRisk += 0.2;
  }

  // 4. Image-heavy sparse text (needs lazy multimodal inspection, NOT necessarily ad)
  if (IMAGE_HEAVY_PLATFORMS.has(post.platform) && textLen < 45 && (likes >= 30 || mediaUrls.length > 0)) {
    flags.push('SPARSE_TEXT_IMAGE_HEAVY');
  }

  // 5. Self-claimed "无广" with promo patterns is an extra suspicious signal
  if (/无广|非广|自费/.test(text) && promoHits > 0) {
    flags.push('CLAIMED_NO_AD_WITH_PROMO');
    adRisk += 0.2;
  }

  adRisk = Math.min(1, Math.round(adRisk * 100) / 100);

  // Quality score (0..100): combines log-scaled engagement + substantive text density - mild ad penalty
  const engage = Math.log10(1 + likes + comments * 3 + collects * 1.5 + shares * 2) * 14;
  const lengthBonus = Math.min(20, Math.log10(1 + textLen) * 7.5);
  const quality = Math.max(0, Math.min(100, Math.round((engage + lengthBonus - adRisk * 25) * 10) / 10));

  return {
    ad_risk_score: adRisk,
    ad_flags: flags,
    quality_score: quality,
  };
}

function analyzeComment(body) {
  const s = String(body || '').trim();
  const flags = [];
  let sentiment = 0;

  let negHits = 0;
  for (const re of PUSHBACK_PATTERNS) {
    if (re.test(s)) negHits++;
  }
  if (negHits > 0) {
    flags.push('NEGATIVE_PUSHBACK');
    sentiment -= Math.min(1, 0.5 + (negHits - 1) * 0.25);
  }

  let posHits = 0;
  for (const re of POSITIVE_PATTERNS) {
    if (re.test(s)) posHits++;
  }
  if (posHits > 0) {
    flags.push('POSITIVE_ENDORSE');
    sentiment += Math.min(1, 0.4 + (posHits - 1) * 0.2);
  }

  if (PROMO_PATTERNS.some((re) => re.test(s))) {
    flags.push('COMMENT_PROMO');
  }

  return {
    sentiment_hint: Math.round(Math.max(-1, Math.min(1, sentiment)) * 100) / 100,
    flags,
  };
}

function normalizeMediaCrawlerPost(platform, row) {
  const plat = canonicalizePlatform(platform);
  const r = row && typeof row === 'object' ? row : {};

  let nativeId = '';
  let url = '';
  let title = '';
  let body = '';
  let authorId = '';
  let authorName = '';
  let publishedAt = 0;
  let likeCount = 0;
  let commentCount = 0;
  let collectCount = 0;
  let shareCount = 0;

  if (plat === 'xiaohongshu') {
    nativeId = String(r.note_id || r.id || '').trim();
    url = String(r.note_url || r.url || '').trim();
    title = String(r.title || '').trim();
    body = String(r.desc || r.content || '').trim();
    authorId = String(r.creator_hash || r.user_id || '').trim();
    authorName = String(r.nickname || r.author || '').trim();
    publishedAt = parseTimestampSec(r.time || r.create_time || r.last_update_time);
    likeCount = parseCount(r.liked_count);
    commentCount = parseCount(r.comment_count);
    collectCount = parseCount(r.collected_count);
    shareCount = parseCount(r.share_count);
  } else if (plat === 'bilibili') {
    nativeId = String(r.bvid || r.video_id || r.aid || '').trim();
    url = String(r.video_url || r.url || '').trim();
    title = String(r.title || '').trim();
    body = String(r.desc && r.desc !== '-' ? r.desc : '').trim();
    authorId = String(r.creator_hash || r.user_id || '').trim();
    authorName = String(r.nickname || r.author || '').trim();
    publishedAt = parseTimestampSec(r.create_time);
    likeCount = parseCount(r.liked_count);
    commentCount = parseCount(r.video_comment || r.comment_count || r.video_danmaku);
    collectCount = parseCount(r.video_favorite_count);
    shareCount = parseCount(r.video_share_count);
  } else if (plat === 'douyin') {
    nativeId = String(r.aweme_id || r.id || '').trim();
    url = String(r.aweme_url || r.url || '').trim();
    title = String(r.title || '').trim();
    body = String(r.desc || r.title || '').trim();
    authorId = String(r.creator_hash || r.user_id || '').trim();
    authorName = String(r.nickname || r.author || '').trim();
    publishedAt = parseTimestampSec(r.create_time);
    likeCount = parseCount(r.liked_count);
    commentCount = parseCount(r.comment_count);
    collectCount = parseCount(r.collected_count);
    shareCount = parseCount(r.share_count);
  } else if (plat === 'zhihu') {
    nativeId = String(r.content_id || r.id || '').trim();
    url = String(r.content_url || r.url || '').trim();
    title = String(r.title || '').trim();
    body = String(r.content_text || r.desc || r.content || '').trim();
    authorId = String(r.creator_hash || r.user_id || '').trim();
    authorName = String(r.user_nickname || r.nickname || r.author || '').trim();
    publishedAt = parseTimestampSec(r.created_time || r.updated_time || r.create_time);
    likeCount = parseCount(r.voteup_count || r.liked_count);
    commentCount = parseCount(r.comment_count);
    collectCount = parseCount(r.collected_count);
    shareCount = parseCount(r.share_count);
  } else if (plat === 'weibo') {
    nativeId = String(r.note_id || r.mid || r.id || '').trim();
    url = String(r.note_url || r.url || '').trim();
    const content = String(r.content || r.desc || '').trim();
    title = String(r.title || content.slice(0, 80)).trim();
    body = content;
    authorId = String(r.creator_hash || r.user_id || '').trim();
    authorName = String(r.nickname || r.author || '').trim();
    publishedAt = parseTimestampSec(r.create_time || r.create_date_time);
    likeCount = parseCount(r.liked_count || r.attitudes_count);
    commentCount = parseCount(r.comments_count || r.comment_count);
    shareCount = parseCount(r.shared_count || r.reposts_count);
  } else if (plat === 'kuaishou') {
    nativeId = String(r.video_id || r.id || '').trim();
    url = String(r.video_url || r.url || '').trim();
    title = String(r.title || r.caption || '').trim();
    body = String(r.desc || r.caption || r.title || '').trim();
    authorId = String(r.creator_hash || r.user_id || '').trim();
    authorName = String(r.nickname || r.author || '').trim();
    publishedAt = parseTimestampSec(r.create_time || r.timestamp);
    likeCount = parseCount(r.liked_count);
    commentCount = parseCount(r.comment_count);
    shareCount = parseCount(r.share_count);
  } else {
    // tieba or generic MediaCrawler
    nativeId = String(r.note_id || r.thread_id || r.id || '').trim();
    url = String(r.note_url || r.thread_url || r.url || '').trim();
    title = String(r.title || '').trim();
    body = String(r.desc || r.content || '').trim();
    authorId = String(r.creator_hash || r.user_id || '').trim();
    authorName = String(r.user_nickname || r.nickname || r.author || '').trim();
    publishedAt = parseTimestampSec(r.publish_time || r.create_time || r.time);
    likeCount = parseCount(r.liked_count || r.agree_num);
    commentCount = parseCount(r.total_replay_num || r.comment_count);
  }

  if (!nativeId && url) nativeId = extractNativeIdFromUrl(plat, url);
  if (!nativeId) nativeId = 'h_' + sha1Short(url || `${title}|${body}|${authorName}`, 16);
  if (!url) url = buildFallbackUrl(plat, nativeId);

  const post = {
    post_id: `${plat}:${nativeId}`,
    platform: plat,
    native_id: nativeId,
    url,
    author_id: authorId,
    author_name: authorName,
    title: title || body.slice(0, 80),
    body,
    published_at: publishedAt,
    like_count: likeCount,
    comment_count: commentCount,
    collect_count: collectCount,
    share_count: shareCount,
    source_engine: 'mediacrawler',
    content_hash: computeContentHash(title, body),
    raw_json: JSON.stringify(r),
    fetched_at: Math.floor(Date.now() / 1000),
  };

  const mediaUrls = extractMediaUrls(r);
  const scored = scorePostSignals(post, mediaUrls);
  post.quality_score = scored.quality_score;
  post.ad_risk_score = scored.ad_risk_score;
  post.ad_flags = scored.ad_flags;
  post.media_urls = mediaUrls;
  return post;
}

function normalizeMediaCrawlerComment(platform, row) {
  const plat = canonicalizePlatform(platform);
  const r = row && typeof row === 'object' ? row : {};
  const parentNativeId = String(r.note_id || r.video_id || r.aweme_id || r.content_id || r.thread_id || '').trim();
  const postId = parentNativeId ? `${plat}:${parentNativeId}` : '';
  const rawCommentId = String(r.comment_id || r.id || '').trim();
  const body = String(r.content || r.text || '').trim();
  const commentId = rawCommentId
    ? `${plat}:c:${rawCommentId}`
    : `${plat}:c:h_${sha1Short(`${postId}|${body}|${r.create_time || ''}`, 14)}`;

  const parentCommentRaw = String(r.parent_comment_id || '').trim();
  const parentCommentId = (parentCommentRaw && parentCommentRaw !== '0') ? `${plat}:c:${parentCommentRaw}` : '';

  const analysis = analyzeComment(body);

  return {
    comment_id: commentId,
    post_id: postId,
    parent_comment_id: parentCommentId,
    author_name: String(r.nickname || r.user_nickname || r.author || '').trim(),
    ip_location: String(r.ip_location || '').trim(),
    body,
    like_count: parseCount(r.like_count != null ? r.like_count : r.comment_like_count),
    published_at: parseTimestampSec(r.create_time || r.publish_time),
    sentiment_hint: analysis.sentiment_hint,
    flags: analysis.flags,
    fetched_at: Math.floor(Date.now() / 1000),
  };
}

function normalizeReachItem(channel, item) {
  const plat = canonicalizePlatform(channel);
  const it = item && typeof item === 'object' ? item : {};
  const raw = (it.raw && typeof it.raw === 'object') ? it.raw : {};

  const url = String(it.url || raw.url || raw.note_url || raw.link || '').trim();
  let nativeId = String(
    raw.id || raw.bvid || raw.note_id || raw.aweme_id || raw.tweet_id || raw.video_id || raw.tid || ''
  ).trim();
  if (!nativeId && url) nativeId = extractNativeIdFromUrl(plat, url);
  if (!nativeId) nativeId = 'h_' + sha1Short(url || `${it.title || ''}|${it.text || ''}|${it.author || ''}`, 16);

  const title = String(it.title || raw.title || '').trim();
  const body = String(it.text || raw.desc || raw.content || raw.selftext || '').trim();
  const authorName = String(it.author || raw.author || raw.nickname || raw.user || raw.screen_name || '').trim();
  const authorId = String(raw.author_id || raw.user_id || raw.uid || raw.creator_hash || '').trim();
  const publishedAt = parseTimestampSec(it.published_at || raw.published_at || raw.created_at || raw.create_time || raw.timestamp);

  const likeCount = parseCount(
    raw.likes ?? raw.like_count ?? raw.liked_count ?? raw.favorite_count ?? raw.score ?? raw.ups ?? raw.stars ?? raw.stargazers_count ?? 0
  );
  const commentCount = parseCount(
    raw.comments ?? raw.comment_count ?? raw.reply_count ?? raw.num_comments ?? raw.replies ?? 0
  );
  const collectCount = parseCount(raw.collects ?? raw.collected_count ?? raw.bookmarks ?? raw.bookmark_count ?? 0);
  const shareCount = parseCount(raw.shares ?? raw.share_count ?? raw.retweets ?? raw.retweet_count ?? 0);

  const post = {
    post_id: `${plat}:${nativeId}`,
    platform: plat,
    native_id: nativeId,
    url: url || buildFallbackUrl(plat, nativeId),
    author_id: authorId,
    author_name: authorName,
    title: title || body.slice(0, 80),
    body,
    published_at: publishedAt,
    like_count: likeCount,
    comment_count: commentCount,
    collect_count: collectCount,
    share_count: shareCount,
    source_engine: 'agent-reach',
    content_hash: computeContentHash(title, body),
    raw_json: JSON.stringify(it),
    fetched_at: Math.floor(Date.now() / 1000),
  };

  const mediaUrls = extractMediaUrls(raw);
  const scored = scorePostSignals(post, mediaUrls);
  post.quality_score = scored.quality_score;
  post.ad_risk_score = scored.ad_risk_score;
  post.ad_flags = scored.ad_flags;
  post.media_urls = mediaUrls;
  return post;
}

function normalizeReachComment(channel, postId, item) {
  const plat = canonicalizePlatform(channel);
  const it = item && typeof item === 'object' ? item : {};
  const raw = (it.raw && typeof it.raw === 'object') ? it.raw : {};
  const body = String(it.text || raw.content || raw.body || '').trim();
  const rawId = String(raw.id || raw.comment_id || '').trim();
  const commentId = rawId
    ? `${plat}:c:${rawId}`
    : `${plat}:c:h_${sha1Short(`${postId}|${body}|${it.author || ''}`, 14)}`;
  const parentRaw = String(raw.parent_id || raw.parent_comment_id || '').trim();
  const analysis = analyzeComment(body);

  return {
    comment_id: commentId,
    post_id: postId,
    parent_comment_id: (parentRaw && parentRaw !== '0') ? `${plat}:c:${parentRaw}` : '',
    author_name: String(it.author || raw.author || raw.nickname || '').trim(),
    ip_location: String(raw.ip_location || '').trim(),
    body,
    like_count: parseCount(raw.likes ?? raw.like_count ?? raw.score ?? 0),
    published_at: parseTimestampSec(it.published_at || raw.created_at || raw.create_time),
    sentiment_hint: analysis.sentiment_hint,
    flags: analysis.flags,
    fetched_at: Math.floor(Date.now() / 1000),
  };
}

module.exports = {
  canonicalizePlatform,
  parseCount,
  parseTimestampSec,
  computeContentHash,
  extractNativeIdFromUrl,
  extractMediaUrls,
  scorePostSignals,
  analyzeComment,
  normalizeMediaCrawlerPost,
  normalizeMediaCrawlerComment,
  normalizeReachItem,
  normalizeReachComment,
};
