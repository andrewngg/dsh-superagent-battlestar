'use strict';

/**
 * Git 工作流：为流水线准备真实仓库（GitHub / GitLab 多账号）。
 *
 * 设计取舍：
 * - 默认走**母机的 gh token**：Hub 用本机 `gh auth token` 取一次，随任务下发给
 *   执行设备（只在 run_command 的 git payload 里，不进任务正文/UI/快照），设备用
 *   HTTPS + repo 本地 credential store 推送，任务结束删掉凭据文件。
 * - 多账号：每个账号一个 createGitService（host/provider/owner/auth 不同），仓库
 *   地址、默认分支都按账号的 host 生成；路由规则用 pipeline.git.account 选账号。
 * - 也可以配置成一次性 ed25519 部署密钥（pipeline.git.auth = "deploy-key"）：
 *   每个仓库一把、只对该仓库可写，结束撤销。
 * - 走 `ssh.github.com:443` 而不是默认的 `github.com:22`：很多公司/家庭网络封 22 端口。
 * - 自动建仓只对 github.com 开放（gh CLI 管不了 GitLab）；GitLab 账号可以克隆/推送
 *   已有仓库，建仓需用户自己先建好并在指令里给出地址。
 * - 所有命令都是同步执行（createTask 是同步链路）：gh/ssh-keygen 单次约 1-2s，
 *   只在「规则命中且开了 git 模式」时才会发生，不影响日常派发。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_SLUG = 40;
const GIT_TIMEOUT_MS = 45000;
const DEFAULT_HOST = 'github.com';

/** 从指令里挑一个适合当仓库名的 ASCII slug；中文指令也能得到可读名字。 */
function slugify(text, fallback = '') {
  const source = String(text || '');
  const words = source.match(/[A-Za-z][A-Za-z0-9_.-]{1,30}/g) || [];
  const stop = new Set([
    'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'http', 'https', 'www', 'com',
    'github', 'git', 'repo', 'repository', 'code', 'task', 'python', 'node', 'npm', 'json', 'html',
    'css', 'js', 'ts', 'file', 'files', 'test', 'tests', 'run', 'use', 'using', 'new', 'add',
  ]);
  const picked = [];
  for (const word of words) {
    const clean = word.toLowerCase().replace(/^[._-]+|[._-]+$/g, '');
    if (!clean || clean.length < 2 || stop.has(clean)) continue;
    if (picked.includes(clean)) continue;
    picked.push(clean);
    if (picked.join('-').length >= MAX_SLUG) break;
  }
  const slug = picked.join('-').replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (slug) return slug.slice(0, MAX_SLUG);
  const fb = String(fallback || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return fb.slice(0, MAX_SLUG) || `battlestar-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * 指令里显式提到仓库时用现成的：
 * - https://github.com|gitlab.com/owner/name(.git)
 * - git@github.com|gitlab.com:owner/name.git
 * - 「仓库 owner/name」「repo owner/name」
 * @returns {{owner:string,name:string,fullName:string,webUrl:string,host:string}|null}
 */
function detectRepo(text) {
  const source = String(text || '');
  const url = source.match(/https?:\/\/(?:www\.)?(github\.com|gitlab\.com)\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?=[\s)\]"'，。；、]|$)/);
  if (url) {
    const host = url[1];
    const own = url[2];
    const name = url[3].replace(/\.git$/, '');
    return { owner: own, name, fullName: `${own}/${name}`, host, webUrl: `https://${host}/${own}/${name}` };
  }
  const ssh = source.match(/git@(github\.com|gitlab\.com):([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?=\s|$)/);
  if (ssh) {
    const host = ssh[1];
    const name = ssh[3].replace(/\.git$/, '');
    return { owner: ssh[2], name, fullName: `${ssh[2]}/${name}`, host, webUrl: `https://${host}/${ssh[2]}/${name}` };
  }
  const short = source.match(/(?:仓库|repo(?:sitory)?)\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})/i);
  if (short) {
    const name = short[2].replace(/\.git$/, '');
    return { owner: short[1], name, fullName: `${short[1]}/${name}`, host: DEFAULT_HOST, webUrl: `https://${DEFAULT_HOST}/${short[1]}/${name}` };
  }
  return null;
}

