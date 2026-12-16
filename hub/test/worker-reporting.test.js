'use strict';

/**
 * worker 主动报备模式（2026-12-16）：
 * 设备在 manifest/心跳声明 reportingMode='worker' 后，Hub 派发任务时不再设置执行超时，
 * 任务状态与终态由设备通过 taskReports 主动上报驱动；旧设备行为保持原样。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  makeManifest,
  startTestHub,
  registerDevice,
  heartbeat,
  createTask,
  ackTask,
  resultTask,
  getTask,
  request,
  deviceHeaders,
  adminHeaders,
} = require('./_helpers');

function report(task, overrides = {}) {
  return {
    id: task.id,
    attempt: 1,
    phase: 'working',
    phaseLabel: '设备执行中',
    detail: '正在执行',
    startedAt: new Date(Date.now() - 3000).toISOString(),
    progressAgeSec: 1,
    elapsedSec: 3,
    ...overrides,
  };
}

function postReports(env, device, reports) {
  return request(env.base, 'POST', `/api/devices/${device.deviceId}/task-reports`, {
    headers: deviceHeaders(device),
    body: { reports },
  });
}

test('worker 模式：派发后 Hub 不设执行超时，状态由设备主动报备驱动', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ reportingMode: 'worker', limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, {
    instruction: '生成周报',
    timeoutSec: 1,
    requirements: { deviceId: device.id },
  });
  const live = env.hub.tasks.get(task.id);
  assert.equal(live.reportingMode, 'worker');
  assert.equal(live.status, 'assigned');
  const timers = env.hub._timers.get(task.id) || {};
  assert.ok(!timers.timeout, 'worker 任务不应有 Hub 执行超时计时器');
  assert.ok(timers.ack, '命令未确认前仍保留 ack 计时器');

  const working = await postReports(env, device, [report(live, { phase: 'working', attempt: live.attempts })]);
  assert.equal(working.status, 200, working.text);
  assert.equal(working.json.applied, 1);
  let json = await getTask(env, task.id);
  assert.equal(json.status, 'running');
  assert.equal(json.selfReport.phase, 'working');

  const waiting = await postReports(env, device, [
    report(live, { phase: 'waiting_input', attempt: live.attempts, detail: '等待主人回答' }),
  ]);
  assert.equal(waiting.status, 200, waiting.text);
  json = await getTask(env, task.id);
  assert.equal(json.status, 'waiting');

  const done = await postReports(env, device, [
    report(live, {
      phase: 'completed',
      attempt: live.attempts,
      detail: '已完成',
      output: { text: '报告已生成' },
    }),
  ]);
  assert.equal(done.status, 200, done.text);
  json = await getTask(env, task.id);
  assert.equal(json.status, 'completed');
  assert.equal(json.output.text, '报告已生成');
  assert.equal(json.selfReport.phase, 'completed');
});

test('worker 模式：心跳 taskReports 同样能驱动任务完成', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ reportingMode: 'worker', limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '心跳报备完成', requirements: { deviceId: device.id } });
  await ackTask(env, device, task.id);
  const live = env.hub.tasks.get(task.id);

  const res = await heartbeat(env, device, {
    status: 'busy',
    load: { running: 0 },
    taskIds: [task.id],
    taskReports: [report(live, { phase: 'completed', attempt: live.attempts, output: { text: '经心跳完成' } })],
  });
  assert.equal(res.status, 200, res.text);
  const json = await getTask(env, task.id);
  assert.equal(json.status, 'completed');
  assert.equal(json.output.text, '经心跳完成');
});

test('worker 模式：设备心跳超时不会终止任务，也不按自报空闲判丢失', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ reportingMode: 'worker', limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '离线继续执行', requirements: { deviceId: device.id } });
  await ackTask(env, device, task.id);
  const live = env.hub.tasks.get(task.id);
  assert.equal(live.status, 'running');

  env.hub.markDeviceOffline(env.hub.devices.get(device.deviceId), 'heartbeat timeout');
  assert.equal(live.status, 'running', '心跳超时不应结束 worker 任务');

  await heartbeat(env, device, { status: 'idle', load: { running: 0 }, taskIds: [] });
  const deviceObj = env.hub.devices.get(device.deviceId);
  live.startedAt = new Date(Date.now() - 200000).toISOString();
  live._lostIdleSince = Date.now() - 120000;
  const lost = env.hub._reconcileLostDeviceTasks(deviceObj);
  assert.equal(lost, 0);
  assert.equal(live.status, 'running');
});

test('旧设备行为不变：设备离线仍按原逻辑处理任务', async (t) => {
  const env = await startTestHub(t);
  const legacy = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '旧设备任务', requirements: { deviceId: legacy.id } });
  await ackTask(env, legacy, task.id);
  const live = env.hub.tasks.get(task.id);
  assert.equal(live.reportingMode, '');
  env.hub.markDeviceOffline(env.hub.devices.get(legacy.deviceId), 'heartbeat timeout');
  assert.notEqual(live.status, 'running');
  const snapshot = await request(env.base, 'GET', '/api/snapshot?limit=1', { headers: adminHeaders(env) });
  assert.equal(snapshot.status, 200);
});

test('worker 模式：设备上报失败不触发 Hub 自动重排', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ reportingMode: 'worker', limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, {
    instruction: '会失败的任务',
    timeoutSec: 30,
    requirements: { deviceId: device.id },
  });
  await ackTask(env, device, task.id);
  const live = env.hub.tasks.get(task.id);
  const before = live.attempts;
  const res = await resultTask(env, device, task.id, {
    ok: false,
    attempt: live.attempts,
    error: 'timeout: 设备自报超时',
    output: { text: '部分输出' },
  });
  assert.equal(res.status, 200, res.text);
  const json = await getTask(env, task.id);
  assert.equal(json.status, 'failed');
  assert.equal(env.hub.tasks.get(task.id).attempts, before);
  assert.equal(json.error, 'timeout: 设备自报超时');
});
