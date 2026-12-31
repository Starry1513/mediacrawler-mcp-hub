'use strict';

// On-Demand Lazy Multimodal Extractor (subtitles / audio transcripts / targeted image downloads / AI text writeback)
// Never downloads media during broad search; only triggered on specific high-value posts and cached in SQLite.

const path = require('path');
const { findAgentReachBinary } = require('./platform-env');
const MediaHub = require('./media-hub');
const normalizer = require('./normalizer');
const { crawlTarget } = require('./router');

const MEDIA_DOWNLOAD_PLATFORMS = new Set(['xiaohongshu', 'douyin', 'kuaishou', 'bilibili', 'weibo']);

class MediaExtractor {
  constructor(hub, { corpus, sessions } = {}) {
    if (!hub) throw new Error('MediaExtractor requires MediaHub instance');
    this.hub = hub;
    this.corpus = corpus || hub.corpus;
    this.sessions = sessions;
  }

  _inferMode(platform, requestedMode) {
    const m = String(requestedMode || 'auto').toLowerCase();
    if (m !== 'auto') return m;
    if (platform === 'xiaoyuzhou') return 'transcribe';
    if (platform === 'youtube' || platform === 'bilibili') return 'subtitle';
    if (MEDIA_DOWNLOAD_PLATFORMS.has(platform)) return 'images';
    return 'subtitle';
  }

  _inferPlatformFromUrl(url) {
    const u = String(url || '').toLowerCase();
    if (/xiaohongshu\.com|rednote\.com|xhslink\.com/.test(u)) return 'xiaohongshu';
    if (/bilibili\.com|b23\.tv/.test(u)) return 'bilibili';
    if (/youtube\.com|youtu\.be/.test(u)) return 'youtube';
    if (/xiaoyuzhoufm\.com/.test(u)) return 'xiaoyuzhou';
    if (/douyin\.com|iesdouyin\.com/.test(u)) return 'douyin';
    if (/weibo\.com|weibo\.cn/.test(u)) return 'weibo';
    if (/kuaishou\.com/.test(u)) return 'kuaishou';
    return 'web';
  }

  async extract(args = {}) {
    const modeReq = String(args.mode || 'auto').toLowerCase();
    const sessionId = args.session_id || '';
    const forceRefresh = !!args.force_refresh;

    // Mode: writeback — cache AI-extracted visual/OCR summary into SQLite media_assets
    if (modeReq === 'writeback') {
      const postId = String(args.post_id || (Array.isArray(args.post_ids) && args.post_ids[0]) || '').trim();
      const text = String(args.writeback_text || '').trim();
      if (!postId || !text) {
        throw new Error('writeback 模式必须提供 post_id 和 writeback_text');
      }
      const assetId = this.corpus.upsertMediaAsset({
        assetId: `${postId}:vision_summary`,
        postId,
        assetType: String(args.asset_type || 'vision_summary'),
        extractedText: text,
        extractor: String(args.extractor || 'ai-multimodal'),
      });
      return {
        ok: true,
        mode: 'writeback',
        post_id: postId,
        asset_id: assetId,
        chars: text.length,
        cached: true,
      };
    }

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
      targets.push({ post_id: nid ? `${plat}:${nid}` : `${plat}:url_${Date.now()}`, platform: plat, native_id: nid, url });
    }
    if (!targets.length) throw new Error('research_media_extract 必须提供 post_ids 或 urls');

    if (this.sessions && sessionId) {
      const check = this.sessions.checkBudget(sessionId, 'media', { count: targets.length });
      if (!check.allowed) {
        return { ok: false, error_code: check.code, error: check.message, remaining: check.remaining };
      }
    }

    const reachInstalled = typeof this.hub._testReachInstalled === 'boolean'
      ? this.hub._testReachInstalled
      : !!findAgentReachBinary();

