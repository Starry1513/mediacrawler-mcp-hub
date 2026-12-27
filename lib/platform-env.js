'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const HOME = os.homedir();
const ROOT_DIR = path.resolve(__dirname, '..');

function getSessionHome() {
  return path.resolve(process.env.MEDIA_HUB_HOME || path.join(HOME, '.agent-reach'));
}

function getDataDir() {
  return path.resolve(process.env.MEDIA_HUB_DATA_DIR || path.join(ROOT_DIR, 'data'));
}

function getMediaCrawlerDir() {
  if (process.env.MEDIACRAWLER_DIR) return path.resolve(process.env.MEDIACRAWLER_DIR);
  return path.join(ROOT_DIR, 'mediacrawler');
}

function getCdpPort() {
  const n = Number(process.env.MEDIA_HUB_CDP_PORT || process.env.MC_CDP_DEBUG_PORT || 9225);
  return Number.isFinite(n) && n > 0 && n < 65536 ? Math.floor(n) : 9225;
}

function buildExtraPaths() {
  if (IS_WIN) {
    const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
    return [
      path.join(HOME, '.local', 'bin'),
      path.join(HOME, '.cargo', 'bin'),
      path.join(localAppData, 'Programs', 'Python', 'Launcher'),
      path.join(appData, 'Python', 'Scripts'),
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
    ].filter(Boolean);
  }
  return [
    path.join(HOME, '.local', 'bin'),
    path.join(HOME, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
}

function buildSubprocessEnv(extra = {}) {
  const extraPath = buildExtraPaths().join(path.delimiter);
  const mergedPath = extraPath + (process.env.PATH ? path.delimiter + process.env.PATH : '');
  const base = Object.assign({}, process.env, {
    PATH: mergedPath,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  });
  return Object.assign(base, extra);
}

function isExecutableFile(p) {
  try {
    return !!p && fs.existsSync(p) && fs.statSync(p).isFile();
  } catch (e) {
    return false;
  }
}

function findInPath(names) {
  const list = Array.isArray(names) ? names : [names];
  const dirs = buildExtraPaths().concat(String(process.env.PATH || '').split(path.delimiter));
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of list) {
      for (const ext of exts) {
        const candidate = name.endsWith(ext) ? path.join(dir, name) : path.join(dir, name + ext);
        if (isExecutableFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findAgentReachBinary() {
  if (process.env.AGENT_REACH_BIN && isExecutableFile(process.env.AGENT_REACH_BIN)) {
    return process.env.AGENT_REACH_BIN;
  }
  const candidates = IS_WIN
    ? [
        path.join(HOME, '.local', 'bin', 'agent-reach.exe'),
        path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'uv', 'tools', 'agent-reach', 'Scripts', 'agent-reach.exe'),
        path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'uv', 'tools', 'agent-reach', 'Scripts', 'agent-reach.exe'),
      ]
    : [
        path.join(HOME, '.local', 'bin', 'agent-reach'),
        '/opt/homebrew/bin/agent-reach',
        '/usr/local/bin/agent-reach',
      ];
  for (const p of candidates) {
    if (isExecutableFile(p)) return p;
  }
  return findInPath(IS_WIN ? ['agent-reach.exe', 'agent-reach'] : ['agent-reach']);
}

function findAgentReachPython() {
  const candidates = IS_WIN
    ? [
        path.join(HOME, '.local', 'share', 'uv', 'tools', 'agent-reach', 'Scripts', 'python.exe'),
        path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'uv', 'tools', 'agent-reach', 'Scripts', 'python.exe'),
        path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'uv', 'tools', 'agent-reach', 'Scripts', 'python.exe'),
      ]
    : [
        path.join(HOME, '.local', 'share', 'uv', 'tools', 'agent-reach', 'bin', 'python'),
        path.join(HOME, '.local', 'share', 'uv', 'tools', 'agent-reach', 'bin', 'python3'),
      ];
  for (const p of candidates) {
    if (isExecutableFile(p)) return p;
  }
  return null;
}

function findBiliCliPython(sessionHome = getSessionHome()) {
  const rel = IS_WIN
    ? path.join('tools', 'bili-cli', 'venv', 'Scripts', 'python.exe')
    : path.join('tools', 'bili-cli', 'venv', 'bin', 'python');
  const full = path.join(sessionHome, rel);
  return isExecutableFile(full) ? full : null;
}

function findUvBinary() {
  if (process.env.UV_BIN && isExecutableFile(process.env.UV_BIN)) return process.env.UV_BIN;
  return findInPath(IS_WIN ? ['uv.exe', 'uv'] : ['uv']);
}

function resolveMediaCrawlerRunner(mcDir = getMediaCrawlerDir()) {
  // 1. Explicit env override
  if (process.env.MEDIACRAWLER_PYTHON && isExecutableFile(process.env.MEDIACRAWLER_PYTHON)) {
    return {
      cmd: process.env.MEDIACRAWLER_PYTHON,
      prefixArgs: ['main.py'],
      kind: 'env-python',
      available: true,
    };
  }
  // 2. Local .venv inside mediacrawler/ (fastest, zero uv resolution overhead, works offline & on Windows)
  const venvPy = IS_WIN
    ? path.join(mcDir, '.venv', 'Scripts', 'python.exe')
    : path.join(mcDir, '.venv', 'bin', 'python');
  if (isExecutableFile(venvPy)) {
    return {
      cmd: venvPy,
      prefixArgs: ['main.py'],
      kind: 'venv-python',
      available: true,
    };
  }
  // 3. Fallback to uv run main.py
  const uvBin = findUvBinary();
  if (uvBin) {
    return {
      cmd: uvBin,
      prefixArgs: ['run', 'main.py'],
      kind: 'uv',
      available: true,
    };
  }
  // 4. Fallback to system python
  const sysPy = findInPath(IS_WIN ? ['python.exe', 'python3.exe'] : ['python3', 'python']);
  if (sysPy) {
    return {
      cmd: sysPy,
      prefixArgs: ['main.py'],
      kind: 'system-python',
      available: true,
    };
  }
  return {
    cmd: IS_WIN ? 'python.exe' : 'python3',
    prefixArgs: ['main.py'],
    kind: 'missing',
    available: false,
  };
}

function detectBrowserExecutables(sessionHome = getSessionHome()) {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.env.MEDIA_HUB_BROWSER_BIN) candidates.push(process.env.MEDIA_HUB_BROWSER_BIN);

  // Prefer Agent Reach's CloakBrowser/Chromium executable if present so profiles stay binary-compatible
  try {
    const stateFile = path.join(sessionHome, 'browser', 'state.json');
    if (fs.existsSync(stateFile)) {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (st && st.executable) candidates.push(st.executable);
    }
  } catch (e) {}

  if (IS_WIN) {
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(local, 'Chromium', 'Application', 'chrome.exe')
    );
  } else if (IS_MAC) {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable'
    );
  }

  const seen = new Set();
  const found = [];
  for (const p of candidates) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    if (isExecutableFile(p)) found.push(p);
  }
  return found;
}

