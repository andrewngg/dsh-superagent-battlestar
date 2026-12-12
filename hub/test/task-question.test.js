'use strict';

/**
 * P0-5：任务完成后的主人提问。
 *
 * 用户反馈（task_ocr3alna）：执行设备在结果结尾问「要我按这个修正版直接生成完整实现指令吗？」，
 * 但任务已完成、没有任何回答入口，只能翻任务抽屉手动续做。
 *
 * 约定：
 *  - Hub 从 completed 任务的输出结尾识别「明确问主人」的那一句，存成 task.pendingQuestion；
 *  - 注意力收件箱给出 是 / 否 / 其它 三个动作；
 *  - POST /api/tasks/:id/reply-question：是/其它 生成跟进任务自动继续，否 只关闭提问。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const ownerQuestion = require('../lib/owner-question.js');
const attentionLib = require('../lib/attention.js');
const {
  startTestHub,
  request,
  makeManifest,
  registerDevice,
  createTask,
  ackTask,
  resultTask,
  adminHeaders,
  getTask,
} = require('./_helpers.js');

const ASK = '要我按这个修正版直接生成完整实现指令（供转任务）吗？';

// ---------------------------------------------------------------- 纯函数

test('提问识别：只认输出结尾问主人的那一句', () => {
  const detected = ownerQuestion.detectOwnerQuestion({
    text: `已按你的要求改好了修正版，改动点如下：\n- 收件箱加提问入口\n- 任务抽屉显示提问\n\n${ASK}`,
  });
  assert.ok(detected, '结尾的提问应被识别');
  assert.equal(detected.text, ASK);
  assert.equal(detected.options.length, 3);
  assert.deepEqual(detected.options.map((item) => item.id), ['yes', 'no', 'other']);
  assert.equal(detected.answeredAt, null);
  assert.equal(ownerQuestion.isPending(detected), true);

  // 普通陈述、代码行、URL、无问号的疑问句都不算。
  assert.equal(ownerQuestion.detectOwnerQuestion({ text: '已完成全部修改，没有其它问题。' }), null);
  assert.equal(ownerQuestion.detectOwnerQuestion({ text: 'const a = 1; // 要不要继续？' }), null);
  assert.equal(ownerQuestion.detectOwnerQuestion({ text: '见 https://example.com/要吗?' }), null);
  assert.equal(ownerQuestion.detectOwnerQuestion({ text: '这样可以吗' }), null);
  // 代码块里的问号不当作提问。
  assert.equal(ownerQuestion.detectOwnerQuestion({ text: '示例：\n```\n# 要我继续吗？\n```\n' }), null);
});

test('提问识别：markdown 与 text 两种输出形态都支持', () => {
  assert.equal(ownerQuestion.detectOwnerQuestion({ markdown: `报告写好了。\n\n${ASK}` }).text, ASK);
  assert.equal(ownerQuestion.detectOwnerQuestion({ text: '报告写好了。', markdown: `${ASK}` }).text, ASK);
});

test('提问回答：choice 归一化与指令拼装', () => {
  assert.equal(ownerQuestion.normalizeChoice('yes'), 'yes');
  assert.equal(ownerQuestion.normalizeChoice('NO'), 'no');
  assert.equal(ownerQuestion.normalizeChoice('other'), 'other');
  assert.equal(ownerQuestion.normalizeChoice('随便'), null);

  const question = ownerQuestion.detectOwnerQuestion({ text: ASK });
  const yes = ownerQuestion.buildReplyInstruction(question, 'yes');
  assert.match(yes, /是/);
  assert.match(yes, /继续/);
  const no = ownerQuestion.buildReplyInstruction(question, 'no');
  assert.match(no, /否/);
  const other = ownerQuestion.buildReplyInstruction(question, 'other', '先只改文案，不动逻辑');
  assert.match(other, /先只改文案，不动逻辑/);
});

test('收件箱：完成任务带提问时给出 是/否/其它 三个动作', () => {
  const nowMs = Date.now();
  const task = {
    id: 'task_q1',
    instruction: '帮我评审这份方案',
    status: 'completed',
    goalId: 'goal_1',
    createdAt: new Date(nowMs - 60000).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    pendingQuestion: ownerQuestion.detectOwnerQuestion({ text: ASK }, { now: new Date(nowMs).toISOString() }),
  };
  const { items } = attentionLib.buildAttention({
    tasks: new Map([['task_q1', task]]),
    goals: new Map(),
    brain: null,
    nowMs,
  });
  const item = items.find((entry) => entry.id.startsWith('task:task_q1:owner-question'));
  assert.ok(item, '任务提问应进入收件箱');
  assert.equal(item.kind, 'question');
  assert.equal(item.detail, ASK);
  const ids = item.actions.map((action) => action.id);
  assert.deepEqual(ids, ['answer-yes', 'answer-no', 'answer-other', 'open']);

  // 回答过之后不再出现在收件箱。
  const answered = {
    ...task,
    pendingQuestion: { ...task.pendingQuestion, answeredAt: new Date(nowMs).toISOString(), answeredChoice: 'yes' },
  };
  const after = attentionLib.buildAttention({
    tasks: new Map([['task_q1', answered]]),
    goals: new Map(),
    brain: null,
    nowMs,
  });
  assert.equal(after.items.some((entry) => String(entry.id).includes('owner-question')), false);
});

// ---------------------------------------------------------------- 接口

/** 创建任务 → 设备领取 → 设备用带提问的结果完成。 */
async function completeWithQuestion(env, device, instruction = '帮我评审这份方案') {
  const task = await createTask(env, {
    instruction,
    requirements: { deviceId: device.deviceId },
  });
  const acked = await ackTask(env, device, task.id);
  assert.equal(acked.status, 200);
  const result = await resultTask(env, device, task.id, {
    ok: true,
    output: { text: `方案评审已完成，主要结论有两条。\n\n${ASK}` },
  });
  assert.equal(result.status, 200);
  return result.json.task;
}

