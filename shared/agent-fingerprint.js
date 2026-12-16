'use strict';

/**
 * 设备代理代码指纹（worker 自检版本）。
 *
 * 根 package.json 的 version 长期都是 0.1.0，无法区分工作机上的 device-agent 新旧。
 * 这里对「决定执行行为」的代理源码做 sha256 指纹：
 *   - device-agent/agent.js
 *   - device-agent/cli-worker.js
 *   - device-agent/lib/**\/*.js
 *   - shared/*.js（不含 shared/test）
 *
 * 设备启动时把指纹放进 manifest 和每次心跳，Hub 用自己仓库的最新代码算同一个指纹，
 * 两边比较即可知道每台工作机的汇报/执行代理是不是最新版。
 * 只依赖源码字节，不依赖 git 历史，拷贝/覆盖部署即可生效。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FIXED_FILES = [
  'device-agent/agent.js',
  'device-agent/cli-worker.js',
];

function collectJsUnder(rootDir, relDir, out, skipDirs = []) {
  const absDir = path.join(rootDir, relDir);
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (skipDirs.includes(entry.name)) continue;
      collectJsUnder(rootDir, rel, out, skipDirs);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(rel);
    }
  }
}

/** 列出参与指纹的源码相对路径（按字典序）。 */
function collectAgentFiles(repoRoot) {
  const root = path.resolve(repoRoot);
  const files = [];
  for (const rel of FIXED_FILES) {
    try {
      if (fs.statSync(path.join(root, rel)).isFile()) files.push(rel);
    } catch {
      /* 缺失文件由指纹差异自然体现 */
    }
  }
  collectJsUnder(root, 'device-agent/lib', files);
  collectJsUnder(root, 'shared', files, ['test', 'tests']);
  return [...new Set(files)].sort();
}

/**
 * 计算代理代码指纹（64 位十六进制 sha256）。
 * @param {string} repoRoot 仓库根目录
 * @returns {string}
 */
function computeAgentFingerprint(repoRoot) {
  const root = path.resolve(repoRoot);
  const files = collectAgentFiles(root);
  const hash = crypto.createHash('sha256');
  for (const rel of files) {
    hash.update(rel);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(root, rel)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** 短指纹（用于界面展示/日志）。 */
function shortFingerprint(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? text.slice(0, 12) : '';
}

module.exports = { collectAgentFiles, computeAgentFingerprint, shortFingerprint };
