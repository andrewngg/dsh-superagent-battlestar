'use strict';

/**
 * 项目一览（只读聚合）：
 * 项目不是独立实体，而是「任务 requirements.project + 目标 project」里出现过的名字。
 * 这里把它们聚合成卡片数据，并叠加 hub/data/projects.json 里可选的展示元数据
 * （name / desc / repo / url）。新增项目只需要发一条带项目名的任务。
 */

const path = require('node:path');
const fs = require('node:fs');

const ACTIVE_STATUSES = new Set(['queued', 'assigned', 'running', 'waiting']);
const MAX_PROJECTS = 200;

function normalKey(value) {
  return String(value == null ? '' : value).trim();
}

const DEFAULT_REGISTRY_FILE = path.join(__dirname, '..', 'defaults', 'projects.json');

function registryPath(dataDir) {
  return path.join(dataDir, 'projects.json');
}

function readRegistryFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [key, meta] of Object.entries(parsed)) {
      if (!key || !meta || typeof meta !== 'object') continue;
      out[key] = {
        name: normalKey(meta.name).slice(0, 80),
        desc: normalKey(meta.desc).slice(0, 200),
        repo: normalKey(meta.repo).slice(0, 300),
        url: normalKey(meta.url).slice(0, 300),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 读取展示元数据：仓库内置默认表（hub/defaults/projects.json）打底，
 * Hub 数据目录的 projects.json 覆盖（用户本机可改，不入库）。
 */
function loadRegistry(dataDir) {
  const registry = readRegistryFile(DEFAULT_REGISTRY_FILE);
  if (!dataDir) return registry;
  const local = readRegistryFile(registryPath(dataDir));
  for (const [key, meta] of Object.entries(local)) registry[key] = meta;
  return registry;
}

function timestampOf(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * 聚合项目列表：tasks/goals 里出现过的项目 + registry 元数据。
 * 返回按「最近活动」倒序的数组。
 */
function buildProjects({ tasks = [], goals = [], registry = {} } = {}) {
  const map = new Map();

  function ensure(key) {
    if (!map.has(key)) {
      map.set(key, {
        key,
        name: '',
        desc: '',
        repo: '',
        url: '',
        tasks: 0,
        active: 0,
        completed: 0,
        failed: 0,
        goals: 0,
        lastAt: '',
        lastMs: 0,
        latest: '',
      });
    }
    return map.get(key);
  }

  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (!task || typeof task !== 'object') continue;
    const key = normalKey(task.requirements && task.requirements.project);
    if (!key) continue;
    const row = ensure(key);
    row.tasks += 1;
    const status = normalKey(task.status).toLowerCase();
    if (ACTIVE_STATUSES.has(status)) row.active += 1;
    else if (status === 'completed') row.completed += 1;
    else if (status === 'failed') row.failed += 1;
    const at = task.updatedAt || task.createdAt || '';
    const ms = timestampOf(at);
    if (ms >= row.lastMs && at) {
      row.lastMs = ms;
      row.lastAt = at;
      const instruction = normalKey(task.instruction).replace(/\s+/g, ' ').slice(0, 90);
      if (instruction) row.latest = instruction;
    }
  }

  for (const goal of Array.isArray(goals) ? goals : []) {
    if (!goal || typeof goal !== 'object') continue;
    const key = normalKey(goal.project);
    if (!key) continue;
    const row = ensure(key);
    row.goals += 1;
    const at = goal.updatedAt || goal.createdAt || '';
    const ms = timestampOf(at);
    if (ms > row.lastMs) {
      row.lastMs = ms;
      row.lastAt = at;
    }
  }

  const rows = [];
  for (const row of map.values()) {
    const meta = registry[row.key] || {};
    row.name = normalKey(meta.name) || row.key;
    row.desc = normalKey(meta.desc);
    row.repo = normalKey(meta.repo);
    row.url = normalKey(meta.url);
    delete row.lastMs;
    rows.push(row);
  }

  rows.sort((a, b) => {
    const diff = timestampOf(b.lastAt) - timestampOf(a.lastAt);
    if (diff) return diff;
    if (b.tasks !== a.tasks) return b.tasks - a.tasks;
    return a.key.localeCompare(b.key);
  });
  return rows.slice(0, MAX_PROJECTS);
}

module.exports = { buildProjects, loadRegistry, registryPath, ACTIVE_STATUSES };
