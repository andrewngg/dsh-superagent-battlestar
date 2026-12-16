#!/usr/bin/env node
'use strict';

/**
 * GitLab token 自检：确认账号 token 的类型、权限和能看到的仓库数量。
 *
 * 用法：
 *   node scripts/check-gitlab-token.js                 # 读 hub/data/git-accounts.json 里的 gitlab 账号
 *   node scripts/check-gitlab-token.js --account gitlab
 *   GITLAB_TOKEN=glpat-xxx node scripts/check-gitlab-token.js
 *   node scripts/check-gitlab-token.js --host gitlab.com --token-file <path>
 *
 * 输出不会包含 token 本身，只会给「前缀 + 长度」用于核对是哪一枚。
 * 退出码：0 = 全部通过；1 = 缺权限/连不上；2 = 找不到 token。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.BUTLER_DATA_DIR
  ? path.resolve(process.env.BUTLER_DATA_DIR)
  : path.join(ROOT, 'hub', 'data');

function parseArgs(argv) {
  const out = { account: 'gitlab', host: '', tokenFile: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--account' && argv[i + 1]) out.account = argv[++i];
    else if (arg === '--host' && argv[i + 1]) out.host = argv[++i];
    else if (arg === '--token-file' && argv[i + 1]) out.tokenFile = argv[++i];
  }
  return out;
}

function readAccount(args) {
  const file = path.join(DATA_DIR, 'git-accounts.json');
  let accounts = [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    accounts = Array.isArray(raw) ? raw : (Array.isArray(raw.accounts) ? raw.accounts : []);
  } catch (err) {
    accounts = [];
  }
  const hit = accounts.find((acc) => String(acc.id || '') === args.account)
    || accounts.find((acc) => String(acc.provider || '') === 'gitlab')
    || null;
  return { hit, count: accounts.length };
}

function resolveToken(args, account) {
  if (process.env.GITLAB_TOKEN) return { token: process.env.GITLAB_TOKEN, source: '环境变量 GITLAB_TOKEN' };
  if (args.tokenFile) {
    try {
      return { token: fs.readFileSync(args.tokenFile, 'utf8').trim(), source: `文件 ${args.tokenFile}` };
    } catch (err) {
      return { token: '', source: `读不到 ${args.tokenFile}：${err.message}` };
    }
  }
  if (account && account.token) return { token: String(account.token), source: `账号 ${account.id} 的已保存 token` };
  if (account && account.tokenEnv && process.env[account.tokenEnv]) {
    return { token: process.env[account.tokenEnv], source: `环境变量 ${account.tokenEnv}` };
  }
  return { token: '', source: '没有找到 token' };
}

async function call(host, token, pathname) {
  const res = await fetch(`https://${host}/api/v4${pathname}`, {
    headers: { 'PRIVATE-TOKEN': token, 'user-agent': 'battlestar-gitlab-check' },
    signal: AbortSignal.timeout(15000),
  });
  let body = '';
  try {
    body = await res.text();
  } catch (err) {
    body = '';
  }
  let json = null;
  try {
    json = body ? JSON.parse(body) : null;
  } catch (err) {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, body };
}

function explain403(body) {
  if (/insufficient_granular_scope|fine-grained|granular/i.test(body)) {
    return '细粒度（granular）token 权限不足：需要勾选 Project: Read（列仓库）与 User: Read（识别账号），或改用经典 token 的 api（或 read_api + read_user）。';
  }
  return '被拒绝：检查 token 是否过期/被吊销、账号是否被限制，或可见范围（私有项目需要对应组权限）。';
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const { hit: account, count } = readAccount(args);
  if (!account && !process.env.GITLAB_TOKEN && !args.tokenFile) {
    console.error(`找不到账号（${DATA_DIR}/git-accounts.json 里共 ${count} 个账号），也没有 GITLAB_TOKEN/--token-file。`);
    process.exit(2);
  }
  const host = args.host || (account && account.host) || 'gitlab.com';
  const { token, source } = resolveToken(args, account);
  if (!token) {
    console.error(`没有 token：${source}`);
    process.exit(2);
  }
  console.log(`host   : ${host}`);
  console.log(`owner  : ${(account && account.owner) || '(未配置)'}`);
  console.log(`token  : ${token.slice(0, 4)}…（共 ${token.length} 字符，来源：${source}）`);
  console.log('');

  let failed = false;

  const user = await call(host, token, '/user');
  if (user.status === 200) {
    console.log(`✔ /user            ${user.json.username || user.json.name || '(未命名)'} (id ${user.json.id})`);
  } else {
    failed = true;
    console.log(`✘ /user            HTTP ${user.status} ${explain403(user.body)}`);
    console.log(`  ${String(user.body).slice(0, 240)}`);
  }

  const self = await call(host, token, '/personal_access_tokens/self');
  if (self.status === 200) {
    const scopes = Array.isArray(self.json.scopes) ? self.json.scopes.join(', ') : '(未返回 scopes)';
    console.log(`✔ token 类型       ${self.json.granular ? '细粒度 granular' : '经典 classic'}，scopes: ${scopes}，过期: ${self.json.expires_at || '永不过期'}`);
  } else if (user.status === 200) {
    console.log(`- token 类型       读不到（HTTP ${self.status}，普通 token 没这个权限，不影响列仓库）`);
  } else {
    console.log(`✘ token 类型       HTTP ${self.status}（${explain403(self.body)}）`);
  }

  const projects = await call(host, token, '/projects?membership=true&per_page=1&order_by=last_activity_at');
  if (projects.status === 200) {
    const total = projects.headers.get('x-total') || projects.headers.get('x-total-pages') || '?';
    console.log(`✔ 可读项目         ${total} 个（membership=true）`);
    if (user.status === 200) {
      const owned = await call(host, token, `/users/${encodeURIComponent(account ? account.owner : '')}/projects?per_page=1`);
      if (owned.status === 200) {
        const n = owned.headers.get('x-total');
        console.log(`✔ 账号名下项目     ${n === null ? '?' : n} 个（/users/${account ? account.owner : ''}/projects）`);
      }
    }
  } else {
    failed = true;
    console.log(`✘ 可读项目         HTTP ${projects.status} ${explain403(projects.body)}`);
  }

  console.log('');
  console.log(failed
    ? '结果：token 不可用。到 https://gitlab.com/-/user_settings/personal_access_tokens 新建经典 token（勾选 api；只读就 read_api + read_user），保存到控制台「开发 → 开发流水线 → Git 账户」。'
    : '结果：token 可用，Hub 项目一览应该能正常拉取。');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(`检查失败：${err.message}`);
  process.exit(1);
});
