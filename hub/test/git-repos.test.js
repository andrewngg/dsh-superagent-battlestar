'use strict';

/**
 * 账号卡片 → 项目一览：
 * 1. normalizeRepo 归一化 GitHub / GitLab 两种仓库对象；
 * 2. listRepos 通过注入的 gh exec / fetch 读取仓库，按最近推送排序、只读；
 * 3. Hub.gitAccountRepos 按账号 id 取服务：抓取一次落盘到 <dataDir>/git-repos.json，
 *    之后打开只读缓存（无 TTL），只有 refresh=1 才重新抓取；失败但有缓存时返回 stale。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const gitWorkspace = require('../lib/git-workspace.js');
const { startTestHub, makeTempDir } = require('./_helpers.js');

const GITHUB_REPOS = [
  {
    name: 'alpha',
    full_name: 'andrewngg/alpha',
    html_url: 'https://github.com/andrewngg/alpha',
    clone_url: 'https://github.com/andrewngg/alpha.git',
    private: true,
    visibility: 'private',
    default_branch: 'main',
    description: 'alpha 项目',
    language: 'JavaScript',
    stargazers_count: 3,
    forks_count: 1,
    open_issues_count: 2,
    size: 2048,
    pushed_at: '2026-12-10T10:00:00Z',
    updated_at: '2026-12-10T10:00:00Z',
    topics: ['cli', 'tools'],
    fork: false,
    archived: false,
  },
  {
    name: 'beta',
    full_name: 'andrewngg/beta',
    html_url: 'https://github.com/andrewngg/beta',
    private: false,
    default_branch: 'master',
    language: 'Python',
    stargazers_count: 9,
    pushed_at: '2026-12-11T08:00:00Z',
    updated_at: '2026-12-11T08:00:00Z',
  },
  {
    name: 'gamma',
    full_name: 'andrewngg/gamma',
    html_url: 'https://github.com/andrewngg/gamma',
    private: true,
    default_branch: 'dev',
    pushed_at: '2026-11-30T08:00:00Z',
  },
];

const GITLAB_PROJECTS = [
  {
    name: 'portal',
    path_with_namespace: 'grp/portal',
    web_url: 'https://gitlab.com/grp/portal',
    http_url_to_repo: 'https://gitlab.com/grp/portal.git',
    visibility: 'private',
    default_branch: 'main',
    description: '内部门户',
    last_activity_at: '2026-12-09T09:00:00Z',
    star_count: 1,
  },
  {
    name: 'site',
    path_with_namespace: 'grp/site',
    web_url: 'https://gitlab.com/grp/site',
    http_url_to_repo: 'https://gitlab.com/grp/site.git',
    visibility: 'public',
    last_activity_at: '2026-12-12T09:00:00Z',
  },
];

test('normalizeRepo：GitHub / GitLab 两种仓库对象归一化', () => {
  const gh = gitWorkspace.normalizeRepo(GITHUB_REPOS[0], { host: 'github.com', provider: 'github' });
  assert.equal(gh.fullName, 'andrewngg/alpha');
  assert.equal(gh.webUrl, 'https://github.com/andrewngg/alpha');
  assert.equal(gh.private, true);
  assert.equal(gh.defaultBranch, 'main');
  assert.equal(gh.language, 'JavaScript');
  assert.equal(gh.stars, 3);
  assert.equal(gh.sizeKB, 2048);
  assert.deepEqual(gh.topics, ['cli', 'tools']);

  const gl = gitWorkspace.normalizeRepo(GITLAB_PROJECTS[0], { host: 'gitlab.com', provider: 'gitlab' });
  assert.equal(gl.fullName, 'grp/portal');
  assert.equal(gl.webUrl, 'https://gitlab.com/grp/portal');
  assert.equal(gl.private, true);
  assert.equal(gl.pushedAt, '2026-12-09T09:00:00Z');

  const pub = gitWorkspace.normalizeRepo(GITLAB_PROJECTS[1], { host: 'gitlab.com', provider: 'gitlab' });
  assert.equal(pub.private, false);
  assert.equal(gitWorkspace.normalizeRepo(null), null);
  assert.equal(gitWorkspace.normalizeRepo({}), null);
});

test('listRepos：GitHub 走 gh api，按最近推送排序且只读', async () => {
  const calls = [];
  const exec = (args) => {
    calls.push(args.join(' '));
    if (args[0] !== 'api') return '';
    if (args[1] === 'user') return 'andrewngg';
    if (String(args[1]).startsWith('user/repos')) return JSON.stringify(GITHUB_REPOS);
    return '[]';
  };
  const service = gitWorkspace.createGitService({ host: 'github.com', provider: 'github', exec, owner: '' });
  const result = await service.listRepos({ limit: 10 });
  assert.equal(result.provider, 'github');
  assert.equal(result.owner, 'andrewngg');
  assert.deepEqual(result.repos.map((item) => item.fullName), ['andrewngg/beta', 'andrewngg/alpha', 'andrewngg/gamma']);
  assert.equal(result.repos[0].pushedAt, '2026-12-11T08:00:00Z');
  assert.ok(calls.some((line) => line.includes('user/repos?per_page=100&sort=pushed&page=1&affiliation=owner')));
  assert.ok(!calls.some((line) => /repo create|push origin|--delete/i.test(line)), '只应读取，不应写仓库');
});

test('listRepos：GitLab 走 REST API，带 PRIVATE-TOKEN', async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url, token: (init.headers && init.headers['PRIVATE-TOKEN']) || '' });
    const body = String(url).includes('/users/grp/projects') ? GITLAB_PROJECTS : [];
    return { ok: true, status: 200, json: async () => body };
  };
  const service = gitWorkspace.createGitService({
    host: 'gitlab.com',
    provider: 'gitlab',
    owner: 'grp',
    token: () => 'glpat-demo',
    fetchImpl,
  });
  const result = await service.listRepos({ limit: 10 });
  assert.equal(result.provider, 'gitlab');
  assert.deepEqual(result.repos.map((item) => item.fullName), ['grp/site', 'grp/portal']);
  assert.equal(result.repos[1].private, true);
  assert.ok(seen.some((item) => item.url.includes('/api/v4/users/grp/projects') && item.token === 'glpat-demo'));
});

test('hub.gitAccountRepos：抓取一次写入母机缓存，重启后打开只读缓存', async (t) => {
  const dataDir = await makeTempDir();
  const accountsFile = path.join(dataDir, 'git-accounts.json');
  fs.writeFileSync(accountsFile, JSON.stringify({
    version: 1,
    accounts: [
      { id: 'work-gh', name: '工作 GitHub', provider: 'github', host: 'github.com', owner: 'andrewngg', auth: 'gh-cli', default: true },
    ],
  }));
  const listCalls = [];
  let failMode = false;
  const fakeGit = {
    listRepos: async ({ limit }) => {
      listCalls.push(limit);
      if (failMode) throw new Error('gh: command not found（模拟失败）');
      return { repos: [{ fullName: 'andrewngg/alpha', name: 'alpha' }], owner: 'andrewngg', provider: 'github', host: 'github.com', fetchedAt: new Date().toISOString(), note: '' };
    },
  };
  const env = await startTestHub(t, { dataDir, git: fakeGit, gitAccountsFile: accountsFile });
  // 账号服务走真实 createGitService；测试里换成假服务，避免真的访问 GitHub。
  env.hub._gitServiceForAccount = () => fakeGit;
  env.hub._gitServices.clear();

  // 1. 第一次打开：没有缓存，抓取一次并落盘到 <dataDir>/git-repos.json。
  const first = await env.hub.gitAccountRepos('work-gh');
  assert.equal(first.cached, false);
  assert.equal(first.stale, false);
  assert.equal(first.account.name, '工作 GitHub');
  assert.equal(first.repos[0].fullName, 'andrewngg/alpha');
  assert.equal(first.total, 1);
  assert.equal(listCalls.length, 1);
  const cacheFile = path.join(dataDir, 'git-repos.json');
  const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(saved.accounts['work-gh'].data.repos.length, 1);
  assert.equal(env.hub.gitAccountsInfo().accounts[0].repos.count, 1);

  // 2. 再次打开：直接读缓存，不再调用 gh/API（没有 TTL，多久都算命中）。
  const second = await env.hub.gitAccountRepos('work-gh');
  assert.equal(second.cached, true);
  assert.equal(second.at, first.at);
  assert.equal(listCalls.length, 1, '打开项目一览不应重复抓取');

  // 3. 点「刷新 GitHub 资料」：refresh=1 才重新抓取并覆盖缓存。
  const refreshed = await env.hub.gitAccountRepos('work-gh', { refresh: true });
  assert.equal(refreshed.cached, false);
  assert.equal(listCalls.length, 2);

  // 4. 模拟 Hub 重启：换一个 store 实例（重新读盘），服务不可用也能打开列表。
  const { createRepoStore } = require('../lib/git-repos-store.js');
  env.hub._gitRepoStore = createRepoStore({ file: cacheFile });
  env.hub._gitServiceForAccount = () => fakeGit;
  failMode = true;
  const afterRestart = await env.hub.gitAccountRepos('work-gh');
  assert.equal(afterRestart.cached, true);
  assert.equal(afterRestart.repos[0].fullName, 'andrewngg/alpha');
  assert.equal(afterRestart.error, undefined);
  assert.equal(listCalls.length, 2, '重启后打开应只读盘');

  // 5. 刷新失败但已有缓存：返回旧数据 + stale + 真实原因，界面可继续用。
  const stale = await env.hub.gitAccountRepos('work-gh', { refresh: true });
  assert.equal(stale.cached, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.repos[0].fullName, 'andrewngg/alpha');
  assert.match(stale.error, /抓取账号「工作 GitHub」/);
  assert.equal(listCalls.length, 3);

  // 6. 账号配置变化（owner 改了）→ 旧缓存作废；失败且无缓存时报 502 + 可读原因。
  env.hub.setGitAccounts({
    accounts: [
      { id: 'work-gh', name: '工作 GitHub', provider: 'github', host: 'github.com', owner: 'other-org', auth: 'gh-cli', default: true },
    ],
  });
  assert.equal(fs.existsSync(cacheFile) ? Object.keys(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).accounts).length : 0, 0);
  await assert.rejects(
    () => env.hub.gitAccountRepos('work-gh'),
    (err) => err.status === 502 && err.code === 'upstream' && /抓取账号「工作 GitHub」/.test(err.message),
  );

  // 7. 未知账号 404。
  await assert.rejects(() => env.hub.gitAccountRepos('nope'), (err) => err.status === 404);
});

test('listRepos：GitLab 细粒度 token 权限不足时给出可操作提示', async () => {
  const granularBody = JSON.stringify({
    error: 'insufficient_granular_scope',
    error_description: 'Access denied: This operation requires a fine-grained personal access token with the following user permissions: [Project: Read].',
  });
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    text: async () => granularBody,
    json: async () => ({}),
  });
  const service = gitWorkspace.createGitService({
    host: 'gitlab.com',
    provider: 'gitlab',
    owner: 'andrew.unijaya',
    token: () => 'glpat-demo',
    fetchImpl,
  });
  await assert.rejects(
    () => service.listRepos({ limit: 10 }),
    (err) => /细粒度/.test(err.message)
      && /Project: Read/.test(err.message)
      && /User: Read/.test(err.message),
  );
});

test('listRepos：普通 401/403 仍透出状态码与响应片段', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 401,
    text: async () => '{"message":"401 Unauthorized"}',
    json: async () => ({}),
  });
  const service = gitWorkspace.createGitService({
    host: 'gitlab.com',
    provider: 'gitlab',
    owner: 'grp',
    token: () => 'glpat-demo',
    fetchImpl,
  });
  await assert.rejects(
    () => service.listRepos({ limit: 10 }),
    (err) => /HTTP 401/.test(err.message) && /Unauthorized/.test(err.message),
  );
});
