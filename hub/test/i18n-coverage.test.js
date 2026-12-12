'use strict';

/**
 * i18n 完整性回归：切到英文后，所有系统 UI 文案都必须有英文，任务内容除外。
 *
 * 背景（用户反馈）：设置里切到 English 后，任务页的「全部展开/全部收起」等按钮仍是中文。
 * i18n.js 用「中文原文 → English」精确短语表 + 少量正则做运行时本地化；
 * 任何新增界面文案如果没进 PHRASES/PATTERNS，就会在英文模式下保留中文。
 *
 * 本测试：
 * 1. 直接加载 hub/web/assets/i18n.js（vm 沙箱），复用真实 PHRASES/PATTERNS；
 * 2. 扫描 index.html 的全部中文文本节点与 title/placeholder/aria-label/alt；
 * 3. 断言每条都能翻译成非中文英文（语言名「简体中文/English」白名单）；
 * 4. 抽查 app.js 动态渲染的常用界面文案与带数字的模式。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (relPath) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');

function loadI18n() {
  const sandbox = { window: {} };
  vm.runInNewContext(read('hub/web/assets/i18n.js'), sandbox, { filename: 'i18n.js' });
  return sandbox.window.ButlerI18n;
}

const I18N = loadI18n();
const HAS_CHINESE = /[\u4e00-\u9fff]/;
// 语言名按惯例保留各自原生写法（English 界面里显示 English / 简体中文）。
const ALLOW_ZH = new Set(['简体中文', 'English']);

function normalize(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function translate(value) {
  const key = normalize(value);
  if (!key) return null;
  const table = I18N._phrases.en;
  if (Object.prototype.hasOwnProperty.call(table, key)) return table[key];
  for (const [re, replacement] of I18N._patterns) {
    if (re.test(key)) return key.replace(re, replacement);
  }
  return null;
}

function chineseTextInHtml(html) {
  const found = new Set();
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n');
  for (const line of stripped.split('\n')) {
    const text = line.trim();
    if (text && HAS_CHINESE.test(text)) found.add(text);
  }
  const attrRe = /\b(title|placeholder|aria-label|alt)\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = attrRe.exec(html))) {
    const value = match[2].trim();
    if (value && HAS_CHINESE.test(value)) found.add(value);
  }
  return [...found];
}

test('英文模式下 index.html 的静态界面文案都能翻译（不残留中文）', () => {
  const missing = [];
  for (const value of chineseTextInHtml(read('hub/web/index.html'))) {
    if (ALLOW_ZH.has(value)) continue;
    const translated = translate(value);
    if (translated === null || HAS_CHINESE.test(translated)) missing.push(value);
  }
  assert.deepEqual(missing, [], `以下界面文案缺少英文翻译：\n${missing.join('\n')}`);
});

test('app.js 动态文案与数字模式在英文模式下可翻译', () => {
  const cases = [
    ['全部展开', 'Expand all'],
    ['全部收起', 'Collapse all'],
    ['清空失败任务', 'Clear failed tasks'],
    ['网络与网页服务', 'Network & web services'],
    ['查看完整内容', 'View full content'],
    ['等你决定', 'Awaiting your decision'],
    ['立即思考', 'Think now'],
    ['自主策略', 'Autonomy policy'],
    ['任务提示音', 'Task sounds'],
    ['母机自动申报（只读）', 'Auto-reported by the main machine (read-only)'],
    ['固定工作机（硬性，可选）', 'Pinned machine (hard, optional)'],
    ['还没有长期目标。先在「目标」页创建一个。', null],
    ['3 个任务', '3 task(s)'],
    ['50 个任务 · 进行中 0', '50 tasks · 0 active'],
    ['最近 5 条', 'Last 5'],
    ['每 30 分钟', 'Every 30m'],
    ['请求失败（HTTP 500）', 'Request failed (HTTP 500)'],
    ['查看设备 Mainframe 的详情', 'View details for Mainframe'],
    ['局域网内用 192.168.1.10 访问', 'Use 192.168.1.10 on your LAN'],
    ['失败 3', '3 failed'],
    ['进行中 1', '1 active'],
    ['共 5 个', '5 total'],
    ['· 2 台', '· 2 device(s)'],
    ['技能 python', 'Skill: python'],
    ['标签 main', 'Tag: main'],
    ['第 2 步', 'Step 2'],
    ['缺少 python, adb', 'Missing python, adb'],
    ['子任务2/3', 'Subtasks 2/3'],
  ];
  const bad = [];
  for (const [source, expected] of cases) {
    const translated = translate(source);
    if (translated === null || HAS_CHINESE.test(translated)) bad.push(`${source} -> ${translated}`);
    if (expected !== null && translated !== expected) bad.push(`${source} -> ${translated} (expected ${expected})`);
  }
  assert.deepEqual(bad, [], `以下动态文案翻译不符合预期：\n${bad.join('\n')}`);
});

test('app.js 中 tr()/I18N.t() 使用的 key 都有英文词条', () => {
  const app = read('hub/web/assets/app.js');
  const keys = new Set();
  const re = /\b(?:tr|I18N\.t)\(\s*'([A-Za-z0-9_.]+)'/g;
  let match;
  while ((match = re.exec(app))) keys.add(match[1]);
  assert.ok(keys.size > 50, '应能扫到足够多的 key');
  const en = I18N._messages.en;
  const zh = I18N._messages['zh-CN'];
  const missing = [];
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(en, key)) continue;
    // 英文表缺失但中文表存在 → 英文模式下会回退成中文，属于漏翻。
    if (Object.prototype.hasOwnProperty.call(zh, key)) missing.push(key);
  }
  assert.deepEqual(missing, [], `以下 key 缺少英文词条（会回退中文）：\n${missing.join('\n')}`);
});

test('任务内容区不在翻译范围（保留用户原文）', () => {
  const source = read('hub/web/assets/i18n.js');
  const skip = source.match(/const SKIP_SELECTOR =\s*([\s\S]*?);/);
  assert.ok(skip, '应存在 SKIP_SELECTOR');
  for (const selector of ['.task-instruction', '.task-output', '.instruction-text', 'textarea', 'code', 'pre']) {
    assert.ok(skip[1].includes(selector), `SKIP_SELECTOR 应包含 ${selector}`);
  }
});
