'use strict';

/**
 * 设备侧任务自主报备（TaskReporter）：
 * 代理每个心跳把「任务阶段 / 最近活动 / 本机 CLI 是否存活 / 是否停滞」报给母机，
 * 执行器完全静默时母机也能看到进展；终态保留一段时间，便于排查「结果丢了」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTaskReporter, isProcessAlive, PHASES } = require('../lib/task-reporter');

function makeClock(start = Date.parse('2026-12-13T01:00:00Z')) {
  let value = start;
  return {
    now: () => value,
    advance(ms) { value += ms; },
  };
}

test('begin + activity：先 accepted，有真实活动后变 working', () => {
  const clock = makeClock();
  const reporter = createTaskReporter({ now: clock.now, stallMs: 60000 });
  reporter.begin({ id: 'task_a', attempt: 1, instruction: '编译 APK' });

  let [item] = reporter.snapshot();
  assert.equal(item.phase, PHASES.ACCEPTED);
  assert.equal(item.detail, '编译 APK');
  assert.equal(item.stalled, false);
  assert.equal(item.cliAlive, null);

  clock.advance(3000);
  reporter.activity('task_a', 'gradle assembleRelease');
  [item] = reporter.snapshot();
  assert.equal(item.phase, PHASES.WORKING);
  assert.equal(item.phaseLabel, '执行中');
  assert.equal(item.detail, 'gradle assembleRelease');
  assert.equal(item.progressAgeSec, 0);
});

test('静默活动不刷新最近活动时间；超过 stallMs 标记 stalled', () => {
  const clock = makeClock();
  const reporter = createTaskReporter({ now: clock.now, stallMs: 60000 });
  reporter.begin({ id: 'task_b', attempt: 1, instruction: '长任务' });
  reporter.activity('task_b', '开始');

  clock.advance(30000);
  reporter.activity('task_b', 'OpenCode 执行中（已 30s）', { silent: true });
  let [item] = reporter.snapshot();
  assert.equal(item.progressAgeSec, 30, '静默心跳不刷新活动时间');
  assert.equal(item.stalled, false);

  clock.advance(31000);
  [item] = reporter.snapshot();
  assert.equal(item.stalled, true, '超过 60s 无活动即停滞');
});

test('waiting_input 阶段不算停滞', () => {
  const clock = makeClock();
  const reporter = createTaskReporter({ now: clock.now, stallMs: 60000 });
  reporter.begin({ id: 'task_c', attempt: 1, instruction: '等一下' });
  reporter.phase('task_c', 'waiting_input', '等待扫码登录');
  clock.advance(300000);

  const [item] = reporter.snapshot();
  assert.equal(item.phase, 'waiting_input');
  assert.equal(item.stalled, false);
  assert.equal(item.detail, '等待扫码登录');
});

test('childPid/childExit：CLI 进程存活状态可被母机看见', () => {
  const clock = makeClock();
  const reporter = createTaskReporter({ now: clock.now });
  reporter.begin({ id: 'task_d', attempt: 1, instruction: '跑 CLI' });
  reporter.childPid('task_d', process.pid);

  let [item] = reporter.snapshot();
  assert.equal(item.cliPid, process.pid);
  assert.equal(item.cliAlive, true);

  reporter.childExit('task_d', 3);
  [item] = reporter.snapshot();
  assert.equal(item.exitCode, 3);
  assert.equal(item.cliAlive, true, '进程还活着时 exitCode 只是记录');
});

test('终态保留 finalTtlMs，过期后从心跳上报里移除', () => {
  const clock = makeClock();
  const reporter = createTaskReporter({ now: clock.now, finalTtlMs: 60000 });
  reporter.begin({ id: 'task_e', attempt: 2, instruction: '完成' });
  reporter.end('task_e', PHASES.COMPLETED, '构建成功');

  let [item] = reporter.snapshot();
  assert.equal(item.phase, 'completed');
  assert.equal(item.attempt, 2);
  assert.equal(item.detail, '构建成功');

  clock.advance(59000);
  assert.equal(reporter.snapshot().length, 1);
  clock.advance(2000);
  assert.equal(reporter.snapshot().length, 0);
});

test('同时任务过多时只保留最新的 maxTasks 条', () => {
  const clock = makeClock();
  const reporter = createTaskReporter({ now: clock.now });
  for (let i = 0; i < 25; i += 1) {
    reporter.begin({ id: `task_${i}`, attempt: 1, instruction: `任务 ${i}` });
    clock.advance(10);
  }
  const snapshot = reporter.snapshot();
  assert.equal(snapshot.length, 20);
  assert.equal(snapshot[snapshot.length - 1].id, 'task_24');
});

test('isProcessAlive：本进程为 true，非法 pid 为 null', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(null), null);
  assert.equal(isProcessAlive(0), null);
});

test('worker 报备持久化：入队即保存，代理重启后把未完成任务收敛为失败', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-reporter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'task-reports.json');
  const clock = makeClock();
  let changes = 0;
  const reporter = createTaskReporter({
    now: clock.now,
    stateFile,
    onChange: () => { changes += 1; },
  });

  reporter.accept({ id: 'task_queue', attempt: 2, instruction: '排队等待执行的任务' });
  assert.ok(fs.existsSync(stateFile), '入队时已落盘');
  assert.equal(changes, 1);
  let [item] = reporter.snapshot();
  assert.equal(item.phase, PHASES.ACCEPTED);
  assert.equal(item.attempt, 2);

  // 模拟代理进程重启：未终态的旧记录不能继续报「已接收/执行中」，否则 worker 模式下任务永远卡在 running。
  const restarted = createTaskReporter({ now: clock.now, stateFile });
  [item] = restarted.snapshot();
  assert.equal(item.phase, PHASES.FAILED);
  assert.match(item.error, /设备代理重启/);
  assert.match(item.detail, /任务已中断/);
  assert.equal(item.attempt, 2);
});

test('终态 output/error 随报备上报并持久化', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'butler-reporter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'task-reports.json');
  const clock = makeClock();
  const reporter = createTaskReporter({ now: clock.now, stateFile });

  reporter.begin({ id: 'task_ok', attempt: 1, instruction: '完成' });
  reporter.end('task_ok', PHASES.COMPLETED, '完成', { output: { text: '结果文本' } });
  reporter.begin({ id: 'task_bad', attempt: 1, instruction: '失败' });
  reporter.end('task_bad', PHASES.FAILED, '失败了', { output: { text: '部分输出' }, error: 'exit code 1' });

  const byId = Object.fromEntries(reporter.snapshot().map((entry) => [entry.id, entry]));
  assert.equal(byId.task_ok.phase, PHASES.COMPLETED);
  assert.deepEqual(byId.task_ok.output, { text: '结果文本' });
  assert.equal(byId.task_ok.error, undefined);
  assert.equal(byId.task_bad.phase, PHASES.FAILED);
  assert.equal(byId.task_bad.error, 'exit code 1');
  assert.deepEqual(byId.task_bad.output, { text: '部分输出' });

  const reloaded = createTaskReporter({ now: clock.now, stateFile });
  const loaded = Object.fromEntries(reloaded.snapshot().map((entry) => [entry.id, entry]));
  assert.equal(loaded.task_bad.error, 'exit code 1');
  assert.deepEqual(loaded.task_ok.output, { text: '结果文本' });
});
