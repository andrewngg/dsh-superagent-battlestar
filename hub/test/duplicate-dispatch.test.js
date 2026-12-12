'use strict';

/**
 * P0 回归：同一台目标主机已有近似相同的任务在运行时，Hub 不得再派发重复任务。
 *
 * 事故背景：task_9k83xyx4 是长线开发任务，超时失败后同类任务被反复提交给
 * Workforce 主机；主机只按 taskId 去重，于是逐条接收、占满并发槽，后续任务报错。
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
  waitFor,
} = require('./_helpers');

function commandList(res) {
  return (res && res.json && res.json.commands) || [];
}

function idleBeat(device, max = 2) {
  return { status: 'idle', load: { running: 0, max } };
}

test('同一主机已有近似任务在运行时，重复派发被拒绝并记入提醒', async (t) => {
  const env = await startTestHub(t, { ackTimeoutMs: 5000, autoRetryOnTimeout: false });
  const device = await registerDevice(env, makeManifest({ name: 'Workforce', limits: { maxConcurrentTasks: 2 } }));
  const instruction = '在 Workhorse 主机执行长线开发任务：实现反腐AI数据采集模块并提交代码';

  const first = await createTask(env, { instruction, requirements: { model: 'deepseek-chat' } });
  const beat = await heartbeat(env, device, idleBeat(device));
  assert.equal(commandList(beat).length, 1, '首个任务应正常派发');
  await ackTask(env, device, first.id);
  assert.equal((await getTask(env, first.id)).status, 'running');

  const second = await createTask(env, { instruction, requirements: { model: 'deepseek-chat' } });
  // 触发一次派发：此时主机的同一个任务仍在运行。
  await heartbeat(env, device, idleBeat(device));

  const rejected = await waitFor(
    async () => {
      const current = await getTask(env, second.id);
      return current.status === 'failed' ? current : null;
    },
    { label: '重复任务被拒绝' },
  );
  assert.match(String(rejected.error), /duplicate_task/);
  assert.match(String(rejected.error), /已有相同任务在运行/);
  assert.ok(
    (rejected.events || []).some((event) => /拒绝重复派发/.test(String(event.message || ''))),
    '应留下拒绝重复派发的事件',
  );
  assert.ok(
    env.hub.listNotices().some((notice) => notice.key === `duplicate-task:${second.id}`),
    '应在手机端写入「已拒绝重复派发任务」提醒',
  );

  // 原任务不受影响，继续运行。
  const stillRunning = await getTask(env, first.id);
  assert.equal(stillRunning.status, 'running');
  assert.equal(stillRunning.assignedDeviceId, device.deviceId);
});

test('context.allowDuplicate 可绕过重复派发守卫', async (t) => {
  const env = await startTestHub(t, { ackTimeoutMs: 5000, autoRetryOnTimeout: false });
  const device = await registerDevice(env, makeManifest({ name: 'Workforce', limits: { maxConcurrentTasks: 2 } }));
  const instruction = '在 Workhorse 主机部署采集脚本并跑通';

  const first = await createTask(env, { instruction, requirements: { model: 'deepseek-chat' } });
  await heartbeat(env, device, idleBeat(device));
  await ackTask(env, device, first.id);

  const second = await createTask(env, {
    instruction,
    requirements: { model: 'deepseek-chat' },
    context: { allowDuplicate: true },
  });
  const beat = await heartbeat(env, device, idleBeat(device));
  const commands = commandList(beat);
  assert.equal(commands.length, 1, '显式 allowDuplicate 时应正常派发');
  assert.equal(commands[0].taskId, second.id);
  assert.equal((await getTask(env, second.id)).status, 'assigned');
});

test('不同指令的任务不受重复派发守卫影响', async (t) => {
  const env = await startTestHub(t, { ackTimeoutMs: 5000, autoRetryOnTimeout: false });
  const device = await registerDevice(env, makeManifest({ name: 'Workforce', limits: { maxConcurrentTasks: 2 } }));

  const first = await createTask(env, {
    instruction: '在 Workhorse 主机实现反腐AI数据采集模块',
    requirements: { model: 'deepseek-chat' },
  });
  await heartbeat(env, device, idleBeat(device));
  await ackTask(env, device, first.id);

  const second = await createTask(env, {
    instruction: '写一封给客户的周报邮件，并整理本周待办清单',
    requirements: { model: 'deepseek-chat' },
  });
  const beat = await heartbeat(env, device, idleBeat(device));
  const commands = commandList(beat);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].taskId, second.id);
  const current = await getTask(env, second.id);
  assert.equal(current.status, 'assigned');
});
