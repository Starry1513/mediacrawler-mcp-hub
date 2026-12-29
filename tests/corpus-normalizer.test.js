'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const normalizer = require('../lib/normalizer');
const { CorpusDB } = require('../lib/corpus-db');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('normalizer 准确解析中文万/k计数、时间戳并归一化 MediaCrawler 与 Agent-Reach 多平台数据', () => {
  assert.equal(normalizer.parseCount('1.2万'), 12000);
  assert.equal(normalizer.parseCount('3.5k'), 3500);
  assert.equal(normalizer.parseCount('12,345'), 12345);
  assert.equal(normalizer.parseTimestampSec(1785049853000), 1785049853);
  assert.equal(normalizer.parseTimestampSec('2026-12-20T00:00:00Z'), Math.floor(Date.parse('2026-12-20T00:00:00Z') / 1000));

  const xhsPost = normalizer.normalizeMediaCrawlerPost('xhs', {
    note_id: 'note123',
    title: '无广！无限回购零食清单闭眼入',
    desc: '戳左下角小黄车领券团购，私信发暗号！#零食 #好吃 #推荐 #平价 #学生党 #回购 #测评 #清单 #干货',
    time: 1785049853000,
    creator_hash: 'u_a1',
    nickname: '测***号',
    liked_count: '2800',
    comment_count: '3',
    collected_count: '500',
    note_url: 'https://www.xiaohongshu.com/explore/note123',
    image_list: 'https://img.example.com/1.jpg,https://img.example.com/2.jpg',
  });
  assert.equal(xhsPost.post_id, 'xiaohongshu:note123');
  assert.equal(xhsPost.like_count, 2800);
  assert.equal(xhsPost.comment_count, 3);
  assert.ok(xhsPost.ad_flags.includes('PROMO_KEYWORDS'));
  assert.ok(xhsPost.ad_flags.includes('HIGH_LIKE_LOW_COMMENT'));
  assert.ok(xhsPost.ad_flags.includes('CLAIMED_NO_AD_WITH_PROMO'));
  assert.ok(xhsPost.ad_risk_score >= 0.7);
  assert.equal(xhsPost.media_urls.length, 2);

  // Sparse image-heavy post
  const sparsePost = normalizer.normalizeMediaCrawlerPost('xhs', {
    note_id: 'img999',
    title: '南山美食地图',
    desc: '见图自取',
    liked_count: 680,
    comment_count: 45,
    image_list: 'https://img.example.com/map.jpg',
  });
  assert.ok(sparsePost.ad_flags.includes('SPARSE_TEXT_IMAGE_HEAVY'));

  // Agent-Reach item normalization
  const reachXhs = normalizer.normalizeReachItem('xiaohongshu', {
    title: '南山美食地图',
    url: 'https://www.xiaohongshu.com/explore/img999?xsec_token=abc',
    author: '路人甲',
    text: '见图自取，都是自己吃过三次以上的小店',
    raw: { likes: 720, comments: 50 },
  });
  assert.equal(reachXhs.post_id, 'xiaohongshu:img999');
  assert.equal(reachXhs.like_count, 720);

  // Zhihu & Douyin & Bilibili
  const zh = normalizer.normalizeMediaCrawlerPost('zhihu', {
    content_id: '359425',
    title: '深圳南山有什么好吃的？',
    content_text: '实测万象天地和南山地铁站周边几家老店，推荐鸿发饭店和姐妹豆花，不踩雷。',
    voteup_count: 150,
    comment_count: 32,
    user_nickname: '知***友',
  });
  assert.equal(zh.post_id, 'zhihu:359425');
  assert.equal(zh.like_count, 150);
  assert.equal(zh.ad_risk_score, 0);
});

