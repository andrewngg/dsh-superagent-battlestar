'use strict';

/**
 * 系统提醒 notices：DSH 插件写入、APK 轮询 snapshot 后弹系统通知、处理完 DELETE。
 * 这些用例保证：快照带 notices、同 key 覆盖、过期清理、鉴权与参数校验。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestHub,
  request,
  adminHeaders,
  snapshot,
} = require('./_helpers.js');

test('提醒 notices：写入/读取/同 key 覆盖/删除', async (t) => {
  const env = await startTestHub(t);

  const created = await request(env.base, 'POST', '/api/notices', {
    headers: adminHeaders(env),
    body: {
      source: 'dsh-dev',
      key: 'dev-job:dev_1',
      title: 'Dev 任务需要你的回复',
      detail: '请打开 Dev 页面处理。',
      tab: 'dev',
      ttlSec: 120,
    },
  });
  assert.equal(created.status, 200);
  assert.match(created.json.notice.id, /^ntc_/);
  assert.equal(created.json.notice.title, 'Dev 任务需要你的回复');
  assert.ok(Date.parse(created.json.notice.expiresAt) > Date.now());

  // 同 key 再写一次：覆盖同一张提醒，不新增
  const updated = await request(env.base, 'POST', '/api/notices', {
    headers: adminHeaders(env),
    body: { key: 'dev-job:dev_1', title: 'Dev 任务需要你的回复（更新）' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.notice.id, created.json.notice.id);

  const list = await request(env.base, 'GET', '/api/notices', { headers: adminHeaders(env) });
  assert.equal(list.status, 200);
  assert.equal(list.json.notices.length, 1);
  assert.equal(list.json.notices[0].title, 'Dev 任务需要你的回复（更新）');

  // snapshot 同样带 notices（APK 轮询 snapshot 取提醒）
  const snap = await snapshot(env);
  assert.ok(Array.isArray(snap.notices));
  assert.equal(snap.notices.length, 1);
  assert.equal(snap.notices[0].key, 'dev-job:dev_1');

  const removed = await request(env.base, 'DELETE', `/api/notices/${created.json.notice.id}`, {
    headers: adminHeaders(env),
  });
  assert.equal(removed.status, 200);
  const after = await request(env.base, 'GET', '/api/notices', { headers: adminHeaders(env) });
  assert.equal(after.json.notices.length, 0);

  const missing = await request(env.base, 'DELETE', '/api/notices/ntc_not_exist', {
    headers: adminHeaders(env),
  });
  assert.equal(missing.status, 404);
});

test('提醒 notices：参数校验与鉴权', async (t) => {
  const env = await startTestHub(t);

  const noTitle = await request(env.base, 'POST', '/api/notices', {
    headers: adminHeaders(env),
    body: { detail: '没有标题' },
  });
  assert.equal(noTitle.status, 400);

  const noAuth = await request(env.base, 'GET', '/api/notices', {
    headers: { 'x-butler-token': 'wrong-token' },
  });
  assert.ok([401, 403].includes(noAuth.status), `非管理员应被拒绝，实际 ${noAuth.status}`);
});

test('提醒 notices：过期条目在读取时清理，且不会被持久化', async (t) => {
  const env = await startTestHub(t);
  env.hub.pushNotice({ title: '过期测试', ttlSec: 60 });
  assert.equal(env.hub.listNotices().length, 1);

  env.hub.notices[0].expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal(env.hub.listNotices().length, 0);

  const snap = await snapshot(env);
  assert.ok(Array.isArray(snap.notices));
  assert.equal(snap.notices.length, 0);
});
