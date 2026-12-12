'use strict';

/**
 * 多 Git 账号注册表：让母机同时绑定多个 GitHub / GitLab 账号，并按名字在路由规则里选用。
 *
 * 文件位置：<dataDir>/git-accounts.json（与 routing-rules.json 同级，随 data 目录被 git 忽略）。
 *
 * 账号字段：
 *  - id       稳定标识（小写字母数字与 - _ .）
 *  - name     人看的名字，路由规则里用 pipeline.git.account = 名字
 *  - provider github | gitlab | other
 *  - host     域名，默认 github.com / gitlab.com
 *  - owner    默认仓库归属（用户或组织）；留空表示运行时从指令的仓库地址推断
 *  - auth     gh-cli（用母机 gh 登录）| token（用 token 字段）| env（用 tokenEnv 指向的环境变量）
 *  - token    明文 token（只在本地 data 目录，接口永远不回显）
 *  - tokenEnv 环境变量名
 *  - default  是否默认账号（最多一个；没有标记时取第一个）
 *
 * 安全约定：API 读接口把 token 换成空串 + hasToken 标记；写接口里 token 为空且
 * hasToken=true 时保留原 token（前端只改名字/归属时不会把 token 洗掉）。
 */

const ACCOUNT_LIMIT = 12;
const NAME_MAX = 40;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,120}[a-z0-9])?$/i;
const PROVIDERS = ['github', 'gitlab', 'other'];
const AUTHS = ['gh-cli', 'token', 'env'];

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function defaultHost(provider) {
  if (provider === 'gitlab') return 'gitlab.com';
  if (provider === 'github') return 'github.com';
  return 'github.com';
}

/**
 * 归一化 provider：接受 github / gitlab / gitlab.com / github.com / 其它 host。
 * 前端下拉给的是域名（github.com / gitlab.com），旧测试给的是 github / gitlab。
 */
function pickProvider(raw) {
  const p = String(raw.provider || '').toLowerCase().trim();
  if (p === 'gitlab' || p === 'gitlab.com' || p.endsWith('.gitlab.com')) return 'gitlab';
  if (p === 'github' || p === 'github.com' || p.endsWith('.github.com')) return 'github';
  if (p) return 'other';
  const host = String(raw.host || '').toLowerCase().trim();
  if (host === 'gitlab.com' || host.endsWith('.gitlab.com')) return 'gitlab';
  return 'github';
}

function slugId(name) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return base || `account-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 校验并规范化账号列表。items 必须是数组；返回错误列表（有错就不落盘）。
 * keepTokens: 读取旧文件里的 token，用于「前端没改 token」时保留。
 */
function validate(items, { previous = [] } = {}) {
  const errors = [];
  if (!Array.isArray(items)) return { errors: ['accounts 必须是数组'], accounts: [] };
  if (items.length > ACCOUNT_LIMIT) errors.push(`账号最多 ${ACCOUNT_LIMIT} 个`);
  const oldById = new Map(
    (previous || []).map((item) => [String(item.id || ''), String(item.token || '')])
  );
  const seenIds = new Set();
  const seenNames = new Set();
  const accounts = [];
  items.slice(0, ACCOUNT_LIMIT).forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`第 ${index + 1} 个账号不是对象`);
      return;
    }
    const provider = pickProvider(raw);
    const name = str(raw.name, NAME_MAX);
    if (!name) errors.push(`第 ${index + 1} 个账号缺少名字`);
    if (name && seenNames.has(name)) errors.push(`账号名字重复：${name}`);
    if (name) seenNames.add(name);
    let id = str(raw.id, 40);
    if (!id) id = slugId(name || `account${index + 1}`);
    if (!ID_RE.test(id)) {
      errors.push(`账号 id 非法：${id}`);
      return;
    }
    let unique = id;
    let n = 2;
    while (seenIds.has(unique)) { unique = `${id}-${n}`; n += 1; }
    id = unique;
    seenIds.add(id);
    const host = (str(raw.host, 130) || defaultHost(provider)).toLowerCase();
    if (!HOST_RE.test(host)) errors.push(`账号 ${name || id} 的 host 非法：${host}`);
    const auth = AUTHS.includes(raw.auth) ? raw.auth : 'gh-cli';
    const tokenEnv = str(raw.tokenEnv, 80);
    if (auth === 'env' && !tokenEnv) errors.push(`账号 ${name || id} 选 env 认证时必须填 tokenEnv`);
    let token = str(raw.token, 200);
    const hasToken = Boolean(token) || Boolean(oldById.get(id));
    if (!token && hasToken && auth !== 'gh-cli' && auth !== 'env') token = oldById.get(id) || '';
    const owner = str(raw.owner, 120).replace(/^\/+|\/+$/g, '');
    if (owner && !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(owner)) {
      errors.push(`账号 ${name || id} 的 owner 非法：${owner}`);
    }
    accounts.push({
      id,
      name: name || id,
      provider,
      host,
      owner,
      auth,
      token,
      tokenEnv,
      default: Boolean(raw.default),
    });
  });
  const defaults = accounts.filter((a) => a.default);
  if (defaults.length > 1) errors.push('默认账号只能标一个');
  return { errors, accounts };
}

/** 接口返回用：隐藏 token，只告诉前端有没有存过。 */
function mask(accounts) {
  return (accounts || []).map((account) => ({
    id: account.id,
    name: account.name,
    provider: account.provider,
    host: account.host,
    owner: account.owner,
    auth: account.auth,
    tokenEnv: account.tokenEnv,
    hasToken: Boolean(account.token) || account.auth === 'gh-cli',
    default: Boolean(account.default),
  }));
}

/** 选择默认账号：显式 default 优先，否则第一个。 */
function pickDefault(accounts) {
  const list = accounts || [];
  if (!list.length) return null;
  return list.find((a) => a.default) || null;
}

/**
 * 按「规则里写的名字/ID」或「指令里出现的仓库域名」选择账号。
 * 找不到时回退默认账号；返回 {account, why, error?}。
 */
function resolve(accounts, { ref = '', host = '' } = {}) {
  const list = accounts || [];
  if (!list.length) return { account: null, why: '未配置账号' };
  const key = String(ref || '').trim().toLowerCase();
  if (key) {
    const byName = list.find((a) => a.name.toLowerCase() === key || a.id === key);
    if (!byName) return { account: pickDefault(list) || list[0], error: `找不到 Git 账号「${ref}」` };
    return { account: byName, why: `规则指定账号 ${byName.name}` };
  }
  if (host) {
    const byHost = list.find((a) => a.host === String(host).toLowerCase());
    if (byHost) return { account: byHost, why: `按仓库域名选账号 ${byHost.name}` };
  }
  const fallback = pickDefault(list) || list[0];
  return { account: fallback, why: `默认账号 ${fallback.name}` };
}

module.exports = {
  ACCOUNT_LIMIT,
  validate,
  mask,
  resolve,
  pickDefault,
  defaultHost,
};
