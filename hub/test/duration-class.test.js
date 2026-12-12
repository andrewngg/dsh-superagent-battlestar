'use strict';

/**
 * 时长档位（docs/LONG-TASK-PROPOSAL.md §A）：quick/long/batch 的 timeoutSec 默认值、
 * maxRunSec 单次上限、任务落盘/恢复、PATCH 改档位、以及随 run_task 下发给设备。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../../shared/protocol.js');
const {
  startTestHub,
  request,
  makeManifest,
  registerDevice,
  heartbeat,
  createTask,
  getTask,
  readStateFile,
  waitFor,
  adminHeaders,
} = require('./_helpers.js');

test('protocol：时长档位默认值与 maxRunSec 夹紧', () => {
  const quick = protocol.normalizeTaskRequest({ instruction: 'x' });
  assert.equal(quick.value.durationClass, 'quick');
  assert.equal(quick.value.timeoutSec, 300);
  assert.equal(quick.value.maxRunSec, 1800);

  const longTask = protocol.normalizeTaskRequest({ instruction: 'x', durationClass: 'long' });
  assert.equal(longTask.value.durationClass, 'long');
  assert.equal(longTask.value.timeoutSec, 1800);
  assert.equal(longTask.value.maxRunSec, 7200);

  const batch = protocol.normalizeTaskRequest({ instruction: 'x', durationClass: 'batch' });
  assert.equal(batch.value.timeoutSec, 3600);
  assert.equal(batch.value.maxRunSec, 28800);

  // 未知档位退回 quick；显式 timeoutSec 优先于档位默认值；maxRunSec 夹紧到 8 小时。
  const custom = protocol.normalizeTaskRequest({
    instruction: 'x',
    durationClass: 'nope',
    timeoutSec: 600,
    maxRunSec: 999999,
  });
  assert.equal(custom.value.durationClass, 'quick');
  assert.equal(custom.value.timeoutSec, 600);
  assert.equal(custom.value.maxRunSec, 28800);
});

test('Hub：创建长任务/批量任务带上档位字段并下发给设备', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '长任务设备', limits: { maxConcurrentTasks: 2 } }));

  const longTask = await createTask(env, {
    instruction: '批量爬取 7 天的群聊记录',
    durationClass: 'long',
  });
  assert.equal(longTask.durationClass, 'long');
  assert.equal(longTask.timeoutSec, 1800);
  assert.equal(longTask.maxRunSec, 7200);

  const batch = await createTask(env, {
    instruction: '批量整理 200 个群',
    durationClass: 'batch',
    timeoutSec: 600,
  });
  assert.equal(batch.durationClass, 'batch');
  assert.equal(batch.timeoutSec, 600, '显式 timeoutSec 优先');
  assert.equal(batch.maxRunSec, 28800);

  const beat = await heartbeat(env, device, { status: 'idle' });
  const commands = beat.json.commands.filter((command) => command.type === 'run_task');
  const longCommand = commands.find((command) => command.taskId === longTask.id);
  assert.ok(longCommand, '长任务应下发给设备');
  assert.equal(longCommand.payload.durationClass, 'long');
  assert.equal(longCommand.payload.maxRunSec, 7200);
  const batchCommand = commands.find((command) => command.taskId === batch.id);
  assert.equal(batchCommand.payload.durationClass, 'batch');
  assert.equal(batchCommand.payload.maxRunSec, 28800);
});

test('Hub：PATCH 改时长档位后持久化字段同步，任务恢复后保持档位', async (t) => {
  const env = await startTestHub(t);
  const task = await createTask(env, { instruction: '需要更长时间的任务' });
  assert.equal(task.durationClass, 'quick');

  const patched = await request(env.base, 'PATCH', `/api/tasks/${task.id}`, {
    headers: adminHeaders(env),
    body: { durationClass: 'long' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.task.durationClass, 'long');
  assert.equal(patched.json.task.timeoutSec, 1800);
  assert.equal(patched.json.task.maxRunSec, 7200);

  const snap = await getTask(env, task.id);
  assert.equal(snap.durationClass, 'long');

  // 持久化是防抖的：等 state.json 里这条任务的档位真正落盘后再校验字段。
  const state = await waitFor(async () => {
    try {
      const next = await readStateFile(env.dataDir);
      const entry = (next.tasks || []).find((item) => item.id === task.id);
      return entry && entry.durationClass === 'long' ? next : null;
    } catch {
      return null;
    }
  }, { label: 'state.json 落盘' });
  const saved = (state.tasks || []).find((item) => item.id === task.id);
  assert.ok(saved, '任务应已落盘');
  assert.equal(saved.durationClass, 'long');
  assert.equal(saved.maxRunSec, 7200);

  // 模拟重启恢复：_restoreTask 读回档位与上限。
  const restored = env.hub._restoreTask(saved);
  assert.equal(restored.durationClass, 'long');
  assert.equal(restored.maxRunSec, 7200);
  assert.equal(restored.timeoutSec, 1800);
});
