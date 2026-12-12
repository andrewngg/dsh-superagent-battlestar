'use strict';

/**
 * 设备代理领取 GitHub 推送凭据：注入 git 子进程环境（GIT_CONFIG_COUNT + http.extraheader），
 * 凭据不出现在日志、不写入文件，主电脑未配置时只提示一次且不阻塞。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { Agent } = require('../agent');
const { ApiError } = require('../lib/hub-client');

const ENV_KEYS = () => [
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_VALUE_0',
  'GIT_CONFIG_KEY_1',
  'GIT_CONFIG_VALUE_1',
  'GIT_TERMINAL_PROMPT',
];

function cleanupEnv() {
  for (const key of ENV_KEYS()) delete process.env[key];
}

function makeAgent(overrides = {}) {
  const agent = Object.create(Agent.prototype);
  agent.device = { id: 'dev_test_1' };
  agent.githubCredentialApplied = false;
  agent.githubCredentialMissingLogged = false;
  agent.logs = [];
  agent.log = { info: (msg) => agent.logs.push(['info', msg]), warn: (msg) => agent.logs.push(['warn', msg]) };
  agent.client = {
    request: async () => ({
      status: 200,
      json: { ok: true, login: 'x-access-token', token: 'unit-test-token' },
    }),
  };
  Object.assign(agent, overrides);
  return agent;
}

test('领取成功后注入 http.extraheader 且不打印 token', async (t) => {
  t.after(cleanupEnv);
  cleanupEnv();
  const agent = makeAgent();
  await agent._syncGithubCredential();
  assert.equal(process.env.GIT_CONFIG_COUNT, '1');
  assert.equal(process.env.GIT_CONFIG_KEY_0, 'http.extraheader');
  assert.equal(
    process.env.GIT_CONFIG_VALUE_0,
    `AUTHORIZATION: basic ${Buffer.from('x-access-token:unit-test-token').toString('base64')}`,
  );
  assert.equal(process.env.GIT_TERMINAL_PROMPT, '0');
  assert.ok(agent.githubCredentialApplied);
  const logs = agent.logs.map(([, msg]) => msg).join('\n');
  assert.doesNotMatch(logs, /unit-test-token/);
});

test('主电脑未配置（404）时只记一次提示，不写环境变量', async (t) => {
  t.after(cleanupEnv);
  cleanupEnv();
  const agent = makeAgent();
  agent.client.request = async () => {
    throw new ApiError('主电脑未配置 GitHub token（.env 的 BUTLER_GITHUB_TOKEN）', { status: 404, code: 'not_found' });
  };
  await agent._syncGithubCredential();
  await agent._syncGithubCredential();
  assert.equal(process.env.GIT_CONFIG_COUNT, undefined);
  assert.equal(agent.githubCredentialApplied, false);
  assert.equal(agent.logs.filter(([, msg]) => /暂不能直推仓库/.test(msg)).length, 1);
});

test('已领取过不会重复请求', async (t) => {
  t.after(cleanupEnv);
  cleanupEnv();
  let calls = 0;
  const agent = makeAgent();
  agent.client.request = async () => {
    calls += 1;
    return { status: 200, json: { ok: true, login: 'x-access-token', token: 'unit-test-token' } };
  };
  await agent._syncGithubCredential();
  await agent._syncGithubCredential();
  assert.equal(calls, 1);
});
