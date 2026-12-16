'use strict';

/**
 * 项目一览 + 项目登记表：
 *
 * - 项目「是什么」由任务 requirements.project 与目标 project 聚合而来（不需要单独建号）；
 * - 每个项目可以有一条可选的展示/登记元数据（hub/data/projects.json 覆盖，
 *   hub/defaults/projects.json 打底）：显示名、描述、仓库、预览地址、Git 账号、开发文档。
 * - 创建项目 = 在登记表里写入一条元数据，即使还没有任何任务也会出现在项目页；
 *   之后发任务时把项目标识填进 requirements.project 即可汇入同一个项目。
 */

const path = require('node:path');
const fs = require('node:fs');

const ACTIVE_STATUSES = new Set(['queued', 'assigned', 'running', 'waiting']);
const MAX_PROJECTS = 200;
const MAX_KEY = 60;
const MAX_NAME = 80;
const MAX_DESC = 200;
const MAX_URL = 300;
const MAX_ACCOUNT = 60;
const MAX_DOC = 20000;
const MAX_DOC_NAME = 120;

const DEFAULT_REGISTRY_FILE = path.join(__dirname, '..', 'defaults', 'projects.json');

function normalKey(value) {
  return String(value == null ? '' : value).trim();
}

function registryPath(dataDir) {
  return path.join(dataDir, 'projects.json');
}

/** 项目标识：字母/数字/中日韩字符开头，后续允许字母/数字/-/_/.，不含空格。 */
function normalizeProjectKey(value) {
  const key = normalKey(value);
  if (!key) return { ok: false, error: '项目标识不能为空' };
  if (key.length > MAX_KEY) return { ok: false, error: `项目标识最长 ${MAX_KEY} 个字符` };
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(key)) {
    return { ok: false, error: '项目标识只能包含字母、数字、-、_、.，且不能有空格' };
  }
  return { ok: true, key };
}

function cleanUrl(value, label) {
  const text = normalKey(value);
  if (!text) return { ok: true, value: '' };
  if (text.length > MAX_URL) return { ok: false, error: `${label}最长 ${MAX_URL} 个字符` };
  if (!/^https?:\/\//i.test(text)) return { ok: false, error: `${label}必须以 http:// 或 https:// 开头` };
  return { ok: true, value: text };
}

/**
 * 校验「新建/编辑项目」的输入。
 * 返回 { ok:true, value } 或 { ok:false, error }；key 单独处理（创建时必填、编辑时忽略）。
 */
function sanitizeProjectInput(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const keyCheck = normalizeProjectKey(raw.key);
  if (!keyCheck.ok) return keyCheck;
  const name = normalKey(raw.name).slice(0, MAX_NAME);
  const desc = normalKey(raw.desc).slice(0, MAX_DESC);
  const account = normalKey(raw.account).slice(0, MAX_ACCOUNT);
  const doc = String(raw.doc == null ? '' : raw.doc);
  if (doc.length > MAX_DOC) return { ok: false, error: `开发文档最长 ${MAX_DOC} 个字符（约 ${Math.round(MAX_DOC / 1024)}KB）` };
  const docName = normalKey(raw.docName).slice(0, MAX_DOC_NAME);
  const repo = cleanUrl(raw.repo, '仓库地址');
  if (!repo.ok) return repo;
  const url = cleanUrl(raw.url, '预览地址');
  if (!url.ok) return url;
  return {
    ok: true,
    value: {
      key: keyCheck.key,
      name,
      desc,
      repo: repo.value,
      url: url.value,
      account,
      doc,
      docName,
    },
  };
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
        name: normalKey(meta.name).slice(0, MAX_NAME),
        desc: normalKey(meta.desc).slice(0, MAX_DESC),
        repo: normalKey(meta.repo).slice(0, MAX_URL),
        url: normalKey(meta.url).slice(0, MAX_URL),
        account: normalKey(meta.account).slice(0, MAX_ACCOUNT),
        doc: String(meta.doc == null ? '' : meta.doc).slice(0, MAX_DOC),
        docName: normalKey(meta.docName).slice(0, MAX_DOC_NAME),
        createdAt: normalKey(meta.createdAt).slice(0, 40),
        updatedAt: normalKey(meta.updatedAt).slice(0, 40),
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
 * 聚合项目列表：registry 里登记过的项目（含新建但还没有任务的）+ tasks/goals 里出现过的项目。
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
        account: '',
        doc: '',
        docName: '',
        registered: false,
        createdAt: '',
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

  // 先放登记表里的项目：新建后即使还没有任务也会显示。
  for (const [key, meta] of Object.entries(registry || {})) {
    if (!key) continue;
    const row = ensure(key);
    row.registered = true;
    row.name = normalKey(meta.name);
    row.desc = normalKey(meta.desc);
    row.repo = normalKey(meta.repo);
    row.url = normalKey(meta.url);
    row.account = normalKey(meta.account);
    row.doc = String(meta.doc || '');
    row.docName = normalKey(meta.docName);
    row.createdAt = normalKey(meta.createdAt);
    const at = normalKey(meta.updatedAt || meta.createdAt);
    const ms = timestampOf(at);
    if (ms > row.lastMs) {
      row.lastMs = ms;
      row.lastAt = at;
    }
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
    // 默认表里的展示名在 ensure 阶段已填；没有登记名的仍回退到 key。
    if (!row.name) row.name = row.key;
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

module.exports = {
  ACTIVE_STATUSES,
  MAX_DOC,
  buildProjects,
  loadRegistry,
  normalizeProjectKey,
  readRegistryFile,
  registryPath,
  sanitizeProjectInput,
};
