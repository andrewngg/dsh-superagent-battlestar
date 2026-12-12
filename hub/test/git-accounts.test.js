'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = require('../lib/git-accounts');
const { Hub } = require('../lib/hub');

function tempHub(accounts) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-git-accounts-'));
  const hub = new Hub({ dataDir, webDir: path.join(os.tmpdir(), 'bs-web'), defaultRoutingRules: false });
  if (accounts) {
    fs.writeFileSync(path.join(dataDir, 'git-accounts.json'), JSON.stringify({ version: 1, accounts }, null, 2));
  }
  return { hub, dataDir };
}

function fakeService({ host = 'github.com', owner = 'acct', token = 'tok_123' } = {}) {
  const calls = { ensureRepo: [], ensureDeployKey: [], revokeDeployKey: [], token: 0 };
  return {
    host,
    calls,
    owner: () => owner,
    token: () => {
      calls.token += 1;
      return token;
    },
    ensureRepo: (input) => {
      calls.ensureRepo.push(input);
      return { fullName: input.fullName, created: true };
    },
    ensureDeployKey: (input) => {
      calls.ensureDeployKey.push(input);
      return { keyPath: path.join(os.tmpdir(), 'k'), keyId: 1, title: input.title };
    },
    revokeDeployKey: (input) => {
      calls.revokeDeployKey.push(input);
      return { revoked: true };
    },
    defaultBranch: () => 'main',
    repoUrl: (full) => `git@${host}:${full}.git`,
    httpsUrl: (full) => `https://${host}/${full}.git`,
    webUrl: (full) => `https://${host}/${full}`,
  };
}

test('validate：正常账号、默认账号、env 认证', () => {
  const checked = registry.validate([
    { name: 'GitHub 主号', provider: 'github', owner: 'andrewngg', token: 'ghp_x', default: true },
    { name: 'GitLab 公司', provider: 'gitlab', auth: 'env', tokenEnv: 'GITLAB_TOKEN' },
  ]);
  assert.deepEqual(checked.errors, []);
  assert.equal(checked.accounts.length, 2);
  assert.equal(checked.accounts[0].host, 'github.com');
  assert.equal(checked.accounts[0].auth, 'gh-cli');
  assert.equal(checked.accounts[1].host, 'gitlab.com');
  assert.equal(checked.accounts[1].auth, 'env');
});

test('validate：名字重复、env 缺变量、默认多个都报错', () => {
  const checked = registry.validate([
    { name: 'same', token: 'a', default: true },
    { name: 'same', default: true },
    { name: 'env-account', auth: 'env' },
  ]);
  assert.ok(checked.errors.length >= 3);
  assert.match(checked.errors.join('\n'), /账号名字重复：same/);
  assert.match(checked.errors.join('\n'), /必须填 tokenEnv/);
  assert.match(checked.errors.join('\n'), /默认账号只能标一个/);
});

test('mask：不回显 token，只给 hasToken', () => {
  const [masked] = registry.mask([{ id: 'a', name: 'A', host: 'github.com', provider: 'github', auth: 'token', token: 'ghp_secret' }]);
  assert.equal(masked.token, undefined);
  assert.equal(masked.hasToken, true);
});

test('resolve：按名字、按域名、默认账号、找不到时回退并报错', () => {
  const accounts = [
    { id: 'gh-main', name: 'GitHub 主号', host: 'github.com', default: true },
    { id: 'gl-work', name: 'GitLab 公司', host: 'gitlab.com' },
  ];
  assert.equal(registry.resolve(accounts, { ref: 'GitLab 公司' }).account.id, 'gl-work');
  assert.equal(registry.resolve(accounts, { host: 'gitlab.com' }).account.id, 'gl-work');
  assert.equal(registry.resolve(accounts, {}).account.id, 'gh-main');
  const missing = registry.resolve(accounts, { ref: 'nope' });
  assert.equal(missing.account.id, 'gh-main');
  assert.match(missing.error, /找不到 Git 账号/);
});

test('setGitAccounts：token 留空时保留旧值，接口不返回 token', () => {
  const { hub } = tempHub();
  const saved = hub.setGitAccounts({
    accounts: [{ name: 'GitHub 主号', provider: 'github', owner: 'andrewngg', auth: 'token', token: 'ghp_secret', default: true }],
  });
  assert.equal(saved.accounts[0].hasToken, true);
  assert.equal(saved.accounts[0].token, undefined);
  hub.setGitAccounts({ accounts: [{ ...saved.accounts[0], token: '' }] });
  const stored = JSON.parse(fs.readFileSync(hub.gitAccountsFile, 'utf8'));
  assert.equal(stored.accounts[0].token, 'ghp_secret');
  assert.equal(hub.gitAccountsInfo().accounts[0].hasToken, true);
});

test('_preparePipelineGit：规则指定的账号覆盖默认服务', () => {
  const { hub } = tempHub();
  hub.setGitAccounts({
    accounts: [
      { name: 'GitHub 主号', provider: 'github', owner: 'andrewngg', default: true },
      { name: 'GitLab 公司', provider: 'gitlab', owner: 'team', auth: 'token', token: 'glpat_x' },
    ],
  });
  const service = fakeService({ host: 'gitlab.com', owner: 'team', token: 'glpat_x' });
  hub._gitServiceForAccount = () => service;
  const info = hub._preparePipelineGit({
    config: { mode: 'existing', repo: 'team/app', account: 'GitLab 公司', visibility: 'private' },
    parentId: 'task_abc12345',
    instruction: '给 team/app 加一个登录页',
  });
  assert.equal(info.account, 'GitLab 公司');
  assert.equal(info.accountHost, 'gitlab.com');
  assert.equal(info.fullName, 'team/app');
  assert.equal(info.webUrl, 'https://gitlab.com/team/app');
  assert.equal(info.url, 'git@gitlab.com:team/app.git');
  assert.equal(info.auth, 'token');
  assert.equal(info.token, 'glpat_x');
  assert.equal(info.baseBranch, 'main');
  assert.equal(service.calls.ensureRepo.length, 0);
  assert.equal(service.calls.ensureDeployKey.length, 0);
});

test('_preparePipelineGit：指令里的仓库域名选择对应账号', () => {
  const { hub } = tempHub();
  hub.setGitAccounts({
    accounts: [
      { name: 'GitHub 主号', provider: 'github', owner: 'andrewngg', default: true },
      { name: 'GitLab 公司', provider: 'gitlab', owner: 'team', auth: 'token', token: 'glpat_x' },
    ],
  });
  const service = fakeService({ host: 'gitlab.com', owner: 'team', token: 'glpat_x' });
  const seen = [];
  hub._gitServiceForAccount = (account) => {
    seen.push(account.name);
    return service;
  };
  const info = hub._preparePipelineGit({
    config: { mode: 'auto', visibility: 'private' },
    parentId: 'task_def67890',
    instruction: '把 https://gitlab.com/team/app 的登录页改成暗色主题',
  });
  assert.deepEqual(seen, ['GitLab 公司']);
  assert.equal(info.fullName, 'team/app');
  assert.equal(info.account, 'GitLab 公司');
});
