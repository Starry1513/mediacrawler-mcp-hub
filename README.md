# MediaCrawler MCP Hub V2

> **跨平台（Windows / macOS / Linux）媒体登录中枢 + Agent-Reach / MediaCrawler AI 融合调研底座**
>
> 从 **群星（Constellation）** 独立提炼并升级至 V2：将 **MediaCrawler**（小红书 / 抖音 / 快手 / B站 / 微博 / 贴吧 / 知乎）与 **Agent-Reach**（X / Reddit / YouTube / GitHub / V2EX / BOSS / 雪球 / 播客等）融合为统一检索底座 + 本地 **SQLite 语料库** + 反水军标旗 + 预算硬护栏与断点续跑，**零 npm 第三方依赖**，同时提供 **Web 可视化面板**、**Stdio MCP**、**Streamable HTTP MCP** 与标准闭环调研 Skill（[skills/deep-research/SKILL.md](./skills/deep-research/SKILL.md)）。

---

## 核心特性

1. **一次扫码，全 AI 共用登录态（共享 CDP 9225 浏览器）**
   - 内置零依赖跨平台 CDP 管理器（自动识别 Windows/macOS/Linux 的 **Chrome / Edge / Chromium**），通过本地 9225 调试端口统一管理登录会话。
   - 会话与 Cookie 统一保存在 `~/.agent-reach/browser/`（Windows 为 `%USERPROFILE%\.agent-reach\browser\`），与 Agent Reach 无缝兼容，无需装 `agent-reach` 也可独立使用。
   - **自动防代理拦截**：本地 CDP 与 MCP 通信绕过 Clash/Surge/v2ray 系统代理并强制注入 `NO_PROXY=localhost,127.0.0.1,::1`。
   - **冲突/失效 Cookie 自动清理（「清旧重登」）**：检测重复同名凭证或 `NEED_LOGIN` 失效状态，重登前自动清理旧站点 Cookie。
   - **和群星一起用时**：已配对的 Windows / Mac 自动互换最新登录态；小红书、抖音在另一台抓取时本机先不抓，避免互相踢下线。单独运行没有这两项，其余功能不变。
2. **深度集成 MediaCrawler（7 大平台开箱即用）**
   - 内置 `mediacrawler/`（已预置 CDP 9225 复用、`wait_until="domcontentloaded"` 60s 防卡死、安全低频 4s 间隔、风控事件上报、`rednote.com` / `xiaohongshu.com` 自动识别）。
   - 支持 **小红书 (`xhs`) / 抖音 (`dy`) / 快手 (`ks`) / B站 (`bili`) / 微博 (`wb`) / 百度贴吧 (`tieba`) / 知乎 (`zhihu`)** 的 `search` / `detail` / `creator` 抓取与评论采集。
   - **全链路风控保护**：串行队列防撞车、同平台 10 秒强制冷却、平台级熔断器（`NEED_LOGIN` 立即熔断、限流冷却、超时指数退避 15s→300s）、24h 风控灯可视化监控、平台独立总开关。
3. **原生跨平台 MCP（重点强化 Windows 体验）**
   - **Stdio MCP 直连模式 (`bin/mcp-stdio.js`)**：AI 客户端直接拉起 `node bin/mcp-stdio.js`，**无需提前启动后台服务**；Windows 下全程 `windowsHide: true`（无黑窗闪烁）、强制 `PYTHONUTF8=1` 防中文乱码、CRLF/BOM 安全、进程退出自动 `taskkill /T /F` 清理子进程树。
   - **Streamable HTTP MCP (`POST /mcp`)**：启动 `npm start` 后即同时开启 Web 面板和标准 HTTP MCP（支持可选 Bearer Token 鉴权）。
4. **V2 爬虫 × AI 深度融合内核（零 npm 依赖）**
   - **双引擎统一意图路由（`lib/router.js`）**：对外统一为 `research_search` / `research_inspect` / `research_creator` / `research_media_extract`，按平台与 `depth: quick | deep` 自动在 Agent-Reach 与 MediaCrawler 之间选路与安全降级（遇到 `NEED_LOGIN` / `RATE_LIMITED` / `PLATFORM_BLOCKED` 严禁绕路）。
   - **9225 Single-Flight 热启动锁 + 双车道调度**：彻底解决共享浏览器休眠后双引擎并发抢冷启动超时的问题；非浏览器通道（GitHub / V2EX / YouTube / Web / B站免登搜）独立并行，不被重型爬虫阻塞。
   - **统一本地 SQLite 语料库（`lib/corpus-db.js`）**：Node ≥ 22.5 原生使用内置 `node:sqlite`，Node 18–22.4 自动降级标准库 Python `sqlite3` 桥接。自动跨引擎去重合并、12h 缓存复用、确定性软广/水军标旗（`PROMO_KEYWORDS` / `HIGH_LIKE_LOW_COMMENT` / `COPY_PASTE_MATRIX` / `COMMENT_DISAGREEMENT` / `SPARSE_TEXT_IMAGE_HEAVY`），AI 通过 `corpus_overview` + `corpus_query` 按需切片，不爆 Token，交付前用 `corpus_cite` 强制核验引用真实性。
   - **三档硬预算 + 断点续跑 + 按需懒加载多模态**：内置 `quick` / `standard` / `deep` 配额硬限制；单平台掉登录或触风控自动落断点（Checkpoint），支持局部降级交付或扫码后 `resume` 补跑；仅对高赞纯图帖或核心视频/播客按需触发字幕、语音转写或定向下图。
5. **精美独立 Web 控制台 (`http://127.0.0.1:18787`)**
   - 19 平台状态看板（含矢量图标、Session 剩余有效期、24h 风控灯、一键扫码/校验/退出/开关）。
   - 新增 **「语料库 & 调研」** 面板：实时浏览 SQLite 语料、软广标旗、评论反转热点、调研会话预算与一键断点续跑。
   - 内置 **Windows / macOS / HTTP MCP 配置生成器** 与 **MediaCrawler 在线抓取测试面板**。

