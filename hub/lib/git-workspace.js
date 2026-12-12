'use strict';

/**
 * GitHub 工作流：为流水线准备真实仓库。
 *
 * 设计取舍：
 * - 默认走**母机的 GitHub token**：Hub 用本机 `gh auth token` 取一次，随任务下发给
 *   执行设备（只在 run_command 的 git payload 里，不进任务正文/UI/快照），设备用
 *   HTTPS + repo 本地 credential store 推送，任务结束删掉凭据文件。
 * - 设备上没有 gh 登录时也能工作；token 来自母机，编码机不需要任何 GitHub 账号。
 * - 也可以配置成一次性 ed25519 部署密钥（pipeline.git.auth = "deploy-key"）：
 *   每个仓库一把、只对该仓库可写，结束撤销。
 * - 走 `ssh.github.com:443` 而不是默认的 `github.com:22`：很多公司/家庭网络封 22 端口。
 * - 所有命令都是同步执行（createTask 是同步链路）：gh/ssh-keygen 单次约 1-2s，
 *   只在「规则命中且开了 git 模式」时才会发生，不影响日常派发。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_SLUG = 40;
const GIT_TIMEOUT_MS = 45000;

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
 * - https://github.com/owner/name(.git)
 * - git@github.com:owner/name.git
 * - 「仓库 owner/name」「repo owner/name」
 * @returns {{owner:string,name:string,fullName:string,webUrl:string}|null}
 */
function detectRepo(text) {
  const source = String(text || '');
  const url = source.match(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?=[\s)\]"'，。；、]|$)/);
  if (url) {
    const own = url[1];
    const name = url[2].replace(/\.git$/, '');
    return { owner: own, name, fullName: `${own}/${name}`, webUrl: `https://github.com/${own}/${name}` };
  }
  const ssh = source.match(/git@github\.com:([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?=\s|$)/);
  if (ssh) {
    const name = ssh[2].replace(/\.git$/, '');
    return { owner: ssh[1], name, fullName: `${ssh[1]}/${name}`, webUrl: `https://github.com/${ssh[1]}/${name}` };
  }
  const short = source.match(/(?:仓库|repo(?:sitory)?)\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})/i);
  if (short) {
    const name = short[2].replace(/\.git$/, '');
    return { owner: short[1], name, fullName: `${short[1]}/${name}`, webUrl: `https://github.com/${short[1]}/${name}` };
  }
  return null;
}

/** 设备侧 git 访问地址（HTTPS，配合母机 token 或设备自带凭据）。 */
function httpsUrl(fullName) {
  return `https://github.com/${fullName}.git`;
}

/** 设备侧 git 访问地址（避开被封的 22 端口）。 */
function repoUrl(fullName) {
  return `ssh://git@ssh.github.com:443/${fullName}.git`;
}

function webUrl(fullName) {
  return `https://github.com/${fullName}`;
}

/**
 * @param {{dataDir:string, log?:(level:string,msg:string)=>void, ghPath?:string, sshKeygenPath?:string, timeoutMs?:number, exec?:Function}} options
 */
function createGitService(options = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(__dirname, '..', 'data'));
  const keyDir = path.join(dataDir, 'repo-keys');
  const ghPath = options.ghPath || 'gh';
  const sshKeygenPath = options.sshKeygenPath || 'ssh-keygen';
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : GIT_TIMEOUT_MS;
  const log = typeof options.log === 'function' ? options.log : () => {};
  // 测试可注入：exec(args, {input}) → stdout 字符串
  const exec = typeof options.exec === 'function'
    ? options.exec
    : (args, { input } = {}) => execFileSync(ghPath, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      input,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

  let cachedOwner = null;

  function gh(args, input) {
    try {
      const out = exec(args, input ? { input } : {});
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
    if (cachedOwner) return cachedOwner;
    const login = gh(['api', 'user', '--jq', '.login']);
    if (!login) throw new Error('无法从 gh 获取 GitHub 账号');
    cachedOwner = login;
    return cachedOwner;
  }

  let cachedToken; // undefined = 还没查过；null = 没有 token（回退部署密钥）
  /**
   * 母机的 GitHub token：设备用它走 HTTPS 推送，编码机本身不需要登录 GitHub。
   * options.token 可注入（测试/自定义）；显式传 '' 表示禁用 token、强制部署密钥。
   */
  function token() {
    if (options.token === '') return null;
    if (typeof options.token === 'string' && options.token) return options.token;
    if (cachedToken !== undefined) return cachedToken;
    try {
      cachedToken = gh(['auth', 'token']) || null;
    } catch (err) {
      log('warn', `读取 gh token 失败（回退部署密钥）：${err.message}`);
      cachedToken = null;
    }
    return cachedToken;
  }

  function defaultBranch(fullName) {
    try {
      const name = gh(['api', `repos/${fullName}`, '--jq', '.default_branch']);
      return name || 'main';
    } catch (err) {
      log('warn', `读取仓库默认分支失败（按 main 处理）：${err.message}`);
      return 'main';
    }
  }

  function repoExists(fullName) {
    try {
      gh(['repo', 'view', fullName, '--json', 'name', '--jq', '.name']);
      return true;
    } catch (err) {
      if (/Could not resolve to a Repository/i.test(String(err.message || ''))) return false;
      if (/HTTP 404/i.test(String(err.message || ''))) return false;
      throw err;
    }
  }

  /**
   * 确保仓库存在；不存在就建（默认私有 + 初始 README，main 分支）。
   * @returns {{fullName:string, created:boolean, visibility:string, webUrl:string}}
   */
  function ensureRepo({ fullName, visibility = 'private', description = '' } = {}) {
    if (!fullName || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(fullName)) {
      throw new Error(`仓库全名不合法：${fullName}`);
    }
    const vis = visibility === 'public' ? 'public' : 'private';
    if (repoExists(fullName)) {
      return { fullName, created: false, visibility: vis, webUrl: webUrl(fullName) };
    }
    const args = ['repo', 'create', fullName, `--${vis}`, '--add-readme'];
    const desc = String(description || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (desc) args.push('--description', desc);
    gh(args);
    log('info', `GitHub 仓库已创建：${fullName}（${vis}）`);
    return { fullName, created: true, visibility: vis, webUrl: webUrl(fullName) };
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
    const keyTitle = String(title || '').slice(0, 80) || `battlestar-${Date.now().toString(36)}`;
    const { keyPath, pubPath } = ensureKeyFile(fullName);
    let keyId = null;
    try {
      const existing = gh(['api', `repos/${fullName}/keys`, '--jq', `.[] | select(.title=="${keyTitle}") | .id`]);
      if (existing) keyId = Number(existing);
    } catch (err) {
      log('warn', `查询部署密钥失败（继续注册新密钥）：${err.message}`);
    }
    if (!keyId) {
      const publicKey = fs.readFileSync(pubPath, 'utf8').trim();
      const body = JSON.stringify({ title: keyTitle, key: publicKey, read_only: false });
      const out = gh(['api', '--method', 'POST', `repos/${fullName}/keys`, '--input', '-'], body);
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
        gh(['api', '--method', 'DELETE', `repos/${fullName}/keys/${keyId}`]);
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

  return {
    owner,
    token,
    ensureRepo,
    ensureDeployKey,
    revokeDeployKey,
    repoExists,
    defaultBranch,
    repoUrl,
    httpsUrl,
    webUrl,
  };
}

module.exports = {
  slugify,
  detectRepo,
  repoUrl,
  httpsUrl,
  webUrl,
  createGitService,
};