test('接口：任务完成时识别结尾提问并持久化', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '设备 A' }));

  const task = await completeWithQuestion(env, device);
  assert.equal(task.status, 'completed');
  assert.ok(task.pendingQuestion, 'completed 任务应带 pendingQuestion');
  assert.equal(task.pendingQuestion.text, ASK);
  assert.equal(task.pendingQuestion.answeredAt, null);
  assert.equal(task.pendingQuestion.replyTaskId, null);

  // 收件箱里能看到，并且带有回答动作。
  const attention = await request(env.base, 'GET', '/api/attention', { headers: adminHeaders(env) });
  assert.equal(attention.status, 200);
  const item = attention.json.attention.items.find((entry) => entry.taskId === task.id
    && entry.kind === 'question'
    && entry.actions.some((action) => action.id === 'answer-yes'));
  assert.ok(item, '收件箱应有该任务的提问条目');
  assert.equal(item.detail, ASK);

  // 落盘后重启仍保留（taskToJson → serializeState → restore）。
  const stored = await getTask(env, task.id);
  assert.equal(stored.pendingQuestion.text, ASK);
});

test('接口：回答「是」生成跟进任务自动继续', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '设备 A' }));
  const task = await completeWithQuestion(env, device);

  const res = await request(env.base, 'POST', `/api/tasks/${task.id}/reply-question`, {
    headers: adminHeaders(env),
    body: { choice: 'yes' },
  });
  assert.equal(res.status, 200);
  const answered = res.json.task;
  assert.ok(answered.pendingQuestion.answeredAt, '应记录回答时间');
  assert.equal(answered.pendingQuestion.answeredChoice, 'yes');
  assert.ok(res.json.followUp, '回答「是」应生成跟进任务');

  const followUp = res.json.followUp;
  assert.equal(followUp.status, 'assigned');
  assert.equal(followUp.threadId, task.threadId, '跟进任务应接在同一线索上');
  assert.equal(followUp.replyToTaskId, task.id);
  assert.equal(followUp.context.previousOutput.includes(ASK), true, '跟进任务应带上一轮输出');
  assert.match(followUp.instruction, /是/);
  assert.equal(answered.pendingQuestion.replyTaskId, followUp.id);

  // 已回答 → 收件箱不再出现；重复回答被拒绝。
  const attention = await request(env.base, 'GET', '/api/attention', { headers: adminHeaders(env) });
  assert.equal(attention.json.attention.items.some((entry) => entry.taskId === task.id
    && entry.actions.some((action) => action.id === 'answer-yes')), false);
  const again = await request(env.base, 'POST', `/api/tasks/${task.id}/reply-question`, {
    headers: adminHeaders(env),
    body: { choice: 'no' },
  });
  assert.equal(again.status, 409);
});

test('接口：回答「否」只关闭提问，不生成任务', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '设备 A' }));
  const task = await completeWithQuestion(env, device);
  const before = (await request(env.base, 'GET', '/api/tasks', { headers: adminHeaders(env) })).json.tasks.length;

  const res = await request(env.base, 'POST', `/api/tasks/${task.id}/reply-question`, {
    headers: adminHeaders(env),
    body: { choice: 'no' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.followUp, null);
  assert.equal(res.json.task.pendingQuestion.answeredChoice, 'no');

  const after = (await request(env.base, 'GET', '/api/tasks', { headers: adminHeaders(env) })).json.tasks.length;
  assert.equal(after, before, '回答「否」不应新增任务');
});

test('接口：回答「其它」带上文本继续，缺文本返回 400', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '设备 A' }));
  const task = await completeWithQuestion(env, device);

  const missing = await request(env.base, 'POST', `/api/tasks/${task.id}/reply-question`, {
    headers: adminHeaders(env),
    body: { choice: 'other', text: '   ' },
  });
  assert.equal(missing.status, 400);

  const bad = await request(env.base, 'POST', `/api/tasks/${task.id}/reply-question`, {
    headers: adminHeaders(env),
    body: { choice: 'maybe' },
  });
  assert.equal(bad.status, 400);

  const res = await request(env.base, 'POST', `/api/tasks/${task.id}/reply-question`, {
    headers: adminHeaders(env),
    body: { choice: 'other', text: '先只改文案，不动逻辑' },
  });
  assert.equal(res.status, 200);
  assert.ok(res.json.followUp);
  assert.match(res.json.followUp.instruction, /先只改文案，不动逻辑/);
  assert.equal(res.json.task.pendingQuestion.answeredChoice, 'other');
});

test('接口：没有提问的任务回答返回 409', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '设备 A' }));
  const task = await createTask(env, {
    instruction: '整理文件夹',
    requirements: { deviceId: device.deviceId },
  });
  await ackTask(env, device, task.id);
  const result = await resultTask(env, device, task.id, { ok: true, output: { text: '已整理 12 个文件。' } });
  assert.equal(result.json.task.pendingQuestion, null);

  const res = await request(env.base, 'POST', `/api/tasks/${task.id}/reply-question`, {
    headers: adminHeaders(env),
    body: { choice: 'yes' },
  });
  assert.equal(res.status, 409);
});
