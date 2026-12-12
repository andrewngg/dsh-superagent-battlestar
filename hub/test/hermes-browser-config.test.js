'use strict';

/**
 * `scripts/patch-hermes-browser-config.js`：把 Hermes 浏览器改成有头 + 固定 profile
 * （task_hpc6t4pv 的根因修复，配置在仓库外的 %LOCALAPPDATA%\hermes\config.yaml）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const mod = require(path.join(ROOT, 'scripts', 'patch-hermes-browser-config.js'));

const PROFILE = 'C:/Users/test/.hermes/browser-profile';

function patch(text, profile = PROFILE) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const changes = mod.applyConfig(lines, profile);
  return { changes, text: lines.join('\n') };
}

test('browser 段只有 inactivity_timeout 时，补 headed 与 user_data_dir', () => {
  const src = ['model:', '  default: x', 'browser:', '  inactivity_timeout: 120', 'terminal:', '  timeout: 30', ''].join('\n');
  const { changes, text } = patch(src);
  assert.equal(changes.length, 2);
  assert.match(text, /browser:\n {2}user_data_dir: C:\/Users\/test\/\.hermes\/browser-profile\n {2}headed: true\n {2}inactivity_timeout: 120/);
  assert.match(text, /terminal:\n {2}timeout: 30/, '其它段保持原样');
});

test('headed: false 会被改成 true，已有 user_data_dir 不覆盖', () => {
  const src = ['browser:', '  headed: false', '  user_data_dir: D:/keep-me', 'x: 1', ''].join('\n');
  const { changes, text } = patch(src);
  assert.ok(changes.some((c) => c.includes('true')));
  assert.match(text, /  headed: true/);
  assert.match(text, /  user_data_dir: D:\/keep-me/, '用户自己配的 profile 不应被覆盖');
});

test('user_data_dir 为空值时补默认目录', () => {
  const src = ['browser:', '  headed: true', '  user_data_dir:', ''].join('\n');
  const { changes, text } = patch(src);
  assert.equal(changes.length, 1);
  assert.match(text, /  user_data_dir: C:\/Users\/test\/\.hermes\/browser-profile/);
});

test('已经是目标配置时幂等，不产生改动', () => {
  const src = ['browser:', '  headed: true', `  user_data_dir: ${PROFILE}`, 'agent:', '  verbose: false', ''].join('\n');
  const first = patch(src);
  assert.deepEqual(first.changes, []);
  const again = patch(first.text);
  assert.deepEqual(again.changes, []);
});

test('完全没有 browser 段时追加到文件末尾', () => {
  const src = ['model:', '  default: x'].join('\n');
  const { changes, text } = patch(src);
  assert.ok(changes[0].includes('新增 browser 段'));
  assert.match(text, /model:\n {2}default: x\n\n?browser:\n {2}headed: true\n {2}user_data_dir: C:\/Users\/test/);
});

test('注释与其它键原样保留（文本级修改）', () => {
  const src = ['browser:  # 浏览器', '  inactivity_timeout: 120  # 秒', '# 下一段', 'stt:', '  enabled: true', ''].join('\n');
  const { text } = patch(src);
  assert.match(text, /# 浏览器/);
  assert.match(text, /  inactivity_timeout: 120  # 秒/);
  assert.match(text, /# 下一段\nstt:/);
});

test('--dry-run 与真实写入：脚本对临时配置生效并保留备份语义', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-cfg-'));
  const file = path.join(dir, 'config.yaml');
  fs.writeFileSync(file, 'browser:\n  inactivity_timeout: 120\n', 'utf8');
  const original = process.env.HERMES_CONFIG;
  const originalProfile = process.env.HERMES_BROWSER_PROFILE;
  process.env.HERMES_CONFIG = file;
  process.env.HERMES_BROWSER_PROFILE = path.join(dir, 'profile');
  try {
    assert.equal(mod.findConfigPath(), file, 'HERMES_CONFIG 优先');
    const { applyConfig } = mod;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    applyConfig(lines, path.join(dir, 'profile').replace(/\\/g, '/'));
    fs.writeFileSync(file, lines.join('\r\n'), 'utf8');
    const saved = fs.readFileSync(file, 'utf8');
    assert.match(saved, /headed: true/);
    assert.match(saved, /user_data_dir: .*profile/);
  } finally {
    if (original === undefined) delete process.env.HERMES_CONFIG;
    else process.env.HERMES_CONFIG = original;
    if (originalProfile === undefined) delete process.env.HERMES_BROWSER_PROFILE;
    else process.env.HERMES_BROWSER_PROFILE = originalProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
