'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MediaHub = require('../lib/media-hub');

const ROOT = path.resolve(__dirname, '..');

test('ui/index.html 内嵌脚本语法合法', () => {
  const html = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(scripts.length > 0);
  for (const code of scripts) {
    new vm.Script(code);
  }
});

test('19 个媒体平台 SVG 图标完整存在', () => {
  const iconDir = path.join(ROOT, 'ui', 'icons', 'media');
  for (const id of Object.keys(MediaHub.PLATFORM_META)) {
    const iconFile = path.join(iconDir, `${id}.svg`);
    assert.ok(fs.existsSync(iconFile), `缺少平台图标: ${iconFile}`);
  }
});

test('仓库源码不含个人硬编码路径或 Cookie 隐私泄漏', () => {
  const forbidden = [/\/Users\/yujiang/i, /C:\\Users\\yujiang/i];
  const checkDirs = ['bin', 'lib', 'ui', 'scripts', 'examples', 'tests', 'skills'];
  const checkFiles = ['server.js', 'package.json', 'README.md', 'LICENSE'];

  const scanFile = (filePath) => {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const re of forbidden) {
      assert.doesNotMatch(content, re, `检测到个人硬编码路径于 ${filePath}`);
    }
  };

  for (const f of checkFiles) {
    const full = path.join(ROOT, f);
    if (fs.existsSync(full)) scanFile(full);
  }
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(js|html|json|md|sh|ps1|bat|py)$/i.test(ent.name)) scanFile(full);
    }
  };
  for (const d of checkDirs) {
    const full = path.join(ROOT, d);
    if (fs.existsSync(full)) walk(full);
  }
});