---

## 架构一览

```text
┌──────────────────────────────────────────────────────────────────────┐
│  AI Clients (Windows / macOS / Linux)                                │
│  Claude Desktop · Claude Code · Cursor · Antigravity · Windsurf      │
└──────────────────┬─────────────────────────────┬─────────────────────┘
                   │ Stdio JSON-RPC              │ Streamable HTTP /mcp
                   ▼                             ▼
        ┌─────────────────────┐       ┌─────────────────────────┐
        │   bin/mcp-stdio.js  │       │ server.js (Web + /mcp)  │
        └──────────┬──────────┘       └────────────┬────────────┘
                   └──────────────┬────────────────┘
                                  ▼
                ┌──────────────────────────────────┐
                │   lib/media-hub.js (核心中枢)     │
                │  · 19 平台状态 & Session 有效期   │
                │  · 熔断器 + 串行锁 + 10s 冷却     │
                │  · 24h 风控灯 (risk_events.jsonl) │
                └────────┬────────────────┬────────┘
                         │                │
                         ▼                ▼
         ┌──────────────────────┐  ┌─────────────────────────────┐
         │  lib/cdp-browser.js  │  │       mediacrawler/         │
         │ Chrome/Edge CDP 9225 │◄─┤ xhs/dy/ks/bili/wb/tieba/zh  │
         │ 共享 Profile & Cookie│  │ JSONL 落盘 + 风控上报        │
         └──────────────────────┘  └─────────────────────────────┘
```

---

## 快速开始

