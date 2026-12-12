#!/usr/bin/env node
'use strict';

/**
 * 把 Hermes 的浏览器配置改成「有头 + 固定 profile」。
 *
 * 背景：super-butler 的本机 CLI 任务走 Hermes，`browser_exec` 默认无头且用一次性
 * profile——任务里写「打开 web whatsapp 等主人扫码」时窗口不可见、二维码没人能扫，
 * 登录态也留不到下一个任务（task_hpc6t4pv 事故）。
 *
 * 这个脚本在设备代理/CLI 的普通权限下修改 `%LOCALAPPDATA%\\hermes\\config.yaml`：
 *   browser:
 *     headed: true
 *     user_data_dir: C:/Users/<user>/.hermes/browser-profile
 *
 * 只做文本级的最小改动（保留注释、顺序、CRLF），改前自动备份
 * `config.yaml.bak-<时间戳>`，重复运行是幂等的。
 *
 * 用法：
 *   node scripts/patch-hermes-browser-config.js            # 直接修改
 *   node scripts/patch-hermes-browser-config.js --dry-run  # 只打印将要做的改动
 *   HERMES_CONFIG=/path/to/config.yaml node scripts/...    # 指定配置文件
 *   HERMES_BROWSER_PROFILE=/path/to/profile node scripts/... # 指定固定 profile
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function defaultProfileDir() {
  if (process.env.HERMES_BROWSER_PROFILE) return process.env.HERMES_BROWSER_PROFILE;
  return path.join(os.homedir(), '.hermes', 'browser-profile');
}

function findConfigPath() {
  if (process.env.HERMES_CONFIG) return process.env.HERMES_CONFIG;
  const home = os.homedir();
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'hermes', 'config.yaml') : '',
    path.join(home, '.hermes', 'config.yaml'),
    path.join(home, '.config', 'hermes', 'config.yaml'),
  ].filter(Boolean);
  return candidates.find((file) => fs.existsSync(file)) || candidates[0];
}

function splitLines(text) {
  return String(text).replace(/\r\n/g, '\n').split('\n');
}

function indentOf(line) {
  return (line.match(/^(\s*)/) || ['', ''])[1].length;
}

function keyOf(line) {
  const m = /^\s*([A-Za-z0-9_.-]+)\s*:/.exec(line);
  return m ? m[1] : null;
}

/** 找到顶层 `browser:` 段的范围：[start, end)。end 是下一个顶格键的行号。 */
function findBrowserBlock(lines) {
  const start = lines.findIndex((line) => /^browser\s*:\s*(?:#.*)?$/.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (!line.trim()) { end += 1; continue; }
    if (indentOf(line) === 0 && keyOf(line)) break;
    end += 1;
  }
  return { start, end };
}

/** 在 [start, end) 里找某个二级键的行号；没有返回 -1。 */
function findChildKey(lines, block, key) {
  for (let i = block.start + 1; i < block.end; i += 1) {
    if (keyOf(lines[i]) === key && indentOf(lines[i]) > 0) return i;
  }
  return -1;
}

function applyConfig(lines, profileDir) {
  const changes = [];
  let block = findBrowserBlock(lines);
  if (!block) {
    // 整个 browser 段都不存在：追加到文件末尾。
    const tail = lines.length && lines[lines.length - 1] === '' ? [] : [''];
    lines.push(...tail, 'browser:', '  headed: true', `  user_data_dir: ${profileDir}`);
    changes.push('新增 browser 段（headed: true + user_data_dir）');
    return changes;
  }

  const headedLine = findChildKey(lines, block, 'headed');
  if (headedLine < 0) {
    lines.splice(block.start + 1, 0, '  headed: true');
    changes.push('新增 browser.headed: true');
  } else {
    const current = lines[headedLine].split(':').slice(1).join(':').trim();
    if (!/^true$/i.test(current)) {
      lines[headedLine] = '  headed: true';
      changes.push(`browser.headed: ${current || '(空)'} → true`);
    }
  }

  block = findBrowserBlock(lines); // 行号可能已变化
  const profileLine = findChildKey(lines, block, 'user_data_dir');
  if (profileLine < 0) {
    lines.splice(block.start + 1, 0, `  user_data_dir: ${profileDir}`);
    changes.push(`新增 browser.user_data_dir: ${profileDir}`);
  } else {
    const current = lines[profileLine].split(':').slice(1).join(':').trim().replace(/^["']|["']$/g, '');
    if (!current) {
      lines[profileLine] = `  user_data_dir: ${profileDir}`;
      changes.push(`browser.user_data_dir 为空 → ${profileDir}`);
    }
  }
  return changes;
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const configPath = findConfigPath();
  if (!fs.existsSync(configPath)) {
    console.error(`找不到 Hermes 配置文件：${configPath}`);
    process.exit(2);
  }
  const original = fs.readFileSync(configPath, 'utf8');
  const lines = splitLines(original);
  const profileDir = defaultProfileDir().replace(/\\/g, '/');
  const changes = applyConfig(lines, profileDir);

  if (!changes.length) {
    console.log(`已是「有头 + 固定 profile」配置，无需修改：${configPath}`);
    return;
  }
  if (dryRun) {
    console.log(`将修改 ${configPath}（--dry-run，未落盘）：`);
    for (const change of changes) console.log(`  - ${change}`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${configPath}.bak-${stamp}`;
  fs.copyFileSync(configPath, backup);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(configPath, lines.join('\r\n'), 'utf8');
  console.log(`已更新 ${configPath}（备份：${backup}）`);
  for (const change of changes) console.log(`  - ${change}`);
  console.log(`固定浏览器 profile：${profileDir}`);
  console.log('Hermes 每次启动都会重新读取配置；下一次 browser_exec 会打开可见窗口并复用这个 profile 的登录态。');
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { defaultProfileDir, findConfigPath, findBrowserBlock, findChildKey, applyConfig };
