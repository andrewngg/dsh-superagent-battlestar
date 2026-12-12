'use strict';

/**
 * 端口 → 应用 → 目录 登记表 + 目标守卫（方案 3）。
 *
 * 目的：长期目标的跟进任务经常「检查 8090」，却被派到 8000 的另一个项目上执行，
 * 或者目标地址已经换人（端口被别的应用占用）也照跑不误。这里维护一张可编辑的
 * 登记表，并在生成跟进任务前做一次同步探测：
 *  - 端口/URL 归属哪个应用、源码目录在哪
 *  - 目标 URL 是否可达、响应里是否包含期望标记（确认「这个端口还是这个应用」）
 *  - 目标绑定目录与登记表目录是否一致（不一致 = 目标漂移，告警）
 *
 * 登记表默认值写在代码里，可用 `hub/data/system-map.json` 覆盖/追加：
 *   [{ "port": 8090, "url": "...", "app": "...", "workspace": "C:\\\\...", "marker": "...", "note": "..." }]
 * 同端口条目覆盖默认值；`"remove": true` 表示删除该端口的默认条目。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MAP_FILE = path.resolve(__dirname, '..', 'data', 'system-map.json');
// 仓库内目录按相对位置推导；仓库外目录按用户主目录推导，避免在代码里写死本机绝对路径。
const HUB_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(HUB_DIR, '..');
const USER_DOCUMENTS = path.join(os.homedir(), 'Documents');

const DEFAULT_ENTRIES = [
  {
    port: 8090,
    url: 'http://127.0.0.1:8090/',
    app: '反腐采购风险看板（mys 仪表盘）',
    workspace: path.join(REPO_ROOT, 'worker-workspace', 'mys'),
    marker: '/static/opening/app.js',
    note: 'opening 动画 + 四语言切换已集成在此应用；端口 8090 就是交付目标。',
  },
  {
    port: 7317,
    url: 'http://127.0.0.1:7317/',
    app: 'BattleStar Hub',
    workspace: HUB_DIR,
    marker: '',
    note: 'Hub 服务本身（目标调度/任务编排）。',
  },
  {
    port: 8000,
    url: 'http://127.0.0.1:8000/',
    app: 'ai-corruption（仅 opening 素材来源）',
    workspace: path.join(USER_DOCUMENTS, 'ai-corruption'),
    marker: '',
    note: '只提供 opening 素材；不得作为 8090 目标的检查/修改/重启对象。',
  },
];

function readMapFile() {
  try {
    const raw = fs.readFileSync(MAP_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.entries)) return parsed.entries;
    return null;
  } catch {
    return null;
  }
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const port = Number(entry.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    port,
    url: typeof entry.url === 'string' ? entry.url.trim() : '',
    app: typeof entry.app === 'string' ? entry.app.trim() : '',
    workspace: typeof entry.workspace === 'string' ? entry.workspace.trim() : '',
    marker: typeof entry.marker === 'string' ? entry.marker.trim() : '',
    note: typeof entry.note === 'string' ? entry.note.trim() : '',
  };
}

/** 读取合并后的登记表（代码默认值 + 数据文件覆盖）。 */
function list() {
  const byPort = new Map();
  for (const entry of DEFAULT_ENTRIES) {
    const normalized = normalizeEntry(entry);
    if (normalized) byPort.set(normalized.port, normalized);
  }
  const fileEntries = readMapFile();
  if (Array.isArray(fileEntries)) {
    for (const raw of fileEntries) {
      if (!raw || typeof raw !== 'object') continue;
      const port = Number(raw.port);
      if (!Number.isInteger(port)) continue;
      if (raw.remove === true) {
        byPort.delete(port);
        continue;
      }
      const normalized = normalizeEntry(raw);
      if (normalized) byPort.set(normalized.port, normalized);
    }
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

function portOfUrl(url) {
  try {
    const parsed = new URL(String(url));
    if (parsed.port) return Number(parsed.port);
    if (parsed.protocol === 'https:') return 443;
    if (parsed.protocol === 'http:') return 80;
    return null;
  } catch {
    return null;
  }
}

/** 按 URL 或端口查登记表条目。 */
function lookup({ url = '', port = null } = {}) {
  const targetPort = Number.isInteger(port) ? port : portOfUrl(url);
  if (!Number.isInteger(targetPort)) return null;
  return list().find((entry) => entry.port === targetPort) || null;
}

function normalizedPath(value) {
  return String(value || '').trim().replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** 目录 A 是否在目录 B 之内（或相等）。 */
function pathWithin(child, parent) {
  const a = normalizedPath(child);
  const b = normalizedPath(parent);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}\\`);
}

/**
 * 同步探测目标（Hub 自身不依赖 fetch 的异步生命周期，保证 requestGoalCheck 仍是同步 API）。
 * 用系统 curl：Windows 10+ 自带 C:\Windows\system32\curl.exe。
 * @param {{url:string, marker?:string}} target
 * @param {{timeoutSec?:number}} [options]
 */
function probeSync(target, { timeoutSec = 3 } = {}) {
  const url = target && typeof target.url === 'string' ? target.url.trim() : '';
  const marker = target && typeof target.marker === 'string' ? target.marker : '';
  const started = Date.now();
  if (!url) {
    return { ok: false, httpStatus: null, markerOk: false, elapsedMs: 0, error: '目标未填 URL' };
  }
  const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const result = spawnSync(
    curl,
    ['-sS', '--max-time', String(timeoutSec), '-o', '-', '-w', '\n%{http_code}', url],
    {
      encoding: 'utf8',
      timeout: (timeoutSec + 2) * 1000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    },
  );
  const elapsedMs = Date.now() - started;
  if (result.error) {
    return {
      ok: false,
      httpStatus: null,
      markerOk: false,
      elapsedMs,
      error: `探测命令失败：${result.error.code || result.error.message}`,
    };
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const splitAt = stdout.lastIndexOf('\n');
  const body = splitAt >= 0 ? stdout.slice(0, splitAt) : '';
  const statusText = splitAt >= 0 ? stdout.slice(splitAt + 1).trim() : '';
  const httpStatus = /^\d{3}$/.test(statusText) ? Number(statusText) : null;
  const markerOk = marker ? body.includes(marker) : null;
  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
  const ok = Boolean(httpStatus && httpStatus >= 200 && httpStatus < 400 && (marker ? markerOk : true));
  return {
    ok,
    httpStatus,
    markerOk,
    elapsedMs,
    error: ok ? '' : (stderr || (httpStatus ? `HTTP ${httpStatus}` : '无 HTTP 状态码')),
  };
}

/**
 * 生成目标守卫结果（写进 goal.targetHealth，并注入检查任务指令）。
 * @param {object|null} target
 * @returns {object|null}
 */
function evaluateGuard(target) {
  if (!target || !target.url) return null;
  const mapping = lookup({ url: target.url, port: target.port });
  const probe = probeSync(target);
  const markerChecked = Boolean(target.marker);
  const drift = [];
  let mappingOk = true;
  if (mapping) {
    if (target.workspace && mapping.workspace
      && !pathWithin(target.workspace, mapping.workspace)
      && !pathWithin(mapping.workspace, target.workspace)) {
      mappingOk = false;
      drift.push(`目标绑定目录 ${target.workspace} 与登记表中 ${mapping.port} 的目录 ${mapping.workspace} 不一致。`);
    }
    if (target.app && mapping.app && !mapping.app.includes(target.app) && !target.app.includes(mapping.app)) {
      mappingOk = false;
      drift.push(`目标绑定应用“${target.app}”与登记表中 ${mapping.port} 的应用“${mapping.app}”不一致。`);
    }
  }
  return {
    checked: true,
    at: new Date().toISOString(),
    ok: Boolean(probe.ok && mappingOk),
    markerChecked,
    probe,
    mapping: mapping
      ? { port: mapping.port, app: mapping.app, workspace: mapping.workspace, note: mapping.note }
      : null,
    mappingOk,
    drift,
    error: probe.ok ? (mappingOk ? '' : drift.join('；')) : probe.error,
  };
}

module.exports = {
  MAP_FILE,
  DEFAULT_ENTRIES,
  list,
  lookup,
  portOfUrl,
  probeSync,
  evaluateGuard,
  pathWithin,
};
