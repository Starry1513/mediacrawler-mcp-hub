#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MC_DIR="$ROOT_DIR/mediacrawler"

echo "=== MediaCrawler MCP Hub · macOS / Linux Setup ==="

if ! command -v node >/dev/null 2>&1; then
  echo "❌ 未检测到 Node.js (>= 18)，请先安装：https://nodejs.org/"
  exit 1
fi
echo "✓ Node.js: $(node -v)"

if ! command -v uv >/dev/null 2>&1; then
  echo "⏳ 未检测到 uv，正在安装 uv..."
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="$HOME/.local/bin:$PATH"
fi
echo "✓ uv: $(uv --version)"

echo "⏳ 正在安装 MediaCrawler Python 依赖 (.venv)..."
cd "$MC_DIR"
uv sync

echo "⏳ 检查 Playwright 依赖..."
uv run playwright install chromium || true

cd "$ROOT_DIR"
echo ""
echo "✅ 安装完成！环境检测结果："
node bin/cli.js check

echo ""
echo "📋 复制下方 JSON 到你的 AI 客户端（Claude Desktop / Cursor / Antigravity / Windsurf）："
node bin/cli.js mcp-config macos
echo ""
echo "🚀 启动 Web 媒体登录中枢："
echo "   npm start"