test('CorpusDB (node:sqlite) 支持跨引擎去重合并、矩阵通稿检测、评论区反转标旗、切片查询与强制证据校验', () => {
  const tmp = makeTmpDir('mchub-corpus-');
  const db = new CorpusDB({ dbPath: path.join(tmp, 'corpus.sqlite') });
  try {
    const sess = db.createSession({ topic: '南山美食去广实测', tier: 'standard', budget: { max_total_posts: 120 } });
    assert.ok(sess.session_id.startsWith('rs_'));

    // 1. Same post fetched from Agent-Reach then MediaCrawler -> merges into 1 row with richer fields
    const pReach = normalizer.normalizeReachItem('xiaohongshu', {
      title: '南山老店推荐',
      url: 'https://www.xiaohongshu.com/explore/aaa111',
      author: '小明',
      text: '简短摘要',
      raw: { likes: 120, comments: 10 },
    });
    const pMc = normalizer.normalizeMediaCrawlerPost('xhs', {
      note_id: 'aaa111',
      title: '南山老店推荐（完整版）',
      desc: '这是更完整的正文内容，包含详细地址和人均消费说明，亲自吃过很多次。',
      liked_count: 260,
      comment_count: 42,
      nickname: '小明',
    });
    const s1 = db.upsertPosts([pReach], { sessionId: sess.session_id, roundTag: 'round1', matchedQuery: '南山美食' });
    const s2 = db.upsertPosts([pMc], { sessionId: sess.session_id, roundTag: 'round2', matchedQuery: '南山美食' });
    assert.equal(s1.inserted, 1);
    assert.equal(s2.inserted, 0);
    assert.equal(s2.updated, 1);

    const merged = db.getPost('xiaohongshu:aaa111');
    assert.equal(merged.like_count, 260);
    assert.ok(merged.body.includes('详细地址'));

    // 2. Cross-author duplicate copy-paste farm detection (COPY_PASTE_MATRIX)
    const spam1 = normalizer.normalizeMediaCrawlerPost('xhs', {
      note_id: 'spam1',
      title: '南山必吃神仙烤肉店',
      desc: '家人们谁懂啊，这家烤肉一口爆汁简直绝绝子，冲就完了！',
      creator_hash: 'bot_1',
      nickname: '矩***1',
      liked_count: 800,
      comment_count: 2,
    });
    const spam2 = normalizer.normalizeMediaCrawlerPost('xhs', {
      note_id: 'spam2',
      title: '南山必吃神仙烤肉店',
      desc: '家人们谁懂啊，这家烤肉一口爆汁简直绝绝子，冲就完了！',
      creator_hash: 'bot_2',
      nickname: '矩***2',
      liked_count: 750,
      comment_count: 1,
    });
    db.upsertPosts([spam1, spam2], { sessionId: sess.session_id, roundTag: 'round1', matchedQuery: '南山美食' });
    const sp1 = db.getPost('xiaohongshu:spam1');
    assert.ok(sp1.ad_flags.includes('COPY_PASTE_MATRIX'));

    // 3. Ingest comments with strong pushback -> auto-triggers COMMENT_DISAGREEMENT on parent post
    const comments = [
      normalizer.normalizeMediaCrawlerComment('xhs', { comment_id: 'c1', note_id: 'spam1', content: '纯广子吧，去吃过巨难吃，避雷！', like_count: 88 }),
      normalizer.normalizeMediaCrawlerComment('xhs', { comment_id: 'c2', note_id: 'spam1', content: '全是水军刷的，已踩坑劝退', like_count: 65 }),
      normalizer.normalizeMediaCrawlerComment('xhs', { comment_id: 'c3', note_id: 'spam1', content: '一般般吧', like_count: 5 }),
    ];
    const cRes = db.upsertComments(comments);
    assert.equal(cRes.inserted, 3);
    const sp1After = db.getPost('xiaohongshu:spam1');
    assert.ok(sp1After.ad_flags.includes('COMMENT_DISAGREEMENT'));

    // 4. Overview & slice query
    const ov = db.getSessionOverview(sess.session_id);
    assert.equal(ov.total_posts, 3);
    assert.equal(ov.total_comments, 3);
    assert.equal(ov.negative_pushback_comments, 2);
    assert.equal(ov.disagreement_hotspots.length, 1);

    const cleanSlice = db.queryCorpus({ session_id: sess.session_id, max_ad_risk: 0.3, sort: 'quality' });
    assert.equal(cleanSlice.total, 1);
    assert.equal(cleanSlice.items[0].post_id, 'xiaohongshu:aaa111');

    const controversial = db.queryCorpus({ session_id: sess.session_id, only_flag: 'COMMENT_DISAGREEMENT', include_top_comments: 2 });
    assert.equal(controversial.total, 1);
    assert.equal(controversial.items[0].top_comments.length, 2);
    assert.ok(controversial.items[0].top_comments[0].flags.includes('NEGATIVE_PUSHBACK'));

    // 5. Cite evidence verification (catches fabricated IDs)
    const citeOk = db.citeEvidence({
      sessionId: sess.session_id,
      postIds: ['xiaohongshu:aaa111'],
      commentIds: ['xiaohongshu:c:c1'],
      saveClaim: { entity_name: '神仙烤肉', claim_text: '评论区普遍反馈为广子踩坑', stance: 'negative' },
    });
    assert.equal(citeOk.ok, true);
    assert.equal(citeOk.verified_posts.length, 1);
    assert.equal(citeOk.verified_comments.length, 1);
    assert.ok(citeOk.claim_id);

    const citeBad = db.citeEvidence({ postIds: ['xiaohongshu:fake_999'], commentIds: ['xiaohongshu:c:nope'] });
    assert.equal(citeBad.ok, false);
    assert.deepEqual(citeBad.missing_post_ids, ['xiaohongshu:fake_999']);
    assert.deepEqual(citeBad.missing_comment_ids, ['xiaohongshu:c:nope']);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CorpusDB Python sqlite3 降级驱动（兼容 Node 18-22.4）读写一致', () => {
  const tmp = makeTmpDir('mchub-pysqlite-');
  const db = new CorpusDB({ dbPath: path.join(tmp, 'py.sqlite'), forcePythonDriver: true });
  try {
    assert.equal(db.driverKind, 'python-sqlite3');
    const sess = db.createSession({ topic: 'Python降级验证', tier: 'quick' });
    const post = normalizer.normalizeReachItem('v2ex', {
      title: '测试帖子',
      url: 'https://www.v2ex.com/t/10001',
      author: 'dev',
      text: '测试内容正文',
    });
    const res = db.upsertPosts([post], { sessionId: sess.session_id });
    assert.equal(res.inserted, 1);
    const q = db.queryCorpus({ session_id: sess.session_id });
    assert.equal(q.total, 1);
    assert.equal(q.items[0].post_id, 'v2ex:10001');
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
