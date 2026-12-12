'use strict';

/**
 * 收件箱：计划/流水线子任务的排队不再逐条打扰。
 *
 * 约定（2026-12-12 主人要求）：
 * - 主任务还在进行中时，子任务排队属于正常节奏，不在 tasks-attention 里单列；
 * - 只有子任务排了很久（2h）才在主任务上提醒一条「计划卡住了」；
 * - 主任务已失败/取消（计划没人推进）时，仍按原逻辑提示子任务卡在前置步骤。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const attentionLib = require('../lib/attention.js');

const HOUR = 60 * 60 * 1000;

function task(parts) {
  return {
    status: 'queued',
    attempts: 0,
    instructions: '',
    ...parts,
    instruction: parts.instruction || `任务 ${parts.id}`,
  };
}

function tasksMap(list) {
  return new Map(list.map((entry) => [entry.id, entry]));
}

test('主任务进行中：子任务排队不单独进收件箱', () => {
  const nowMs = Date.now();
  const parent = task({
    id: 'task_parent',
    status: 'running',
    createdAt: new Date(nowMs - 10 * 60 * 1000).toISOString(),
    instruction: '【长期目标跟进】马来文商用环境',
  });
  const step1 = task({
    id: 'task_step1',
    status: 'running',
    createdAt: new Date(nowMs - 10 * 60 * 1000).toISOString(),
  });
  const child = task({
    id: 'task_child',
    status: 'queued',
    createdAt: new Date(nowMs - 10 * 60 * 1000).toISOString(),
    parentTaskId: 'task_parent',
    planDependsOnTaskIds: ['task_step1'],
    instruction: '【流水线·第 2/3 步】本机审查',
  });

  const { items } = attentionLib.buildAttention({
    tasks: tasksMap([parent, step1, child]),
    nowMs,
  });

  assert.equal(items.some((item) => item.taskId === 'task_child'), false, '子任务不应单独出现');
  assert.equal(items.some((item) => item.id === 'task:task_parent:plan-stuck'), false, '排队时间不长时不报警');
});

test('计划排队超过 2h：只在主任务上提醒一条', () => {
  const nowMs = Date.now();
  const parent = task({
    id: 'task_parent',
    status: 'running',
    createdAt: new Date(nowMs - 3 * HOUR).toISOString(),
    instruction: '【长期目标跟进】马来文商用环境',
    goalId: 'goal_1',
  });
  const step1 = task({
    id: 'task_step1',
    status: 'running',
    createdAt: new Date(nowMs - 3 * HOUR).toISOString(),
  });
  const childA = task({
    id: 'task_child_a',
    status: 'queued',
    createdAt: new Date(nowMs - 3 * HOUR).toISOString(),
    parentTaskId: 'task_parent',
    planDependsOnTaskIds: ['task_step1'],
  });
  const childB = task({
    id: 'task_child_b',
    status: 'queued',
    createdAt: new Date(nowMs - 3 * HOUR).toISOString(),
    parentTaskId: 'task_parent',
    planDependsOnTaskIds: ['task_step1'],
  });

  const { items } = attentionLib.buildAttention({
    tasks: tasksMap([parent, step1, childA, childB]),
    nowMs,
  });

  assert.equal(items.some((item) => item.taskId === 'task_child_a'), false);
  assert.equal(items.some((item) => item.taskId === 'task_child_b'), false);
  const stuck = items.find((item) => item.id === 'task:task_parent:plan-stuck');
  assert.ok(stuck, '应有一个主任务级别的计划卡住条目');
  assert.equal(stuck.kind, 'blocked');
  assert.equal(stuck.taskId, 'task_parent');
  assert.equal(stuck.goalId, 'goal_1');
  assert.match(stuck.detail, /2 个子任务在等前置步骤/);
  assert.equal(stuck.actions[0].id, 'open');
});

test('主任务刚有活动：旧的子任务不误报「计划卡住了」', () => {
  const nowMs = Date.now();
  const parent = task({
    id: 'task_parent',
    status: 'running',
    createdAt: new Date(nowMs - 3 * HOUR).toISOString(),
    // 刚重试/刚派发过：主任务时间戳是新的
    updatedAt: new Date(nowMs - 5 * 60 * 1000).toISOString(),
  });
  const step1 = task({
    id: 'task_step1',
    status: 'running',
    createdAt: new Date(nowMs - 5 * 60 * 1000).toISOString(),
  });
  const child = task({
    id: 'task_child',
    status: 'queued',
    createdAt: new Date(nowMs - 3 * HOUR).toISOString(),
    parentTaskId: 'task_parent',
    planDependsOnTaskIds: ['task_step1'],
  });

  const { items } = attentionLib.buildAttention({
    tasks: tasksMap([parent, step1, child]),
    nowMs,
  });

  assert.equal(items.some((item) => item.taskId === 'task_child'), false);
  assert.equal(items.some((item) => item.id === 'task:task_parent:plan-stuck'), false, '主任务刚活动过，不应误报卡住');
});

test('主任务已失败：子任务仍按前置步骤提示（不吞掉）', () => {
  const nowMs = Date.now();
  const parent = task({
    id: 'task_parent',
    status: 'failed',
    finishedAt: new Date(nowMs - 20 * 60 * 1000).toISOString(),
    createdAt: new Date(nowMs - 40 * 60 * 1000).toISOString(),
    error: '执行超时',
  });
  const child = task({
    id: 'task_child',
    status: 'queued',
    createdAt: new Date(nowMs - 20 * 60 * 1000).toISOString(),
    parentTaskId: 'task_parent',
    planDependsOnTaskIds: ['task_step1_failed'],
  });
  const failedStep = task({
    id: 'task_step1_failed',
    status: 'failed',
    finishedAt: new Date(nowMs - 25 * 60 * 1000).toISOString(),
  });

  const { items } = attentionLib.buildAttention({
    tasks: tasksMap([parent, child, failedStep]),
    nowMs,
  });

  const depend = items.find((item) => item.id === 'task:task_child:depend');
  assert.ok(depend, '主任务失败后子任务应提示卡在前置步骤');
  assert.match(depend.detail, /已失败\/取消/);
});