// Active child process tracking for clean shutdown without orphan processes
const ACTIVE_CHILDREN = new Set();

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (IS_WIN) {
    try {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => {});
    } catch (e) {}
    try { child.kill(); } catch (e) {}
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch (e) {
    try { child.kill('SIGTERM'); } catch (e2) {}
  }
  setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (e) {
      try { child.kill('SIGKILL'); } catch (e2) {}
    }
  }, 1500).unref();
}

function cleanupAllChildren() {
  for (const child of ACTIVE_CHILDREN) killProcessTree(child);
  ACTIVE_CHILDREN.clear();
}

process.once('exit', cleanupAllChildren);

function spawnManaged(cmd, args, opts = {}) {
  const spawnOpts = Object.assign({
    detached: !IS_WIN,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }, opts);
  // On Windows, .cmd/.bat wrappers require shell:true, while .exe works cleanly without shell
  if (IS_WIN && /\.(cmd|bat)$/i.test(String(cmd || '')) && spawnOpts.shell === undefined) {
    spawnOpts.shell = true;
  }
  const child = spawn(cmd, args, spawnOpts);
  ACTIVE_CHILDREN.add(child);
  const remove = () => ACTIVE_CHILDREN.delete(child);
  child.once('close', remove);
  child.once('error', remove);
  return child;
}

function formatMcpPathForOs(filePath, targetOs) {
  if (targetOs === 'windows') {
    return String(filePath).replace(/\//g, '\\');
  }
  return String(filePath).replace(/\\/g, '/');
}

module.exports = {
  IS_WIN,
  IS_MAC,
  HOME,
  ROOT_DIR,
  getSessionHome,
  getDataDir,
  getMediaCrawlerDir,
  getCdpPort,
  buildExtraPaths,
  buildSubprocessEnv,
  isExecutableFile,
  findInPath,
  findAgentReachBinary,
  findAgentReachPython,
  findBiliCliPython,
  findUvBinary,
  resolveMediaCrawlerRunner,
  detectBrowserExecutables,
  ACTIVE_CHILDREN,
  killProcessTree,
  cleanupAllChildren,
  spawnManaged,
  formatMcpPathForOs,
};
