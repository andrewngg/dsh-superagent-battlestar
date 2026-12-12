'use strict';

/**
 * 设备领取 GitHub 推送凭据（Peasant/G.Designer 等工作机直推仓库依赖它）：
 * - 主电脑配置 token 后，设备只能用自己的设备令牌读取；
 * - 未配置时返回 404 + 可读提示；
 * - 凭据不进入快照/状态文件（避免随 state.json 泄漏）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestHub,
  request,
  adminHeaders,
  deviceHeaders,
  registerDevice,
  makeManifest,
  snapshot,
  readStateFile,
} = require('./_helpers');

test('设备用自己的令牌领取 GitHub 推送凭据，管理员也可读', async (t) => {
  const env = await startTestHub(t, { githubToken: 'test-token-not-real-0001', githubLogin: 'x-access-token' });
  const device = await registerDevice(env, makeManifest());

  const res = await request(env.base, 'GET', `/api/devices/${device.deviceId}/github-credential`, {
    headers: deviceHeaders(device),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.login, 'x-access-token');
  assert.equal(res.json.token, 'test-token-not-real-0001');

  const asAdmin = await request(env.base, 'GET', `/api/devices/${device.deviceId}/github-credential`, {
    headers: adminHeaders(env),
  });
  assert.equal(asAdmin.status, 200);

  // 不能出现在快照或 state.json 里（只按需下发一次）。
  const snap = await snapshot(env);
  assert.doesNotMatch(JSON.stringify(snap), /ghp_test_token_abcdef123456/);
  const state = await readStateFile(env.dataDir);
  assert.doesNotMatch(JSON.stringify(state), /ghp_test_token_abcdef123456/);
});

test('未配置 BUTLER_GITHUB_TOKEN 时返回 404 且提示到 .env', async (t) => {
  const env = await startTestHub(t, { githubToken: '' });
  const device = await registerDevice(env, makeManifest());
  const res = await request(env.base, 'GET', `/api/devices/${device.deviceId}/github-credential`, {
    headers: deviceHeaders(device),
  });
  assert.equal(res.status, 404);
  assert.match(String(res.json.error.message), /BUTLER_GITHUB_TOKEN/);
});

test('其它设备的令牌不能读取本设备凭据', async (t) => {
  const env = await startTestHub(t, { githubToken: 'ghp_secret_token' });
  const peasant = await registerDevice(env, makeManifest({ name: 'Peasant' }));
  const other = await registerDevice(env, makeManifest({ name: 'Mainframe母机' }));

  const res = await request(env.base, 'GET', `/api/devices/${other.deviceId}/github-credential`, {
    headers: deviceHeaders(peasant),
  });
  assert.equal(res.status, 403);
  assert.doesNotMatch(res.text, /ghp_secret_token/);
});

test('未带令牌访问返回 401', async (t) => {
  const env = await startTestHub(t, { githubToken: 'ghp_secret_token' });
  const device = await registerDevice(env, makeManifest());
  const res = await request(env.base, 'GET', `/api/devices/${device.deviceId}/github-credential`);
  assert.equal(res.status, 401);
});
