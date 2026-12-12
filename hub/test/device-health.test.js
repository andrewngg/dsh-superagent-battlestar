'use strict';

/**
 * 编码机实时健康（device.health）：
 * Hub 根据「在线状态 + 设备自报负载 + 任务状态 + 最近进度时间」算出 idle/ok/warn/ghost/critical，
 * 供控制台设备卡片、详情抽屉和 /api/snapshot 实时展示；异常时写入一条可去重的系统提醒。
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

async function readDevice(env, deviceId) {
  const res = await request(env.base, 'GET', `/api/devices/${deviceId}`, { headers: adminHeaders(env) });
  assert.equal(res.status, 200, res.text);
  return res.json.device || res.json;
}

function backdate(env, taskId, { startedSecAgo = 0, progressSecAgo = null } = {}) {
  const live = env.hub.tasks.get(taskId);
  const now = Date.now();
  live.startedAt = new Date(now - startedSecAgo * 1000).toISOString();
  if (progressSecAgo !== null) {
    live.progress = { ...(live.progress || {}), at: new Date(now - progressSecAgo * 1000).toISOString() };
  }
  return live;
}

test('空闲设备：health=idle，编码机会被标记 codingRole', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({
    name: 'G.Designer',
    tags: ['程序员', '编码机'],
    limits: { maxConcurrentTasks: 2 },
  }));
  await heartbeat(env, device, { runningTaskIds: [] });

  const json = await readDevice(env, device.id);
  assert.equal(json.health.risk, 'idle');
  assert.equal(json.codingRole, true);
  assert.equal(json.health.capacity.reported, 0);
  assert.equal(json.health.capacity.max, 2);
  assert.equal(json.health.currentTask, null);
  assert.match(json.health.reason, /没有执行中的任务/);
});

test('运行中任务：health=ok，带进度年龄与看门狗倒计时', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '编译 APK', timeoutSec: 600, requirements: { deviceId: device.id } });
  await ackTask(env, device, task.id);

  backdate(env, task.id, { startedSecAgo: 20, progressSecAgo: 5 });
  const liveDevice = env.hub.devices.get(device.deviceId || device.id);
  liveDevice.reportedRunning = 1;
  const json = await readDevice(env, device.id);
  assert.equal(json.health.risk, 'ok');
  assert.equal(json.health.currentTask.id, task.id);
  // quick 档预算 30 分钟（>10 分钟）→ 看门狗按预算 25% 放大到 450s（与设备端同一公式）。
  assert.equal(json.health.currentTask.stallSec, 450);
  assert.ok(json.health.currentTask.progressAgeSec >= 5);
  assert.ok(json.health.currentTask.stallInSec <= 445);
});

test('进度停滞分级：warn（≥60% 阈值）与 critical（≥阈值）', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '跑长任务', timeoutSec: 600, requirements: { deviceId: device.id } });
  await ackTask(env, device, task.id);
  const liveDevice = env.hub.devices.get(device.deviceId || device.id);
  liveDevice.reportedRunning = 1;

  backdate(env, task.id, { startedSecAgo: 300, progressSecAgo: 300 });
  let json = await readDevice(env, device.id);
  assert.equal(json.health.risk, 'warn');

  backdate(env, task.id, { startedSecAgo: 500, progressSecAgo: 500 });
  json = await readDevice(env, device.id);
  assert.equal(json.health.risk, 'critical');
  assert.match(json.health.reason, /超过看门狗阈值/);
});

test('幽灵占用：设备自报空闲但 Hub 里任务已 running 超过 90s', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ tags: ['程序员'], limits: { maxConcurrentTasks: 1 } }));
  const task = await createTask(env, { instruction: '僵尸任务', timeoutSec: 900, requirements: { deviceId: device.id } });
  await ackTask(env, device, task.id);
  assert.equal((await getTask(env, task.id)).status, 'running');

  backdate(env, task.id, { startedSecAgo: 120 });
  const liveDevice = env.hub.devices.get(device.deviceId || device.id);
  liveDevice.reportedRunning = 0;

  const json = await readDevice(env, device.id);
  assert.equal(json.health.risk, 'ghost');
  assert.match(json.health.reason, /设备自报空闲/);
});

test('健康告警去重：ghost/critical 只写一条提醒，恢复后自动删除', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ tags: ['程序员'], limits: { maxConcurrentTasks: 1 } }));
  const liveDevice = env.hub.devices.get(device.deviceId || device.id);

  const critical = {
    risk: 'critical',
    codingRole: true,
    reason: '进度已 400s 未更新，超过看门狗阈值 300s',
    currentTask: { instruction: '编译 APK', elapsedSec: 400, stallSec: 300 },
  };
  env.hub._syncDeviceHealthNotice(liveDevice, critical);
  env.hub._syncDeviceHealthNotice(liveDevice, critical);
  const withNotice = await request(env.base, 'GET', '/api/snapshot?limit=1', { headers: adminHeaders(env) });
  const notices = (withNotice.json.notices || []).filter((item) => item && item.key === `device-health:${liveDevice.id}`);
  assert.equal(notices.length, 1, '同一设备只保留一条健康提醒');
  assert.match(notices[0].detail, /编译 APK/);

  env.hub._syncDeviceHealthNotice(liveDevice, { ...critical, risk: 'ok', reason: '正在执行' });
  const after = await request(env.base, 'GET', '/api/snapshot?limit=1', { headers: adminHeaders(env) });
  assert.equal(
    (after.json.notices || []).filter((item) => item && item.key === `device-health:${liveDevice.id}`).length,
    0,
    '恢复后提醒应被删除',
  );
});
