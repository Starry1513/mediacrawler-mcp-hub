---
name: deep-research
description: >
  多平台去广闭环深度调研工作流（基于 mediacrawler-mcp-hub V2：Agent-Reach + MediaCrawler 统一路由 + SQLite 语料库）。
  Use when 用户要做跨平台真实口碑评测、去广排行榜、避坑/踩坑核验、求职/实习/行业情报收集、竞品/产品需求验证，
  或需要多轮搜索、评论区深挖、跨平台交叉印证和强制原帖证据溯源。
---

# Deep Research（爬虫 + AI 闭环调研 SOP）

本技能通过 `mediacrawler-mcp-hub` V2 的 8 个语义 MCP 工具（`research_*` + `corpus_*`）驱动双引擎（Agent-Reach + MediaCrawler）与本地 SQLite 语料库，完成「计划确认 → 宽搜入库 → 规则去广切片 → 二轮深挖与避坑验证 → 强制证据核验交付」五阶段闭环。

## 核心纪律

1. **优先走 V2 工具，禁止直接把海量原始 JSONL 灌进上下文**：所有采集都通过 `research_search` / `research_inspect` / `research_creator` 写入 SQLite，再用 `corpus_overview` 与 `corpus_query` 按需切片拉取。
2. **规则标旗不等于定罪，最终靠评论与跨平台验证定性**：`ad_risk_score`、`PROMO_KEYWORDS`、`HIGH_LIKE_LOW_COMMENT`、`COPY_PASTE_MATRIX` 是确定性预警信号；高赞但可疑的帖子必须用 `research_inspect` 查评论区或搜避雷词验证。
3. **懒加载多模态**：宽搜阶段绝不批量下图片或转写；只有当高赞帖带 `SPARSE_TEXT_IMAGE_HEAVY` 标旗（如小红书纯图价目表/攻略）或某条核心视频/播客决定结论时，才调 `research_media_extract`。读完图片后用 `mode="writeback"` 把要点写回缓存。
4. **每条重要结论必须可溯源**：输出最终报告或排行榜前，调用 `corpus_cite(post_ids, comment_ids)` 核验引用 ID 真实存在，绝不编造链接、点赞数或原话。
5. **严守风控与预算**：遇到 `NEED_LOGIN`、`PLATFORM_BLOCKED`、`RATE_LIMITED` 或 `BUDGET_EXHAUSTED` 立即停止对该平台的重试，绝不绕过熔断器或替用户登录。

---

## 五阶段执行流程

### Phase 1：建会话、体检与确认计划
1. 根据任务复杂度选档位：
   - `quick`（速查：1 轮、单平台 ≤2 词、总计 ≤30 帖，可直接执行）；
   - `standard`（标准：2 轮、单平台 ≤4 词、总计 ≤120 帖、深挖 ≤15 帖）；
   - `deep`（深度：3 轮、单平台 ≤8 词、总计 ≤300 帖、深挖 ≤40 帖）。
2. 调用 `research_session(action="create", topic=..., tier=...)` 获取 `session_id` 与可用平台体检。
3. 若为 `standard` 或 `deep` 档，先用 5 行以内向用户确认：目标平台、首轮关键词、缺失登录的平台提醒；用户确认后再开跑（如用户已明确要求全自动直接跑，则直接执行）。

### Phase 2：第 1 轮跨平台宽搜（Broad Discover）
1. 调用 `research_search(session_id, platforms, queries, depth="quick"|"deep", round_tag="round1")`。
   - 国内主流社媒（小红书/知乎/抖音/B站/微博）做大样本统计选 `depth="deep"`；快查或海外平台（X/Reddit/YouTube/GitHub/V2EX/雪球/BOSS）用 `depth="quick"`。
   - 宽搜阶段默认 `get_comment=false`，先把样本面铺开并控制风控频率。
2. 若中途某个平台掉登录或触发风控，内核会自动将其记入 `checkpoints` 并继续其他平台——不要中断整个流程。

### Phase 3：语料全景体检与候选初筛（Triage）
1. 调用 `corpus_overview(session_id)` 查看：
   - 各平台入库量、高频实体/标签（`top_tokens`）；
   - 软广风险分布（`ad_flag_counts`）；
   - 争议热点（`disagreement_hotspots`）与高赞纯图候选（`sparse_image_candidates`）。
2. 调用 `corpus_query` 分别拉取：
   - 优质低广子切片：`sort="quality", max_ad_risk=0.35, limit=20`；
   - 高疑似软广切片：`sort="ad_risk", limit=10`（识别哪些品牌/店铺被密集刷通稿 `COPY_PASTE_MATRIX`）。
3. 提炼出 **Top 候选实体 / 核心争议问题清单**，决定第 2 轮精准追查目标。

### Phase 4：第 2 轮定向深挖与跨平台反证（Targeted Deep-Dive）
围绕 Top 候选实体执行三类精准取证：
1. **评论区反转验证**：挑出 5–15 条高赞或高疑似软广帖，调 `research_inspect(session_id, post_ids=[...], with_comments=true, max_comments=25)`。重点看被标为 `NEGATIVE_PUSHBACK` / `COMMENT_DISAGREEMENT` 的评论（真用户打假、踩坑反馈）。
2. **反向避雷搜索**：调 `research_search(session_id, platforms, queries=["<候选对象> 避雷", "<候选对象> 踩坑 真实评价"], round_tag="round2_verify")` 跨平台找反面证词。
3. **创作者与按需多模态核查**：
   - 高度怀疑某高赞博主是纯接广号 → `research_creator` 看近期 `promo_ratio`；
   - 高赞纯图帖（`SPARSE_TEXT_IMAGE_HEAVY`）或核心长视频/播客 → `research_media_extract(session_id, post_ids=[...], mode="auto")`，查看字幕或读取下载的本地图片后用 `mode="writeback"` 回写文字要点。

### Phase 5：断点处理、证据核验与结构化交付
1. **检查缺口**：调用 `research_session(action="status", session_id=...)` 看是否存在 `pending_checkpoints`：
   - 若有平台因未登录/风控缺失，主动告知用户「可先基于其余平台交付，或点击扫码登录后让我 `research_session(action="resume", execute=true)` 断点续跑补齐」。
2. **强制引用核验**：收集报告中将要引用的关键 `post_id` 与 `comment_id`，调用 `corpus_cite(session_id, post_ids, comment_ids)` 核验全部 ID 均返回 `ok: true` 且无 `missing_*_ids`。
3. **交付规范**：
   - 顶部注明调研样本概览（覆盖平台、总帖数、总评论数、筛除/降权的疑似软广特征、缺失平台说明）；
   - 排名或结论采用「正方真实体验 + 评论区/跨平台反方吐槽 + 综合去广评级」结构；
   - 关键论点附带经 `corpus_cite` 核验的原帖标题与链接。
