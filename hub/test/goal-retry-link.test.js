'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestHub,
  request,
  makeManifest,
  registerDevice,
  createTask,
  ackTask,
  resultTask,
  adminHeaders,
  waitFor,
} = require('./_helpers.js');

async function createGoal(env, body) {
  const res = await request(env.base, 'POST', '/api/goals', { headers: adminHeaders(env), body });
  assert.equal(res.status, 200, res.text);
  return res.json.goal;
}

async function getGoal(env, goalId) {
  const res = await request(env.base, 'GET', `/api/goals/${goalId}`, { headers: adminHeaders(env) });
  assert.equal(res.status, 200, res.text);
  return res.json.goal;
}

test('重试关联目标的任务会重新挂回 runningTaskId，避免目标到点重复建任务', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '重试设备' }));
  const goal = await createGoal(env, {
    title: '重试任务挂回目标',
    schedule: { type: 'interval', minutes: 600 },
  });

  const task = await createTask(env, {
    instruction: '先生成一版方案，再写总结',
    goalId: goal.id,
    timeoutSec: 120,
  });
  assert.equal(task.goalId, goal.id);
  assert.equal((await ackTask(env, device, task.id)).status, 200);
  const failed = await resultTask(env, device, task.id, { ok: false, error: '模拟执行失败' });
  assert.equal(failed.status, 200, failed.text);
  await waitFor(() => (env.hub.getTask(task.id).status === 'failed' ? true : null), {
    label: '任务失败',
    timeout: 5000,
  });

  const retried = await request(env.base, 'POST', `/api/tasks/${task.id}/retry`, {
    headers: adminHeaders(env),
    body: {},
  });
  assert.equal(retried.status, 200, retried.text);

  const goalAfter = await getGoal(env, goal.id);
  assert.equal(goalAfter.runningTaskId, task.id);
});
