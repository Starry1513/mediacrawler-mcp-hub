@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0.."
set "NO_PROXY=localhost,127.0.0.1,::1"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
echo Starting MediaCrawler MCP Hub (Web Dashboard + Streamable HTTP MCP)...
node server.js --open %*
pause
