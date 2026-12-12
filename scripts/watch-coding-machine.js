#!/usr/bin/env node
'use strict';

/**
 * 编码机实时监控：轮询 Hub 的 /api/snapshot，把编码机（codingRole）的健康度打印成一行一台，
 * 异常（进度停滞 / 幽灵占用 / 卡死风险）即时高亮，用来回答「编码机现在到底在干什么」。
 *
 * 用法：
 *   node scripts/watch-coding-machine.js                      # 默认 5 秒刷新，只看编码机
 *   node scripts/watch-coding-machine.js --interval 2         # 2 秒刷新
 *   node scripts/watch-coding-machine.js --all                # 所有设备都显示
 *   node scripts/watch-coding-machine.js --json               # 输出 JSON（给别的程序用）
 *   node scripts/watch-coding-machine.js --hub http://127.0.0.1:7317 --token xxx
 *
 * 令牌来源（按优先级）：--token > BUTLER_ADMIN_TOKEN 环境变量 > hub/data/state.json 的 adminToken。
 * Ctrl+C 退出。
 */
const fs = require('node:fs');
const path = require('node:path');

const RISK_ORDER = { critical: 0, ghost: 1, warn: 2, ok: 3, idle: 4, offline: 5 };
const RISK_MARK = { critical: '✖', ghost: '◌', warn: '▲', ok: '●', idle: '○', offline: '·' };
const RISK_LABEL = {
  critical: '卡死风险',
  ghost: '幽灵占用',
  warn: '进度停滞',
  ok: '正常',
  idle: '空闲',
  offline: '离线',
};

function parseArgs(argv) {
  const args = { interval: 5, all: false, json: false, once: false, hub: '', token: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--interval' || arg === '--hub' || arg === '--token') {
      args[arg.slice(2)] = argv[i + 1] || '';
      i += 1;
    } else if (arg === '--all') args.all = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--once') args.once = true;
    else if (arg === '-h' || arg === '--help') {
      console.log('用法：node scripts/watch-coding-machine.js [--interval 秒] [--all] [--json] [--once] [--hub URL] [--token TOKEN]');
      process.exit(0);
    }
  }
  return args;
}

function readAdminTokenFromState() {
  try {
    const file = path.resolve(__dirname, '..', 'hub', 'data', 'state.json');
    if (!fs.existsSync(file)) return '';
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof state.adminToken === 'string' ? state.adminToken : '';
  } catch {
    return '';
  }
}

function resolveOptions(args) {
  const hub = (args.hub || process.env.BUTLER_HUB_URL || 'http://127.0.0.1:7317').replace(/\/+$/, '');
  const token = args.token || process.env.BUTLER_ADMIN_TOKEN || readAdminTokenFromState();
  const intervalSec = Math.max(1, Math.min(60, Number(args.interval) || 5));
  return { hub, token, intervalSec, all: args.all, json: args.json, once: args.once };
}

function fmtShort(sec) {
  const value = Math.max(0, Math.round(Number(sec) || 0));
  if (value < 60) return `${value}s`;
  if (value < 3600) return `${Math.floor(value / 60)}m${String(value % 60).padStart(2, '0')}s`;
  return `${Math.floor(value / 3600)}h${String(Math.floor((value % 3600) / 60)).padStart(2, '0')}m`;
}

function pad(text, width) {
  const str = String(text == null ? '' : text);
  if (str.length >= width) return str.slice(0, width);
  return str + ' '.repeat(width - str.length);
}

function describe(device, nowMs) {
  const health = device.health || {};
  const task = health.currentTask || null;
  const line = {
    id: device.id,
    name: device.nickname || device.name || device.id,
    online: Boolean(device.online),
    risk: health.risk || (device.online ? 'idle' : 'offline'),
    label: RISK_LABEL[health.risk] || health.risk || '未知',
    hubActive: health.capacity ? health.capacity.hubActive : null,
    max: health.capacity ? health.capacity.max : null,
    reported: health.capacity ? health.capacity.reported : null,
    task: task
      ? {
        id: task.id,
        instruction: task.instruction || '',
        status: task.status,
        attempt: task.attempt,
        elapsedSec: task.elapsedSec,
        progressAgeSec: task.progressAgeSec,
        stallInSec: task.stallInSec,
        stallSec: task.stallSec,
        progressText: task.progressText || '',
      }
      : null,
    reason: health.reason || '',
    ageSec: device.lastSeenAt ? Math.max(0, Math.round((nowMs - Date.parse(device.lastSeenAt)) / 1000)) : null,
  };
  return line;
}

async function fetchSnapshot(options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`${options.hub}/api/snapshot?limit=20`, {
      headers: options.token ? { 'x-butler-token': options.token } : {},
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function renderLines(lines, nowMs) {
  const sorted = [...lines].sort((a, b) => {
    const riskDiff = (RISK_ORDER[a.risk] ?? 9) - (RISK_ORDER[b.risk] ?? 9);
    if (riskDiff) return riskDiff;
    return String(a.name).localeCompare(String(b.name));
  });
  const attention = sorted.filter((item) => ['critical', 'ghost', 'warn'].includes(item.risk)).length;
  console.log(`\n[${new Date(nowMs).toLocaleTimeString('zh-CN', { hour12: false })}] 编码机 ${sorted.length} 台 · 需关注 ${attention} 台`);
  for (const item of sorted) {
    const mark = RISK_MARK[item.risk] || '·';
    const capacity = item.max == null ? '' : `${item.hubActive}/${item.max}`;
    const head = `${mark} ${pad(item.name, 22)} ${pad(item.label, 8)} ${pad(capacity, 6)}`;
    if (!item.task) {
      console.log(`${head} ${item.reason || ''}`);
      continue;
    }
    const task = item.task;
    const progress = task.progressAgeSec <= 1 ? '刚更新' : `${fmtShort(task.progressAgeSec)} 前`;
    const watchdog = `看门狗 ${fmtShort(task.stallInSec)} 后`;
    const instruction = String(task.instruction).replace(/\s+/g, ' ').slice(0, 46);
    console.log(`${head} 进度 ${pad(progress, 9)} ${pad(watchdog, 16)} ${instruction}`);
    if (task.progressText) {
      console.log(`${' '.repeat(4)}└ 最近进度：${String(task.progressText).replace(/\s+/g, ' ').slice(0, 60)}`);
    }
  }
}

async function main() {
  const options = resolveOptions(parseArgs(process.argv.slice(2)));
  if (!options.token) {
    console.error('缺少 Hub 管理员令牌：设置 BUTLER_ADMIN_TOKEN，或确认 hub/data/state.json 存在。');
    process.exit(2);
  }
  let failures = 0;
  for (;;) {
    const startedMs = Date.now();
    try {
      const snapshot = await fetchSnapshot(options);
      const devices = Array.isArray(snapshot.devices) ? snapshot.devices : [];
      const coding = options.all ? devices : devices.filter((device) => device.codingRole || device.health);
      const lines = coding.map((device) => describe(device, Date.now()));
      failures = 0;
      if (options.json) {
        console.log(JSON.stringify({ at: new Date().toISOString(), devices: lines }, null, 2));
      } else {
        renderLines(lines, Date.now());
      }
    } catch (error) {
      failures += 1;
      console.error(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] 拉取 Hub 失败（${failures}）：${error.message}`);
      if (failures >= 3 && options.once) process.exit(1);
    }
    if (options.once) process.exit(0);
    const sleepMs = Math.max(300, options.intervalSec * 1000 - (Date.now() - startedMs));
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }
}

main().catch((error) => {
  console.error('监控脚本异常：', error);
  process.exit(1);
});
