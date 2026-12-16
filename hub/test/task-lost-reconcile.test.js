'use strict';

/**
 * 僵尸任务对账（2026-12-12 task_3rq5mtao 复盘）：
 * 设备已经 ack、但随后心跳自报 idle 且 taskIds 不包含该任务时，Hub 不能继续按 running
 * 占着设备的并发槽位，必须在宽限期后判定「执行丢失」并自动重排。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  makeManifest,
  startTestHub,
  registerDevice,
  heartbeat,
  createTask,
  getTask,
  ackTask,
} = require('./_helpers');

function ageTask(env, taskId, seconds) {
  const task = env.hub.tasks.get(taskId);
  assert.ok(task, '任务应存在于 Hub 内存');
  task.startedAt = new Date(Date.now() - seconds * 1000).toISOString();
}

test('设备自报空闲且 taskIds 不含任务：连续确认后才判定执行丢失并自动重排', async (t) => {
  const env = await startTestHub(t, { autoRetryOnTimeout: true });
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));

  const task = await createTask(env, {
    instruction: '会一直占着编码机槽位的任务',
    timeoutSec: 600,
    requirements: { deviceId: device.id },
  });
  await ackTask(env, device, task.id);
  const running = await getTask(env, task.id);
  assert.equal(running.status, 'running');

  ageTask(env, task.id, 120);
  // 第一次自报空闲且不含该任务：只记录确认时间，不能立刻判丢失（2026-12-14 task_u6pvptw8 假阳性复盘）。
  const first = await heartbeat(env, device, {
    status: 'idle',
    load: { running: 0 },
    taskIds: [],
  });
  assert.equal(first.status, 200);
  let now = await getTask(env, task.id);
  assert.equal(now.status, 'running', '单次空闲心跳不能立刻判执行丢失');
  assert.equal(now.attempts, 1);

  // 模拟确认窗口已过（超过 2 个心跳周期）：下一次心跳仍自报空闲且不含该任务，才判定丢失并重排。
  env.hub.tasks.get(task.id)._lostIdleSince = Date.now() - 10 * 60 * 1000;
  const res = await heartbeat(env, device, {
    status: 'idle',
    load: { running: 0 },
    taskIds: [],
  });
  assert.equal(res.status, 200);

  const after = await getTask(env, task.id);
  assert.notEqual(after.status, 'running', `僵尸任务应被回收，实际 ${after.status}`);
  assert.equal(after.attempts, 2, '应消耗一次重试');
  assert.ok(
    (after.events || []).some((event) => event.type === 'retry' && /执行丢失/.test(event.message || '')),
    '应记录执行丢失的重试事件',
  );
  // 回收后设备槽位必须释放，否则新任务继续被 at capacity 挤走。
  assert.equal(env.hub.devices.get(device.deviceId).load.running, 0);
});

test('设备自报空闲一次后又恢复忙碌：清空确认计时，不判执行丢失', async (t) => {
  const env = await startTestHub(t, { autoRetryOnTimeout: true });
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));

  const task = await createTask(env, {
    instruction: '设备在两次心跳之间仍在执行的任务',
    timeoutSec: 600,
    requirements: { deviceId: device.id },
  });
  await ackTask(env, device, task.id);
  ageTask(env, task.id, 120);

  await heartbeat(env, device, { status: 'idle', load: { running: 0 }, taskIds: [] });
  assert.equal(env.hub.tasks.get(task.id)._lostIdleSince > 0, true, '第一次应已记录确认时间');

  // 设备下一次心跳恢复忙碌（自报 1 个任务在跑，taskIds 含该任务）：确认计时必须清零。
  await heartbeat(env, device, { status: 'busy', load: { running: 1 }, taskIds: [task.id] });
  assert.equal(env.hub.tasks.get(task.id)._lostIdleSince, 0, '恢复忙碌后应清空确认时间');
  assert.equal(env.hub.tasks.get(task.id).status, 'running');
  assert.equal(env.hub.tasks.get(task.id).attempts, 1);

  // 再次空闲也只是重新开始确认，不会立刻回收。
  await heartbeat(env, device, { status: 'idle', load: { running: 0 }, taskIds: [] });
  assert.equal(env.hub.tasks.get(task.id).status, 'running');
});

test('任务刚有 progress：即使设备自报空闲也不判执行丢失', async (t) => {
  const env = await startTestHub(t, { autoRetryOnTimeout: true });
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));

  const task = await createTask(env, {
    instruction: '正在推进的任务',
    timeoutSec: 600,
    requirements: { deviceId: device.id },
  });
  await ackTask(env, device, task.id);
  ageTask(env, task.id, 120);
  const record = env.hub.tasks.get(task.id);
  record.progress = { message: '正在写代码…', percent: 50, at: new Date().toISOString() };
  record._lostIdleSince = Date.now() - 10 * 60 * 1000;

  await heartbeat(env, device, { status: 'idle', load: { running: 0 }, taskIds: [] });
  assert.equal(record.status, 'running', '刚有进度的任务不能被对账误杀');
  assert.equal(record._lostIdleSince, 0, '有活动时应清空确认计时');
});

test('老版本设备心跳不带 taskIds：不做对账，任务保持 running', async (t) => {
  const env = await startTestHub(t, { autoRetryOnTimeout: true });
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));

  const task = await createTask(env, {
    instruction: '老代理不支持 taskIds 的心跳',
    timeoutSec: 600,
    requirements: { deviceId: device.id },
  });
  await ackTask(env, device, task.id);
  ageTask(env, task.id, 120);

  const res = await heartbeat(env, device, { status: 'idle', load: { running: 0 } });
  assert.equal(res.status, 200);

  const after = await getTask(env, task.id);
  assert.equal(after.status, 'running', '没有 taskIds 时不能误杀正常任务');
  assert.equal(after.attempts, 1);
});

test('设备心跳 self-report 的 taskIds 仍包含该任务：不做对账', async (t) => {
  const env = await startTestHub(t, { autoRetryOnTimeout: true });
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));

  const task = await createTask(env, {
    instruction: '设备仍在执行的任务',
    timeoutSec: 600,
    requirements: { deviceId: device.id },
  });
  await ackTask(env, device, task.id);
  ageTask(env, task.id, 120);

  const res = await heartbeat(env, device, {
    status: 'idle',
    load: { running: 1 },
    taskIds: [task.id],
  });
  assert.equal(res.status, 200);

  const after = await getTask(env, task.id);
  assert.equal(after.status, 'running');
  assert.equal(after.attempts, 1);
});

test('waiting（等主人回答）任务不会被对账误杀', async (t) => {
  const env = await startTestHub(t, { autoRetryOnTimeout: true });
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));

  const task = await createTask(env, {
    instruction: '等主人回答的任务',
    timeoutSec: 600,
    requirements: { deviceId: device.id },
  });
  await ackTask(env, device, task.id);
  const record = env.hub.tasks.get(task.id);
  record.status = 'waiting';
  record.startedAt = new Date(Date.now() - 120 * 1000).toISOString();

  const res = await heartbeat(env, device, {
    status: 'idle',
    load: { running: 0 },
    taskIds: [],
  });
  assert.equal(res.status, 200);
  assert.equal(env.hub.tasks.get(task.id).status, 'waiting', 'waiting 是正常状态，不能被回收');
});
