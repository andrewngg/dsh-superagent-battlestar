'use strict';

/**
 * 任务自主报备（device taskReports → task.selfReport）：
 * 设备代理每个心跳上报「阶段 / 最近活动 / CLI 是否存活」，Hub 落库后控制台任务卡、
 * 任务抽屉和设备健康都能看到设备侧的真实进展；设备自报终态或 CLI 退出时健康判定为 lost。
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
  getTask,
  request,
  adminHeaders,
} = require('./_helpers');

function report(task, overrides = {}) {
  const now = Date.now();
  return {
    id: task.id,
    attempt: 1,
    phase: 'working',
    phaseLabel: '设备执行中',
    detail: '正在跑 gradle',
    startedAt: new Date(now - 30000).toISOString(),
    progressAt: new Date(now - 3000).toISOString(),
    progressAgeSec: 3,
    elapsedSec: 30,
    cliPid: 4321,
    cliAlive: true,
    ...overrides,
  };
}

async function readDevice(env, deviceId) {
  const res = await request(env.base, 'GET', `/api/devices/${deviceId}`, { headers: adminHeaders(env) });
  assert.equal(res.status, 200, res.text);
  return res.json.device || res.json;
}

test('心跳 taskReports 落库为 task.selfReport，并出现在任务详情里', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '编译 APK', timeoutSec: 600, requirements: { deviceId: device.id } });
  await ackTask(env, device, task.id);

  await heartbeat(env, device, { taskIds: [task.id], load: { running: 1 }, taskReports: [report(task)] });

  const json = await getTask(env, task.id);
  assert.equal(json.selfReport.phase, 'working');
  assert.equal(json.selfReport.phaseLabel, '设备执行中');
  assert.equal(json.selfReport.progressAgeSec, 3);
  assert.equal(json.selfReport.cliAlive, true);
  assert.match(json.selfReport.label, /设备执行中/);
});

test('阶段变化写一条 self-report 事件，同阶段重复心跳不刷事件', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '编译 APK', timeoutSec: 600, requirements: { deviceId: device.id } });
  await ackTask(env, device, task.id);

  await heartbeat(env, device, { taskIds: [task.id], load: { running: 1 }, taskReports: [report(task)] });
  await heartbeat(env, device, { taskIds: [task.id], load: { running: 1 }, taskReports: [report(task)] });
  const live = env.hub.tasks.get(task.id);
  const workingEvents = live.events.filter((event) => event.type === 'self-report');
  assert.equal(workingEvents.length, 1, '同阶段只写一条事件');

  await heartbeat(env, device, {
    taskIds: [task.id],
    load: { running: 1 },
    taskReports: [report(task, { phase: 'waiting_input', phaseLabel: '设备等待主人回答', detail: '等待扫码登录' })],
  });
  assert.equal(env.hub.tasks.get(task.id).selfReport.phase, 'waiting_input');
  const events = env.hub.tasks.get(task.id).events.filter((event) => event.type === 'self-report');
  assert.equal(events.length, 2);
  assert.match(events[1].message, /设备等待主人回答：等待扫码登录/);
});

test('旧 attempt 的报备被忽略，避免上一轮结果污染重试', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '编译 APK', timeoutSec: 600, requirements: { deviceId: device.id } });
  await ackTask(env, device, task.id);
  env.hub.tasks.get(task.id).attempts = 2;

  await heartbeat(env, device, { taskIds: [task.id], load: { running: 1 }, taskReports: [report(task, { attempt: 1 })] });
  assert.equal(env.hub.tasks.get(task.id).selfReport || null, null);

  await heartbeat(env, device, { taskIds: [task.id], load: { running: 1 }, taskReports: [report(task, { attempt: 2 })] });
  assert.equal(env.hub.tasks.get(task.id).selfReport.attempt, 2);
});

test('设备自报已完成但 Hub 仍 running：健康判定为 lost 并写提醒', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ tags: ['程序员'], limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '编译 APK', timeoutSec: 600, requirements: { deviceId: device.id } });
  await ackTask(env, device, task.id);
  const live = env.hub.tasks.get(task.id);
  live.startedAt = new Date(Date.now() - 200000).toISOString();

  await heartbeat(env, device, {
    taskIds: [task.id],
    load: { running: 1 },
    taskReports: [report(task, { phase: 'completed', phaseLabel: '设备侧已完成', detail: '构建完成', cliAlive: false, exitCode: 0 })],
  });

  const json = await readDevice(env, device.id);
  assert.equal(json.health.risk, 'lost');
  assert.match(json.health.reason, /设备侧已完成/);
  const snapshot = await request(env.base, 'GET', '/api/snapshot?limit=1', { headers: adminHeaders(env) });
  const notices = (snapshot.json.notices || []).filter((item) => item && item.key === `device-health:${device.deviceId || device.id}`);
  assert.equal(notices.length, 1);
  assert.match(notices[0].detail, /编译 APK/);
});