/** 设备侧 git 访问地址（HTTPS，配合母机 token 或设备自带凭据）。 */
function httpsUrl(fullName, host = DEFAULT_HOST) {
  return `https://${host}/${fullName}.git`;
}

/** 设备侧 git 访问地址（GitHub 避开被封的 22 端口；GitLab 走默认 22）。 */
function repoUrl(fullName, host = DEFAULT_HOST) {
  if (host === DEFAULT_HOST) return `ssh://git@ssh.${DEFAULT_HOST}:443/${fullName}.git`;
  return `git@${host}:${fullName}.git`;
}

function webUrl(fullName, host = DEFAULT_HOST) {
  return `https://${host}/${fullName}`;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 把 GitHub / GitLab 仓库对象归一化成前端「项目一览」用的形状。
 * 两个平台字段名不同（full_name / path_with_namespace、html_url / web_url …），在这里抹平。
 */
function normalizeRepo(raw, { host, provider } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const fullName = String(raw.full_name || raw.path_with_namespace || '').trim();
  const name = String(raw.name || fullName.split('/').pop() || '').trim();
  if (!name) return null;
  const visibility = String(raw.visibility || (raw.private ? 'private' : 'public'));
  return {
    name,
    fullName: fullName || name,
    webUrl: String(raw.html_url || raw.web_url || (fullName ? webUrl(fullName, host) : '')),
    httpsUrl: String(raw.clone_url || raw.http_url_to_repo || (fullName ? httpsUrl(fullName, host) : '')),
    sshUrl: String(raw.ssh_url || raw.ssh_url_to_repo || ''),
    visibility,
    private: provider === 'gitlab' ? visibility !== 'public' : Boolean(raw.private),
    fork: Boolean(raw.fork || raw.forked_from_project),
    archived: Boolean(raw.archived),
    description: String(raw.description || '').slice(0, 400),
    language: String(raw.language || ''),
    stars: num(raw.stargazers_count != null ? raw.stargazers_count : raw.star_count),
    forks: num(raw.forks_count != null ? raw.forks_count : raw.forks),
    openIssues: num(raw.open_issues_count != null ? raw.open_issues_count : raw.open_issues),
    sizeKB: num(raw.size),
    defaultBranch: String(raw.default_branch || ''),
    pushedAt: String(raw.pushed_at || raw.last_activity_at || ''),
    updatedAt: String(raw.updated_at || raw.last_activity_at || ''),
    createdAt: String(raw.created_at || ''),
    homepage: String(raw.homepage || ''),
    topics: Array.isArray(raw.topics) ? raw.topics.slice(0, 8).map((item) => String(item).slice(0, 40)) : [],
  };
}


/**
 * @param {{dataDir?:string, log?:(level:string,msg:string)=>void, ghPath?:string, sshKeygenPath?:string,
 *   timeoutMs?:number, exec?:Function, host?:string, provider?:string, label?:string,
 *   token?: string|(()=>string|null)|null}} options
 */
function createGitService(options = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(__dirname, '..', 'data'));
  const keyDir = path.join(dataDir, 'repo-keys');
  const ghPath = options.ghPath || 'gh';
  const sshKeygenPath = options.sshKeygenPath || 'ssh-keygen';
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : GIT_TIMEOUT_MS;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const host = String(options.host || DEFAULT_HOST).toLowerCase() || DEFAULT_HOST;
  const provider = String(options.provider || (host === 'gitlab.com' ? 'gitlab' : 'github'));
  // gh CLI 只能管理 github.com；其它 host 只支持克隆/推送已有仓库。
  const canManageHost = host === DEFAULT_HOST;
  const label = String(options.label || host);

  // 测试可注入：exec(args, {input, env}) → stdout 字符串
  const exec = typeof options.exec === 'function'
    ? options.exec
    : (args, { input, env } = {}) => execFileSync(ghPath, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      input,
      env: { ...process.env, ...(env || {}) },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

  let cachedOwner = null;

  function gh(args, input, env) {
    try {
      const out = exec(args, { ...(input ? { input } : {}), ...(env ? { env } : {}) });
      return String(out || '').trim();
    } catch (err) {
      const stderr = err && err.stderr ? String(err.stderr).trim() : '';
      const detail = stderr || (err && err.message) || 'gh 调用失败';
      const wrapped = new Error(detail);
      wrapped.code = 'GH_FAILED';
      wrapped.command = `gh ${args.join(' ')}`;
      throw wrapped;
    }
  }

  function owner() {
    if (options.owner) return String(options.owner).replace(/^\/+|\/+$/g, '');
    if (cachedOwner) return cachedOwner;
    const login = gh(['api', 'user', '--jq', '.login']);
    if (!login) throw new Error(`无法从 gh 获取 ${host} 账号`);
    cachedOwner = login;
    return cachedOwner;
  }

  let cachedToken; // undefined = 还没查过；null = 没有 token（回退部署密钥）
  /**
   * 母机的 token：设备用它走 HTTPS 推送，编码机本身不需要登录 Git 服务。
   * options.token 可以是字符串或函数（多账号按名字动态取）；显式传 '' 表示禁用 token。
   */
  function token() {
    if (options.token === '' || options.token === null) return null;
    if (typeof options.token === 'function') {
      try {
        const value = options.token();
        return value ? String(value) : null;
      } catch (err) {
        log('warn', `读取 ${label} token 失败：${err.message}`);
        return null;
      }
    }
    if (typeof options.token === 'string' && options.token) return options.token;
    if (cachedToken !== undefined) return cachedToken;
    if (!canManageHost) {
      cachedToken = null;
      return null;
    }
    try {
      cachedToken = gh(['auth', 'token']) || null;
    } catch (err) {
      log('warn', `读取 gh token 失败（回退部署密钥）：${err.message}`);
      cachedToken = null;
    }
    return cachedToken;
  }

  /** 调 gh 时把账号 token 作为 GH_TOKEN 传进去，避免用到母机当前登录的另一个账号。 */
  function ghWithToken(args, input) {
    const value = token();
    return gh(args, input, value ? { GH_TOKEN: value } : null);
  }

  function defaultBranch(fullName) {
    if (!canManageHost) return 'main';
    try {
      const name = ghWithToken(['api', `repos/${fullName}`, '--jq', '.default_branch']);
      return name || 'main';
    } catch (err) {
      log('warn', `读取仓库默认分支失败（按 main 处理）：${err.message}`);
      return 'main';
    }
  }

  function repoExists(fullName) {
    if (!canManageHost) return true; // 非 github：无法查询，按用户提供的仓库已存在处理
    try {
      ghWithToken(['repo', 'view', fullName, '--json', 'name', '--jq', '.name']);
      return true;
    } catch (err) {
      if (/Could not resolve to a Repository/i.test(String(err.message || ''))) return false;
      if (/HTTP 404/i.test(String(err.message || ''))) return false;
      throw err;
    }
  }

  /**
   * 确保仓库存在；不存在就建（默认私有 + 初始 README，默认分支立即可用）。
   * @returns {{fullName:string, created:boolean, visibility:string, webUrl:string}}
   */
  function ensureRepo({ fullName, visibility = 'private', description = '' } = {}) {
    if (!fullName || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(fullName)) {
      throw new Error(`仓库全名不合法：${fullName}`);
    }
    const vis = visibility === 'public' ? 'public' : 'private';
    if (repoExists(fullName)) {
      return { fullName, created: false, visibility: vis, webUrl: webUrl(fullName, host) };
    }
    if (!canManageHost) {
      throw new Error(`账号「${label}」的 host=${host} 暂不支持自动建仓，请先在 ${host} 建好仓库并在指令里写出仓库地址`);
    }
    const args = ['repo', 'create', fullName, `--${vis}`, '--add-readme'];
    const desc = String(description || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (desc) args.push('--description', desc);
    ghWithToken(args);
    log('info', `${host} 仓库已创建：${fullName}（${vis}）`);
    return { fullName, created: true, visibility: vis, webUrl: webUrl(fullName, host) };
  }

  /** 生成或复用该仓库的部署密钥文件（母机本地保存私钥，只有下发任务时才读取）。 */
  function ensureKeyFile(fullName) {
    fs.mkdirSync(keyDir, { recursive: true });
    const slug = fullName.replace(/[^A-Za-z0-9._-]+/g, '__');
    const keyPath = path.join(keyDir, `${slug}.ed25519`);
    const pubPath = `${keyPath}.pub`;
    if (!fs.existsSync(keyPath) || !fs.existsSync(pubPath)) {
      try {
        if (fs.existsSync(keyPath)) fs.unlinkSync(keyPath);
        if (fs.existsSync(pubPath)) fs.unlinkSync(pubPath);
      } catch (err) {
        log('warn', `清理旧密钥失败：${err.message}`);
      }
      execFileSync(sshKeygenPath, ['-t', 'ed25519', '-N', '', '-C', `battlestar:${fullName}`, '-f', keyPath], {
        timeout: timeoutMs,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      log('info', `已生成仓库部署密钥：${fullName}`);
    }
    return { keyPath, pubPath };
  }

  /**
   * 给仓库注册一把可写部署密钥（title 唯一，用来复用/撤销）。
   * @returns {{keyPath:string, keyId:number|null, title:string, privateKey:string|null}}
   */
  function ensureDeployKey({ fullName, title } = {}) {
    if (!canManageHost) throw new Error(`账号「${label}」的 host=${host} 不支持部署密钥，请为它配置 token 认证`);
    const keyTitle = String(title || '').slice(0, 80) || `battlestar-${Date.now().toString(36)}`;
    const { keyPath, pubPath } = ensureKeyFile(fullName);
    let keyId = null;
    try {
      const existing = ghWithToken(['api', `repos/${fullName}/keys`, '--jq', `.[] | select(.title=="${keyTitle}") | .id`]);
      if (existing) keyId = Number(existing);
    } catch (err) {
      log('warn', `查询部署密钥失败（继续注册新密钥）：${err.message}`);
    }
    if (!keyId) {
      const publicKey = fs.readFileSync(pubPath, 'utf8').trim();
      const body = JSON.stringify({ title: keyTitle, key: publicKey, read_only: false });
      const out = ghWithToken(['api', '--method', 'POST', `repos/${fullName}/keys`, '--input', '-'], body);
      try {
        const parsed = JSON.parse(out);
        keyId = Number(parsed.id) || null;
      } catch (err) {
        keyId = null;
      }
      log('info', `已注册部署密钥：${fullName} #${keyId || '?'}（${keyTitle}）`);
    }
    return {
      keyPath,
      keyId,
      title: keyTitle,
      privateKey: fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8') : null,
    };
  }

  /** 撤销部署密钥并删除本地私钥（流水线结束时调用）。 */
  function revokeDeployKey({ fullName, keyId, keyPath } = {}) {
    const result = { revoked: false, removed: false };
    if (fullName && keyId) {
      try {
        ghWithToken(['api', '--method', 'DELETE', `repos/${fullName}/keys/${keyId}`]);
        result.revoked = true;
      } catch (err) {
        log('warn', `撤销部署密钥失败：${fullName} #${keyId} ${err.message}`);
      }
    }
    if (keyPath) {
      for (const file of [keyPath, `${keyPath}.pub`]) {
        try {
          if (fs.existsSync(file)) {
            fs.unlinkSync(file);
            result.removed = true;
          }
        } catch (err) {
          log('warn', `删除本地私钥失败：${file} ${err.message}`);
        }
      }
    }
    return result;
  }

  // ---------------------------------------------------------------- 项目一览
  // 「账号卡片 → 项目一览」：只读取该账号名下的仓库列表（不建仓、不改权限）。

  const fetchImpl = typeof options.fetchImpl === 'function'
    ? options.fetchImpl
    : (typeof fetch === 'function' ? fetch.bind(globalThis) : null);

  function ghJson(args) {
    const out = ghWithToken(args);
    try {
      return JSON.parse(out || 'null');
    } catch (err) {
      throw new Error(`解析 ${args[1]} 返回的 JSON 失败：${err.message}`);
    }
  }

  /** 列表用的归属：优先账号显式 owner，其次 token/登录账号。 */
  function listOwner() {
    if (options.owner) return String(options.owner).replace(/^\/+|\/+$/g, '');
    try {
      const mine = ghWithToken(['api', 'user', '--jq', '.login']);
      if (mine) return mine;
    } catch (err) {
      // 落到 owner() 抛更完整的错误
    }
    return owner();
  }

  function sortByPushed(list) {
    return list.slice().sort((a, b) => {
      const left = String(a.pushedAt || a.updatedAt || '');
      const right = String(b.pushedAt || b.updatedAt || '');
      return right.localeCompare(left);
    });
  }

  async function listGithubRepos(max) {
    const who = listOwner();
    let me = '';
    try {
      me = ghWithToken(['api', 'user', '--jq', '.login']);
    } catch (err) {
      me = '';
    }
    const collected = new Map();
    const addAll = (items) => {
      for (const raw of Array.isArray(items) ? items : []) {
        const repo = normalizeRepo(raw, { host, provider: 'github' });
        if (repo) collected.set(repo.fullName.toLowerCase(), repo);
      }
    };
    const errors = [];
    let count = 0;
    const pages = Math.max(1, Math.ceil(Math.min(max, 200) / 100));
    const load = (endpoint, extraQuery = '') => {
      for (let page = 1; page <= pages && count < max; page += 1) {
        const query = `per_page=100&sort=pushed&page=${page}${extraQuery ? `&${extraQuery}` : ''}`;
        let items = null;
        try {
          items = ghJson(['api', `${endpoint}?${query}`]);
          addAll(items);
          count += Array.isArray(items) ? items.length : 0;
        } catch (err) {
          errors.push(err.message);
          break;
        }
        if (!Array.isArray(items) || items.length < 100) break;
      }
    };
    if (who && me && who.toLowerCase() === String(me).toLowerCase()) {
      load('user/repos', 'affiliation=owner');
    } else if (who) {
      load(`users/${encodeURIComponent(who)}/repos`);
      if (count < max) load(`orgs/${encodeURIComponent(who)}/repos`, 'type=all');
    } else {
      load('user/repos');
    }
    const repos = sortByPushed([...collected.values()]).slice(0, max);
    if (!repos.length && errors.length) throw new Error(errors[0]);
    return {
      repos,
      owner: who || me || '',
      provider: 'github',
      host,
      fetchedAt: new Date().toISOString(),
      note: repos.length ? '' : '该账号下没有可见仓库（认证方式可能只能看到公开仓库）',
    };
  }

  async function gitlabGet(pathname) {
    if (!fetchImpl) throw new Error('当前 Node 运行时没有 fetch，无法访问 GitLab API');
    const headers = { 'user-agent': 'battlestar-hub' };
    const tokenValue = token();
    if (tokenValue) headers['PRIVATE-TOKEN'] = tokenValue;
    let res;
    try {
      res = await fetchImpl(`https://${host}/api/v4${pathname}`, {
        headers,
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(timeoutMs)
          : undefined,
      });
    } catch (err) {
      throw new Error(`访问 ${host} 失败：${err.message}`);
    }
    if (res.status === 401 || res.status === 403) {
      let detail = '';
      try {
        detail = await res.text();
      } catch (err) {
        detail = '';
      }
      // GitLab 2025 起支持「细粒度（granular）」个人访问令牌：勾选不足时所有 REST 接口都返回
      // 403 insufficient_granular_scope，原样透出会把用户引到“token 无效”的错方向。
      if (/insufficient_granular_scope|fine-grained|granular/i.test(String(detail))) {
        throw new Error(
          `${host} 拒绝访问（HTTP ${res.status}）：这个 token 是细粒度（granular）令牌，缺少所需权限。`
          + '请到 GitLab「用户设置 → Access tokens」新建令牌时勾选 Project: Read（列仓库/项目）与 User: Read（识别账号），'
          + '或改用经典令牌的 api（或 read_api + read_user）权限；更新后到控制台「Git 账户管理」重新保存该账号 token。'
          + '细粒度令牌暂不支持只读公开项目以外的接口，权限不足时无法列出任何仓库。',
        );
      }
      throw new Error(
        `${host} 拒绝了请求（HTTP ${res.status}），请检查账号 token 与可见范围`
        + (detail ? `（${String(detail).slice(0, 160)}）` : ''),
      );
    }
    if (res.status === 404) return { ok: false, status: 404, data: null };
    if (!res.ok) {
      let text = '';
      try {
        text = await res.text();
      } catch (err) {
        text = '';
      }
      throw new Error(`${host} 返回 HTTP ${res.status}${text ? `：${String(text).slice(0, 140)}` : ''}`);
    }
    let data = null;
    try {
      data = await res.json();
    } catch (err) {
      throw new Error(`解析 ${host} 返回的 JSON 失败：${err.message}`);
    }
    return { ok: true, status: res.status, data };
  }

  async function listGitlabRepos(max) {
    let who = options.owner ? String(options.owner).replace(/^\/+|\/+$/g, '') : '';
    const collected = new Map();
    const addAll = (items) => {
      for (const raw of Array.isArray(items) ? items : []) {
        const repo = normalizeRepo(raw, { host, provider: 'gitlab' });
        if (repo) collected.set(repo.fullName.toLowerCase(), repo);
      }
    };
    if (who) {
      const resp = await gitlabGet(`/users/${encodeURIComponent(who)}/projects?per_page=100&order_by=last_activity_at`);
      if (resp.ok) addAll(resp.data);
      else if (resp.status !== 404) throw new Error(`${host} 上没有找到用户 ${who}`);
    } else {
      const resp = await gitlabGet('/projects?per_page=100&membership=true&order_by=last_activity_at');
      if (resp.ok) addAll(resp.data);
      try {
        const me = await gitlabGet('/user');
        if (me.ok && me.data && me.data.username) who = String(me.data.username);
      } catch (err) {
        // 认不出用户也不影响列表
      }
    }
    if (!collected.size && who) {
      const group = await gitlabGet(`/groups/${encodeURIComponent(who)}/projects?per_page=100&order_by=last_activity_at&include_subgroups=false`);
      if (group.ok) addAll(group.data);
    }
    const repos = sortByPushed([...collected.values()]).slice(0, max);
    return {
      repos,
      owner: who,
      provider: 'gitlab',
      host,
      fetchedAt: new Date().toISOString(),
      note: repos.length ? '' : '该账号下没有可见项目（私有项目需要 PRIVATE-TOKEN 权限足够的 token）',
    };
  }

  /**
   * 列出该账号名下的仓库（账号卡片「项目一览」）。
   * @param {{limit?:number}} listOptions
   * @returns {Promise<{repos:object[],owner:string,provider:string,host:string,fetchedAt:string,note:string}>}
   */
  async function listRepos({ limit = 100 } = {}) {
    const max = Math.min(200, Math.max(1, Number(limit) || 100));
    if (provider === 'gitlab') return listGitlabRepos(max);
    if (canManageHost || provider === 'github') return listGithubRepos(max);
    throw new Error(`账号「${label}」的 host=${host} 暂不支持项目一览（目前支持 github.com 与 gitlab.com）`);
  }

  return {
    host,
    provider,
    label,
    canManageHost,
    owner,
    token,
    ensureRepo,
    ensureDeployKey,
    revokeDeployKey,
    listRepos,
    repoExists,
    defaultBranch,
    repoUrl: (fullName) => repoUrl(fullName, host),
    httpsUrl: (fullName) => httpsUrl(fullName, host),
    webUrl: (fullName) => webUrl(fullName, host),
  };
}

module.exports = {
  slugify,
  detectRepo,
  repoUrl,
  httpsUrl,
  webUrl,
  normalizeRepo,
  createGitService,
};
