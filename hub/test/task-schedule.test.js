'use strict';

/**
 * 定时任务（notBefore）：指令里写「请在 2026-12-03 09:30 执行 …」时，
 * 任务应先排队、到点再派发，而不是凌晨直接丢给手机（task_ywgh3iza 复盘）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  formatScheduledAt,
  normalizeNotBefore,
  parseScheduledTime,
} = require('../lib/task-schedule');
const {
  startTestHub,
  makeManifest,
  registerDevice,
  heartbeat,
  createTask,
  request,
  adminHeaders,
} = require('./_helpers');

function atLocal(year, month, day, hour, minute) {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

test('parseScheduledTime：识别显式日期时间', () => {
  const now = atLocal(2026, 12, 1, 20, 0);
  const hit = parseScheduledTime('请在 2026-12-03 09:30 执行投递，只做 1 个岗位。', now);
  assert.ok(hit, '应识别到显式日期');
  assert.equal(hit.at, atLocal(2026, 12, 3, 9, 30));
  assert.equal(hit.source, 'instruction');
  assert.match(hit.text, /2026-12-03 09:30/);
});

test('parseScheduledTime：识别「明天/明早」相对时间与下午换算', () => {
  const now = atLocal(2026, 12, 1, 20, 0);
  const tomorrow = parseScheduledTime('明天 09:30 打开 Jobstreet 投递简历', now);
  assert.ok(tomorrow);
  assert.equal(tomorrow.at, atLocal(2026, 12, 2, 9, 30));

  const afternoon = parseScheduledTime('请在 2026-12-05 下午 3:30 处理', now);
  assert.ok(afternoon);
  assert.equal(afternoon.at, atLocal(2026, 12, 5, 15, 30));

  const tomorrowAfternoon = parseScheduledTime('明天下午 3:30 跑一次检查', now);
  assert.ok(tomorrowAfternoon);
  assert.equal(tomorrowAfternoon.at, atLocal(2026, 12, 2, 15, 30));
});

test('parseScheduledTime：过去时间、超范围和普通文本不误判', () => {
  const now = atLocal(2026, 12, 1, 20, 0);
  assert.equal(parseScheduledTime('请在 2026-01-01 09:30 执行', now), null);
  assert.equal(parseScheduledTime('请在 2027-12-03 09:30 执行', now), null);
  assert.equal(parseScheduledTime('搜索 Senior AI Engineer 岗位并截图', now), null);
  assert.equal(parseScheduledTime('每天 09:30 跟进求职目标', now), null);
  assert.equal(parseScheduledTime('', now), null);
});

test('formatScheduledAt / normalizeNotBefore：格式与边界', () => {
  const now = atLocal(2026, 12, 1, 20, 0);
  const at = atLocal(2026, 12, 3, 9, 30);
  assert.equal(formatScheduledAt(at), '2026-12-03 09:30');
  assert.deepEqual(normalizeNotBefore(at, now), { ok: true, ms: at });
  assert.deepEqual(normalizeNotBefore(new Date(at), now), { ok: true, ms: at });
  assert.deepEqual(normalizeNotBefore('2026-12-03 09:30', now), { ok: true, ms: at });
  assert.deepEqual(normalizeNotBefore(new Date(at).toISOString(), now), { ok: true, ms: at });
  assert.equal(normalizeNotBefore('', now).ms, null);
  assert.equal(normalizeNotBefore(now - 60 * 1000, now).ok, false, '过去时间应拒绝');
  assert.equal(normalizeNotBefore(now + 40 * 24 * 3600 * 1000, now).ok, false, '超过 30 天应拒绝');
  assert.equal(normalizeNotBefore('not-a-date', now).ok, false);
});

test('createTask：指令里的未来时间会先排队，不立即派发；到点后自动派发', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: 'PC 工作机' }));
  await heartbeat(env, device);

  const task = await createTask(env, {
    instruction: '请在明天 09:30 在电脑上执行只读检查，不要现在执行。',
    requirements: { deviceId: device.id },
  });
  assert.equal(task.status, 'queued');
  assert.equal(task.assignedDeviceId, null, '定时任务未到点不应派发');
  assert.ok(task.notBefore, '快照应返回 notBefore ISO 时间');
  assert.ok(Date.parse(task.notBefore) > Date.now());
  const scheduledEvent = (task.events || []).find((event) => event.type === 'scheduled');
  assert.ok(scheduledEvent, '应有 scheduled 事件');
  assert.match(scheduledEvent.message, /定时任务/);

  // 直接把 notBefore 改成已到点，模拟定时器触发。
  const raw = env.hub.tasks.get(task.id);
  raw.notBefore = Date.now() - 1000;
  env.hub.runScheduledTasks();
  const after = env.hub.taskToJson(env.hub.tasks.get(task.id));
  assert.equal(after.notBefore, null, '到点后应清空 notBefore');
  assert.equal(after.assignedDeviceId, device.id, '到点后应派发给设备');

  const polled = await request(env.base, 'GET', `/api/tasks/${task.id}`, { headers: adminHeaders(env) });
  assert.equal(polled.status, 200);
  assert.equal(polled.json.task.notBefore, null);
});

test('createTask：显式 notBefore 生效，非法值 400，重启恢复保留', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: 'PC 工作机' }));
  await heartbeat(env, device);

  const when = Date.now() + 90 * 60 * 1000;
  const task = await createTask(env, {
    instruction: '只读检查一个东西',
    notBefore: new Date(when).toISOString(),
    requirements: { deviceId: device.id },
  });
  assert.equal(task.status, 'queued');
  assert.ok(Math.abs(Date.parse(task.notBefore) - when) < 2000, '应使用显式 notBefore');

  const bad = await request(env.base, 'POST', '/api/tasks', {
    headers: adminHeaders(env),
    body: { instruction: 'x', notBefore: 'not-a-date' },
  });
  assert.equal(bad.status, 400);

  const restored = env.hub._restoreTask({
    ...env.hub.tasks.get(task.id),
    notBefore: task.notBefore,
  });
  assert.ok(restored.notBefore, '重启恢复应保留 notBefore');
  assert.equal(restored.notBefore, Date.parse(task.notBefore));
});

test('长期目标：未来定时任务不占用 runningTaskId；到点后才登记', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: 'PC 工作机' }));
  await heartbeat(env, device);

  const created = await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: { title: '求职', deviceId: device.id },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const goal = created.json.goal;

  const scheduled = await createTask(env, {
    instruction: '请在明天 09:30 在电脑上执行只读检查，不要现在执行。',
    goalId: goal.id,
    requirements: { deviceId: device.id },
  });
  assert.equal(scheduled.status, 'queued');
  assert.equal(env.hub.goals.get(goal.id).runningTaskId, null, '未来定时任务不应占用 runningTaskId');

  // 归属目标的定时任务不应卡住「立即跟进」。
  const check = await request(env.base, 'POST', `/api/goals/${goal.id}/check`, {
    headers: adminHeaders(env),
    body: {},
  });
  assert.equal(check.status, 200, JSON.stringify(check.json));

  // 用第二个目标验证到点后的登记行为。
  const created2 = await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: { title: '求职 2', deviceId: device.id },
  });
  const goal2 = created2.json.goal;
  const scheduled2 = await createTask(env, {
    instruction: '请在明天 09:30 在电脑上执行只读检查，不要现在执行。',
    goalId: goal2.id,
    requirements: { deviceId: device.id },
  });
  assert.equal(env.hub.goals.get(goal2.id).runningTaskId, null);

  const raw = env.hub.tasks.get(scheduled2.id);
  raw.notBefore = Date.now() - 1000;
  env.hub.runScheduledTasks();
  assert.equal(env.hub.tasks.get(scheduled2.id).notBefore, null);
  assert.equal(env.hub.goals.get(goal2.id).runningTaskId, scheduled2.id, '到点后应登记为目标的执行任务');
});

test('定时任务不触发长任务拆分：未来 notBefore 不会被 Agnes 拆分并立即执行', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: 'PC 工作机' }));
  await heartbeat(env, device);

  // 旧逻辑里 timeoutSec=1800 会触发自动拆分，而 createPlanTask 不处理 notBefore，
  // 会把「明早 09:30」的投递计划立刻派发出去。
  const when = Date.now() + 90 * 60 * 1000;
  const task = await createTask(env, {
    instruction: '按步骤完成求职投递：打开 App，依次处理推荐岗位，记录结果，结束后汇报。',
    notBefore: new Date(when).toISOString(),
    timeoutSec: 1800,
    requirements: { deviceId: device.id },
  });

  const raw = env.hub.tasks.get(task.id);
  assert.equal(raw.isPlan, false, '未来定时任务不应在创建时被拆分');
  assert.equal(task.status, 'queued');
  assert.equal(task.assignedDeviceId, null, '定时任务未到点不应派发');
  const children = [...env.hub.tasks.values()].filter((item) => item.parentTaskId === task.id);
  assert.equal(children.length, 0, '不应产生计划子任务');
});

test('parseScheduledTime：历史/排队文案里的时间不算定时执行', () => {
  const now = atLocal(2026, 12, 3, 22, 0);
  const nightly = [
    '【每日夜间总结】日期：2026-12-03',
    '上次结论：执行失败：排队超时（6h 内没有可用设备），最后排队原因：定时等待：2026-12-04 09:30 后派发',
  ].join('\n');
  assert.equal(parseScheduledTime(nightly, now), null, '不应把历史排队时间当成任务执行时间');
  // 正文里真正写的执行时间仍要识别。
  const real = parseScheduledTime(
    '请在 2026-12-04 09:30 执行投递\n上次结论：排队超时，定时等待：2026-12-05 09:30 后派发',
    now,
  );
  assert.ok(real);
  assert.equal(real.at, atLocal(2026, 12, 4, 9, 30));
});

test('系统任务（夜间总结/目标跟进）不会被正文里的历史时间排到未来', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: 'PC 工作机' }));
  await heartbeat(env, device);

  const noise = '上次结论：执行失败：排队超时（6h 内没有可用设备），最后排队原因：定时等待：2026-12-04 09:30 后派发';
  const direct = env.hub.createTask(
    { instruction: `【每日夜间总结】\n${noise}`, requirements: { deviceId: device.id } },
    { autoSchedule: false },
  );
  assert.equal(direct.notBefore, null, 'internal.autoSchedule=false 的任务不应被定时');

  // 从 HTTP 建普通任务：叙述片段会被剔除，不会把任务排到历史时间。
  const viaApi = await createTask(env, {
    instruction: `【每日夜间总结】\n${noise}`,
    requirements: { deviceId: device.id },
  });
  assert.equal(viaApi.notBefore, null);

  const created = await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: { title: '求职', deviceId: device.id },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const goal = created.json.goal;
  env.hub.goals.get(goal.id).lastSummary = noise;

  const check = await request(env.base, 'POST', `/api/goals/${goal.id}/check`, {
    headers: adminHeaders(env),
    body: {},
  });
  assert.equal(check.status, 200, JSON.stringify(check.json));
  assert.equal(check.json.task.notBefore, null, '目标跟进任务不应被历史时间定时');

  env.hub.nightlyReviewEnabled = true;
  const review = env.hub.runNightlyReview(Date.now(), { force: true });
  assert.ok(review, '应创建夜间总结任务');
  assert.equal(review.notBefore, null, '夜间总结任务不应被历史时间定时');
});
