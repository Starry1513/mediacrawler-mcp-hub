#Requires -Version 5.1
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$McDir = Join-Path $RootDir "mediacrawler"

Write-Host "=== MediaCrawler MCP Hub · Windows Setup ===" -ForegroundColor Cyan

# 1. Check Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host "ERROR: Node.js (>= 18) not found. Please install from https://nodejs.org/" -ForegroundColor Red
    exit 1
}
Write-Host ("OK Node.js: " + (& node -v)) -ForegroundColor Green

# 2. Check / Install uv
$uvCmd = Get-Command uv -ErrorAction SilentlyContinue
if (-not $uvCmd) {
    Write-Host "Installing uv package manager..." -ForegroundColor Yellow
    powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
    $env:Path = "$env:USERPROFILE\.local\bin;$env:USERPROFILE\.cargo\bin;$env:Path"
}
Write-Host ("OK uv: " + (& uv --version)) -ForegroundColor Green

# 3. Sync MediaCrawler Python venv
Write-Host "Installing MediaCrawler Python dependencies (.venv)..." -ForegroundColor Yellow
Push-Location $McDir
try {
    & uv sync
    Write-Host "Ensuring Playwright Chromium runtime..." -ForegroundColor Yellow
    & uv run playwright install chromium
} finally {
    Pop-Location
}

# 4. Run diagnostics & print Windows MCP JSON
Push-Location $RootDir
try {
    Write-Host ""
    Write-Host "Environment Check:" -ForegroundColor Cyan
    & node bin\cli.js check

    Write-Host ""
    Write-Host "=== Ready-to-paste Windows MCP Config (Claude Desktop / Cursor / Antigravity / Windsurf) ===" -ForegroundColor Green
    & node bin\cli.js mcp-config windows

    Write-Host ""
    Write-Host "Start Web Media Login Hub:" -ForegroundColor Cyan
    Write-Host "  npm start   (or double-click scripts\start.bat)" -ForegroundColor White
} finally {
    Pop-Location
}
