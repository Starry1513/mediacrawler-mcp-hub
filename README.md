# MediaCrawler MCP Hub

> **跨平台（Windows / macOS / Linux）媒体登录中枢 + MediaCrawler 一体化 MCP 服务**
>
> 从 **群星（Constellation）** 独立提炼的媒体共享登录中心，内置完整适配好的 **MediaCrawler**（小红书 / 抖音 / 快手 / B站 / 微博 / 贴吧 / 知乎），**零 npm 第三方依赖**，同时提供 **Web 可视化登录面板**、**Stdio MCP（完美支持 Windows / macOS / Linux）** 与 **Streamable HTTP MCP**。

---

## 核心特性

1. **一次扫码，全 AI 共用登录态（共享 CDP 9225 浏览器）**
   - 内置零依赖跨平台 CDP 管理器（自动识别 Windows/macOS/Linux 的 **Chrome / Edge / Chromium**），通过本地 9225 调试端口统一管理登录会话。
   - 会话与 Cookie 统一保存在 `~/.agent-reach/browser/`（Windows 为 `%USERPROFILE%\.agent-reach\browser\`），与 Agent Reach 无缝兼容，无需装 `agent-reach` 也可独立使用。
   - **自动防代理拦截**：本地 CDP 与 MCP 通信绕过 Clash/Surge/v2ray 系统代理并强制注入 `NO_PROXY=localhost,127.0.0.1,::1`。
   - **冲突/失效 Cookie 自动清理（「清旧重登」）**：检测重复同名凭证或 `NEED_LOGIN` 失效状态，重登前自动清理旧站点 Cookie。
2. **深度集成 MediaCrawler（7 大平台开箱即用）**
   - 内置 `mediacrawler/`（已预置 CDP 9225 复用、`wait_until="domcontentloaded"` 60s 防卡死、安全低频 4s 间隔、风控事件上报、`rednote.com` / `xiaohongshu.com` 自动识别）。
   - 支持 **小红书 (`xhs`) / 抖音 (`dy`) / 快手 (`ks`) / B站 (`bili`) / 微博 (`wb`) / 百度贴吧 (`tieba`) / 知乎 (`zhihu`)** 的 `search` / `detail` / `creator` 抓取与评论采集。
   - **全链路风控保护**：串行队列防撞车、同平台 10 秒强制冷却、平台级熔断器（`NEED_LOGIN` 立即熔断、限流冷却、超时指数退避 15s→300s）、24h 风控灯可视化监控、平台独立总开关。
3. **原生跨平台 MCP（重点强化 Windows 体验）**
   - **Stdio MCP 直连模式 (`bin/mcp-stdio.js`)**：AI 客户端直接拉起 `node bin/mcp-stdio.js`，**无需提前启动后台服务**；Windows 下全程 `windowsHide: true`（无黑窗闪烁）、强制 `PYTHONUTF8=1` 防中文乱码、CRLF/BOM 安全、进程退出自动 `taskkill /T /F` 清理子进程树。
   - **Streamable HTTP MCP (`POST /mcp`)**：启动 `npm start` 后即同时开启 Web 面板和标准 HTTP MCP（支持可选 Bearer Token 鉴权）。
4. **精美独立 Web 控制台 (`http://127.0.0.1:18787`)**
   - 19 平台状态看板（含矢量图标、Session 剩余有效期、24h 风控灯、一键扫码/校验/退出/开关）。
   - 内置 **Windows / macOS / HTTP MCP 配置生成器**（自动转义反斜杠，一键复制 JSON）。
   - 内置 **MediaCrawler 在线抓取测试面板**与实时任务结果预览。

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

## MCP 工具列表 (9 Tools)

| 工具名 | 说明 |
|---|---|
| `media_status` | 查看 19 个平台的登录状态、Cookie 剩余有效期、重复凭证警告、24h 风控灯、熔断器与共享浏览器状态 |
| `media_crawl` | 运行 MediaCrawler 抓取 `xhs`/`dy`/`ks`/`bili`/`wb`/`tieba`/`zhihu`（支持 `search`/`detail`/`creator`、`max_notes`、`get_comment`、`sort_type`、`xhs_international`、同步返回或异步 `jobId`） |
| `media_crawl_status` | 查询异步抓取任务进度并直接返回解析后的 `contents`（帖子/视频）与 `comments`（评论）JSON |
| `media_login_browser` | 打开 9225 共享浏览器并直达指定平台登录页（自动清理失效/冲突旧 Cookie） |
| `media_check_platform` | 从共享浏览器同步最新 Cookie 并校验平台登录凭证是否有效 |
| `media_platform_toggle` | 开启或关闭指定平台开关（关闭后 AI 无法调用该平台） |
| `media_browser_control` | 控制 9225 共享浏览器：`status` / `start` / `sync_cookies` / `stop` |
| `media_reach_search` | 若本机安装了 Agent Reach CLI，快速检索 X/Reddit/V2EX/GitHub/YouTube/BOSS直聘/雪球等 |
| `media_reset_circuit` | 手动重置指定平台或全部平台的熔断器 |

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