### 前置依赖
- **Node.js >= 18**（本项目 Node 侧 **0 第三方 npm 依赖**，无需 `npm install`）
- **Python 3.11+ / [uv](https://docs.astral.sh/uv/)**（用于运行内置 `mediacrawler/`）
- **Google Chrome** 或 **Microsoft Edge**

### Windows 安装与启动

```powershell
# 1. 克隆仓库
git clone https://github.com/Starry1513/mediacrawler-mcp-hub.git
cd mediacrawler-mcp-hub

# 2. 一键初始化 Python 环境与检测（会自动打印可直接粘贴的 Windows MCP JSON）
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1

# 3. 启动 Web 登录中枢（或直接双击 scripts\start.bat）
npm start
```

打开浏览器访问 `http://127.0.0.1:18787`，在「平台登录」页点击小红书 / 知乎 / B站 / 抖音等的 **「扫码登录」**，扫码完成后点击 **「刷新状态」** 即可。

### macOS / Linux 安装与启动

```bash
# 1. 克隆仓库
git clone https://github.com/Starry1513/mediacrawler-mcp-hub.git
cd mediacrawler-mcp-hub

# 2. 一键初始化
bash scripts/setup.sh

# 3. 启动 Web 登录中枢
npm start
```

---

## 配置 MCP（Windows / macOS / Linux）

也可以运行 `node bin/cli.js mcp-config windows`（或 `macos` / `http`）或在 Web 面板 **「MCP 接入」** 标签页一键复制当前机器的准确路径配置。

### 1. Windows（Stdio 直连模式，推荐）

直接用 `node` 启动 `bin\mcp-stdio.js`，**无需 `cmd /c` 包装、无需提前运行 `npm start`**：

```json
{
  "mcpServers": {
    "mediacrawler-hub": {
      "command": "node",
      "args": [
        "C:\\path\\to\\mediacrawler-mcp-hub\\bin\\mcp-stdio.js"
      ]
    }
  }
}
```

常见 Windows 客户端配置文件位置：
- **Claude Desktop**: `%APPDATA%\Claude\claude_desktop_config.json`
- **Cursor**: `%USERPROFILE%\.cursor\mcp.json`
- **Claude Code**:
  ```powershell
  claude mcp add mediacrawler-hub -- node "C:\path\to\mediacrawler-mcp-hub\bin\mcp-stdio.js"
  ```
- **Antigravity / Windsurf / Codex**: 在 MCP 配置中直接粘贴上述 JSON。

> 如果希望 MCP 与正在运行的 Web 面板实时共享内存队列与任务日志，可改为代理模式：
> `"args": ["C:\\path\\to\\mediacrawler-mcp-hub\\bin\\mcp-stdio.js", "--url", "http://127.0.0.1:18787"]`

### 2. macOS / Linux（Stdio 直连模式）

```json
{
  "mcpServers": {
    "mediacrawler-hub": {
      "command": "node",
      "args": [
        "/path/to/mediacrawler-mcp-hub/bin/mcp-stdio.js"
      ]
    }
  }
}
```

### 3. Streamable HTTP 模式（跨客户端 / 局域网）

先启动中枢（可选设置鉴权口令 `MEDIA_HUB_TOKEN`）：

```bash
MEDIA_HUB_TOKEN="your-secret" node server.js --port 18787
```

客户端配置：

```json
{
  "mcpServers": {
    "mediacrawler-hub": {
      "url": "http://127.0.0.1:18787/mcp",
      "headers": {
        "Authorization": "Bearer your-secret"
      }
    }
  }
}
```

---

## MCP 工具列表 (17 Tools：V2 融合调研 8 + V1 底层兼容 9)

### V2 统一调研与语料库工具（推荐优先使用）

| 工具名 | 说明 |
|---|---|
| `research_session` | 创建/管理带 `quick`/`standard`/`deep` 三档硬预算的调研会话，支持查看与执行断点续跑 (`resume`) |
| `research_search` | 双引擎自动路由搜索（Agent-Reach + MediaCrawler 共用 9225 热启动锁 + 12h 缓存），归一化去重与软广标旗入 SQLite，返回精简概览 |
| `research_inspect` | 单帖详情与评论深挖，自动计算评论区反转/广子吐槽信号（`COMMENT_DISAGREEMENT`） |
| `research_creator` | 创作者主页核查，统计近期作品疑似接广比例（`promo_ratio`） |
| `research_media_extract` | 按需懒加载多模态：提字幕 (`subtitle`)、语音转写 (`transcribe`)、MediaCrawler 定向下图 (`images`) 与 AI 读图文字回写缓存 (`writeback`) |
| `corpus_overview` | 极省 Token 的语料库全景体检（平台分布、高频词、软广标旗分布、争议热点、纯图候选与运行历史） |
| `corpus_query` | 按平台、关键词、赞数、软广风险阈值、指定标旗与排序对 SQLite 语料库精准切片分页 |
| `corpus_cite` | 最终交付前强校验引用 `post_id` / `comment_id` 真实性并返回规范摘录与原链接，防幻觉溯源 |

### V1 登录中枢与底层直通工具（100% 向后兼容）

| 工具名 | 说明 |
|---|---|
| `media_status` | 查看 19 个平台的登录状态、Cookie 剩余有效期、重复凭证警告、24h 风控灯、熔断器与共享浏览器状态 |
| `media_crawl` | 运行 MediaCrawler 抓取 `xhs`/`dy`/`ks`/`bili`/`wb`/`tieba`/`zhihu`（支持 `search`/`detail`/`creator`、`get_media`、`max_notes`、`get_comment`、`sort_type`、`xhs_international`） |
| `media_crawl_status` | 查询异步抓取任务进度并直接返回解析后的 `contents`（帖子/视频）与 `comments`（评论）JSON |
| `media_login_browser` | 打开 9225 共享浏览器并直达指定平台登录页（自动清理失效/冲突旧 Cookie） |
| `media_check_platform` | 从共享浏览器同步最新 Cookie 并校验平台登录凭证是否有效 |
| `media_platform_toggle` | 开启或关闭指定平台开关（关闭后 AI 无法调用该平台） |
| `media_browser_control` | 控制 9225 共享浏览器：`status` / `start` / `sync_cookies` / `stop` |
| `media_reach_search` | 若本机安装了 Agent Reach CLI，快速检索 X/Reddit/V2EX/GitHub/YouTube/BOSS直聘/雪球等 |
| `media_reset_circuit` | 手动重置指定平台或全部平台的熔断器 |

> 配套闭环调研 SOP 技能见 [skills/deep-research/SKILL.md](./skills/deep-research/SKILL.md)，可复制到任意 AI 客户端的 `skills/` 目录使用。

---

## 环境变量配置

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `MEDIA_HUB_PORT` | `18787` | Web 控制台与 HTTP MCP 端口 |
| `MEDIA_HUB_HOST` | `127.0.0.1` | 监听地址（非环回地址需同时设置 `MEDIA_HUB_TOKEN`） |
| `MEDIA_HUB_TOKEN` | *(空)* | HTTP `/mcp` 与 `/api/*` 的可选 Bearer 鉴权口令 |
| `MEDIA_HUB_CDP_PORT` | `9225` | 共享 Chrome/Edge 的 CDP 调试端口 |
| `MEDIA_HUB_HOME` | `~/.agent-reach` | 共享浏览器 Profile、Session 与风控日志根目录 |
| `CHROME_PATH` | *(自动探测)* | 手动指定 Chrome / Edge 可执行文件路径（Windows 如 `C:\Program Files\Google\Chrome\Application\chrome.exe`） |
| `MEDIACRAWLER_PYTHON` | *(自动探测 `.venv`)* | 手动指定运行 MediaCrawler 的 Python 解释器路径 |
| `MC_XHS_INTERNATIONAL` | *(自动识别)* | `1` 强制走海外版 `rednote.com`，`0` 强制走国内版 `xiaohongshu.com` |
| `MC_CRAWLER_MAX_SLEEP_SEC` | `4` | MediaCrawler 单次请求安全间隔（秒） |

---

## 运行测试

```bash
npm test
```

测试覆盖：
- `tests/media-hub.test.js`：熔断器、指数退避、Single-flight 防重入、Session 有效期/重复 Cookie 检测、平台开关持久化、Windows/macOS 路径适配
- `tests/cdp-browser.test.js`：RFC-6455 WebSocket 编解码、Cookie 域名匹配、Mock CDP 服务器完整联调（状态探测、打开登录页、同步 `session.json`、域名清理、安全关闭）
- `tests/mcp-protocol.test.js`：Stdio MCP 子进程端到端测试（含 Windows CRLF `\r\n` + UTF-8 BOM + 中文参数）+ Streamable HTTP `/mcp` + Bearer 鉴权 + Web REST API
- `tests/ui-syntax.test.js`：前端脚本语法合法性 + 19 个 SVG 图标完整性 + 隐私/硬编码路径防泄漏扫描

---

## 许可证与免责声明

- 本仓库自研的媒体登录中枢、CDP 管理器、MCP Server、Web 面板及脚本部分采用 **MIT License**。
- 内置的 `mediacrawler/` 目录来自上游项目 [NanmiCoder/MediaCrawler](https://github.com/NanmiCoder/MediaCrawler)（Copyright © relakkes@gmail.com），严格保留其原有的 **[NON-COMMERCIAL LEARNING LICENSE 1.1](./mediacrawler/LICENSE)** 许可证与版权声明。
- 本项目仅限**非商业学习与研究用途**，请合理控制采集频率、遵守各目标平台的使用条款与法律法规，切勿用于大规模爬取或任何违规用途。