    const results = [];
    for (const t of targets) {
      const mode = this._inferMode(t.platform, modeReq);
      // 1. Check SQLite cache first
      if (!forceRefresh && t.post_id) {
        const existing = this.corpus.getMediaAssets(t.post_id).filter((a) => {
          if (mode === 'subtitle' || mode === 'transcribe') {
            return (a.asset_type === 'subtitle' || a.asset_type === 'transcript') && a.extracted_text;
          }
          if (mode === 'images' || mode === 'media') {
            return a.local_path || a.extracted_text;
          }
          return a.extracted_text || a.local_path;
        });
        if (existing.length > 0) {
          results.push({
            ok: true,
            post_id: t.post_id,
            platform: t.platform,
            mode,
            cache_hit: true,
            assets: existing.map((a) => ({
              asset_id: a.asset_id,
              asset_type: a.asset_type,
              local_path: a.local_path,
              extracted_text: a.extracted_text ? a.extracted_text.slice(0, 4000) : '',
              extractor: a.extractor,
            })),
          });
          continue;
        }
      }

      // 2. Subtitle / audio transcript via Agent-Reach
      if (mode === 'subtitle' || mode === 'transcribe') {
        if (!reachInstalled) {
          results.push({ ok: false, post_id: t.post_id, platform: t.platform, mode, error_code: 'NEED_SETUP', error: '本机未安装 agent-reach，无法提取字幕或语音转写' });
          continue;
        }
        const action = (mode === 'transcribe' || t.platform === 'xiaoyuzhou') ? 'transcribe' : 'subtitle';
        const targetArg = t.url || t.native_id;
        const needsBrowser = MediaHub.reachNeedsBrowser(t.platform, action);
        const res = await this.hub.enqueue(t.platform, () => this.hub.reachSearch({
          channel: t.platform,
          action,
          query: targetArg,
          limit: 1,
          timeout_ms: action === 'transcribe' ? 180000 : 90000,
        }), { needsBrowser });
        const items = (res && Array.isArray(res.items)) ? res.items : [];
        const text = items.map((it) => it.text || (it.raw && (it.raw.transcript || it.raw.subtitle)) || '').filter(Boolean).join('\n\n').trim();
        if (res && res.ok && text) {
          const assetId = this.corpus.upsertMediaAsset({
            assetId: `${t.post_id}:${action}`,
            postId: t.post_id,
            assetType: action === 'transcribe' ? 'transcript' : 'subtitle',
            remoteUrl: t.url || '',
            extractedText: text,
            extractor: `agent-reach:${action}`,
          });
          if (this.sessions && sessionId) this.sessions.recordUsage(sessionId, 'media', { platform: t.platform, count: 1 });
          results.push({
            ok: true,
            post_id: t.post_id,
            platform: t.platform,
            mode: action,
            cache_hit: false,
            asset_id: assetId,
            chars: text.length,
            extracted_text: text.slice(0, 6000),
            truncated: text.length > 6000,
          });
        } else {
          const errMsg = (res && res.error && (res.error.message || res.error)) || '未能提取到字幕或转写正文';
          results.push({ ok: false, post_id: t.post_id, platform: t.platform, mode: action, error_code: (res && res.error && res.error.code) || 'NO_SUBTITLE', error: String(errMsg) });
        }
        continue;
      }

      // 3. Targeted image / media download via MediaCrawler (--get_media true)
      if (mode === 'images' || mode === 'media') {
        if (!MEDIA_DOWNLOAD_PLATFORMS.has(t.platform)) {
          results.push({ ok: false, post_id: t.post_id, platform: t.platform, mode, error_code: 'UNSUPPORTED_PLATFORM', error: `平台 ${t.platform} 不支持媒体下载` });
          continue;
        }
        const specId = crawlTarget(t);
        const saveDir = path.join(this.hub.dataDir, 'media_cache', t.platform, (t.native_id || 'item').replace(/[^a-zA-Z0-9_-]/g, '_'));
        const mcRes = await this.hub.enqueue(t.platform, () => this.hub.crawl({
          platform: t.platform,
          type: 'detail',
          specified_id: specId,
          get_comment: false,
          get_media: true,
          save_data_path: saveDir,
          read_rows: 0,
        }), { needsBrowser: true });
        const files = (mcRes && Array.isArray(mcRes.mediaFiles)) ? mcRes.mediaFiles : [];
        if (mcRes && mcRes.ok && files.length > 0) {
          const savedAssets = [];
          for (let i = 0; i < files.length; i++) {
            const fp = files[i];
            const assetType = /\.(mp4|m4a|mp3)$/i.test(fp) ? 'video' : 'image';
            const aid = this.corpus.upsertMediaAsset({
              assetId: `${t.post_id}:local:${i}`,
              postId: t.post_id,
              assetType,
              localPath: fp,
              extractor: 'mediacrawler:get_media',
            });
            savedAssets.push({ asset_id: aid, asset_type: assetType, local_path: fp });
          }
          if (this.sessions && sessionId) this.sessions.recordUsage(sessionId, 'media', { platform: t.platform, count: 1 });
          results.push({
            ok: true,
            post_id: t.post_id,
            platform: t.platform,
            mode: 'images',
            cache_hit: false,
            assets: savedAssets,
            tip: '图片/视频已下载到本地。多模态 AI 可直接读取 local_path 审阅图片信息，再用 research_media_extract(mode="writeback") 将提取的文字要点回写缓存。',
          });
        } else {
          results.push({
            ok: false,
            post_id: t.post_id,
            platform: t.platform,
            mode: 'images',
            error_code: 'MEDIA_DOWNLOAD_FAILED',
            error: (mcRes && mcRes.error) || '未下载到媒体文件',
          });
        }
        continue;
      }

      results.push({ ok: false, post_id: t.post_id, platform: t.platform, mode, error_code: 'BAD_INPUT', error: '不支持的 mode：' + mode });
    }

    const session = (this.sessions && sessionId) ? this.sessions.get(sessionId) : null;
    return {
      ok: results.some((r) => r.ok),
      session_id: sessionId,
      extracted: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
      budget_remaining: session ? this.sessions.computeRemaining(session) : null,
    };
  }
}

module.exports = {
  MediaExtractor,
  MEDIA_DOWNLOAD_PLATFORMS,
};
