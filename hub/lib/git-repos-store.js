'use strict';

/**
 * 账号「项目一览」的母机缓存：抓取成功一次就写入 <dataDir>/git-repos.json，
 * 之后打开项目抽屉只读缓存（毫秒级，不访问 GitHub/GitLab），
 * 只有用户点「刷新 GitHub 资料」才重新抓取并覆盖缓存。
 *
 * 文件结构：
 * {
 *   version: 1,
 *   updatedAt: ISO,
 *   accounts: {
 *     <accountId>: {
 *       configKey, fetchedAt,
 *       data: { provider, host, owner, note, repos: [...] }
 *     }
 *   }
 * }
 *
 * 为什么不用 TTL：仓库列表变化不频繁，用户要的是「抓一次存进母机记录」，
 * 而不是每次打开都联网。配置指纹（configKey）保证账号改 host/owner/认证方式
 * 后旧缓存自动失效，不会拿错账号的列表。
 *
 * 安全：缓存里只有仓库元数据（名称/描述/语言/星标等），不含 token。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_ACCOUNTS = 12;
const MAX_REPOS = 200;

function emptyDoc() {
  return { version: 1, updatedAt: '', accounts: {} };
}

function text(value, max = 200) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** 账号配置指纹：账号改名/换 host/换 owner/换认证方式或 token 后旧缓存作废。 */
function configKeyFor(account) {
  const token = String(account.token || '');
  const tokenHash = token
    ? crypto.createHash('sha1').update(token).digest('hex').slice(0, 16)
    : '';
  return [
    text(account.id, 40),
    text(account.provider, 20),
    text(account.host, 130).toLowerCase(),
    text(account.owner, 120),
    text(account.auth, 20),
    text(account.tokenEnv, 80),
    tokenHash,
  ].join('|');
}

function sanitizeData(raw) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const repos = Array.isArray(data.repos) ? data.repos.slice(0, MAX_REPOS) : [];
  return {
    provider: text(data.provider, 20),
    host: text(data.host, 130),
    owner: text(data.owner, 120),
    note: text(data.note, 500),
    repos,
  };
}

function sanitizeDoc(raw) {
  const doc = emptyDoc();
  if (!raw || typeof raw !== 'object') return doc;
  doc.updatedAt = text(raw.updatedAt, 40);
  const accounts = raw.accounts;
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) return doc;
  for (const [id, entry] of Object.entries(accounts).slice(0, MAX_ACCOUNTS)) {
    if (!entry || typeof entry !== 'object') continue;
    const configKey = text(entry.configKey, 200);
    if (!configKey) continue;
    doc.accounts[id] = {
      configKey,
      fetchedAt: text(entry.fetchedAt, 40),
      data: sanitizeData(entry.data),
    };
  }
  return doc;
}

function createRepoStore({ file, log = () => {} } = {}) {
  const target = path.resolve(String(file || ''));
  let doc = null;
  let mtimeMs = 0;
  let size = -1;

  function load() {
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      doc = emptyDoc();
      mtimeMs = 0;
      size = -1;
      return doc;
    }
    if (doc && stat.mtimeMs === mtimeMs && stat.size === size) return doc;
    try {
      doc = sanitizeDoc(JSON.parse(fs.readFileSync(target, 'utf8')));
    } catch (err) {
      log('warn', `git-repos.json 读取失败（${target}）：${err.message}`);
      doc = emptyDoc();
    }
    mtimeMs = stat.mtimeMs;
    size = stat.size;
    return doc;
  }

  function write(next) {
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, target);
    const stat = fs.statSync(target);
    doc = next;
    mtimeMs = stat.mtimeMs;
    size = stat.size;
  }

  /** 取某账号缓存；配置指纹不匹配视为没有缓存。 */
  function get(accountId, configKey) {
    const entry = load().accounts[accountId];
    if (!entry || entry.configKey !== configKey) return null;
    return { fetchedAt: entry.fetchedAt, data: entry.data };
  }

  /** 写入抓取结果（原子替换整个文件）。 */
  function set(accountId, configKey, data) {
    const current = load();
    const fetchedAt = new Date().toISOString();
    const accounts = { ...current.accounts };
    accounts[accountId] = { configKey, fetchedAt, data: sanitizeData(data) };
    write({ version: 1, updatedAt: fetchedAt, accounts });
    return { fetchedAt, data: sanitizeData(data) };
  }

  /** 每个账号缓存的摘要（数量 + 抓取时间），给账号列表用。 */
  function summaries() {
    const out = {};
    for (const [id, entry] of Object.entries(load().accounts)) {
      out[id] = {
        count: entry.data.repos.length,
        fetchedAt: entry.fetchedAt,
        file: target,
      };
    }
    return out;
  }

  /**
   * 账号被删除 / 配置变化后清掉对应缓存。
   * validKeys: Map<accountId, configKey>（或 { id: configKey }）。
   */
  function retain(validKeys) {
    const map = validKeys instanceof Map ? validKeys : new Map(Object.entries(validKeys || {}));
    const current = load();
    const accounts = {};
    let changed = false;
    for (const [id, entry] of Object.entries(current.accounts)) {
      if (map.get(id) === entry.configKey) {
        accounts[id] = entry;
      } else {
        changed = true;
      }
    }
    if (!changed) return summaries();
    write({ version: 1, updatedAt: new Date().toISOString(), accounts });
    return summaries();
  }

  function clear(accountId) {
    const current = load();
    if (!current.accounts[accountId]) return;
    const accounts = { ...current.accounts };
    delete accounts[accountId];
    write({ version: 1, updatedAt: new Date().toISOString(), accounts });
  }

  return { file: target, get, set, summaries, retain, clear };
}

module.exports = {
  configKeyFor,
  createRepoStore,
  MAX_REPOS,
};
