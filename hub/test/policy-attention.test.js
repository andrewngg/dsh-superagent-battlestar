'use strict';

/**
 * P0：版本化自主策略（Policy）、自主任务授权（Mandate）、注意力收件箱（Attention）
 * 与执行报告七态（Report）的单元测试 + 接口测试。
 *
 * 对应原型（dsh-superagent-prototype）的四条承诺：
 *  - 策略版本化：每次变更 +1 版本，决策记录当时版本；
 *  - 授权可观察：observe 模式下评估照常，但不自动执行，等人明确允许；
 *  - 面板只列需要人的事：收件箱聚合待批准/待回答/待授权/阻塞/失败；
 *  - 报告七态：progress/waiting/ready/blocked/failed/dropped 与任务状态分离。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const policyLib = require('../lib/policy.js');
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
} = require('./_helpers.js');

// ---------------------------------------------------------------- Policy 纯函数

test('策略：默认全自动，每条动作一条规则', () => {
  const policy = policyLib.defaultPolicy();
  assert.equal(policy.version, 1);
  assert.equal(policy.mode, 'auto');
  assert.equal(policy.rules.length, policyLib.POLICY_ACTIONS.length);
  for (const rule of policy.rules) {
    assert.equal(rule.enabled, true);
    assert.equal(rule.mode, 'auto');
  }
  assert.deepEqual(policy.history, []);

  const verdict = policyLib.evaluateAction(policy, 'create_task');
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.mode, 'auto');
  assert.equal(verdict.policyVersion, 1);
  assert.equal(verdict.ruleId, 'brain.create_task');
});

test('策略：observe 模式只评估不执行，禁用规则等同 observe', () => {
  const observed = policyLib.defaultPolicy();
  observed.mode = 'observe';
  const observeVerdict = policyLib.evaluateAction(observed, 'create_task');
  assert.equal(observeVerdict.allowed, false);
  assert.match(observeVerdict.reason, /观察模式/);

  const disabled = policyLib.defaultPolicy();
  disabled.rules.find((rule) => rule.action === 'create_task').enabled = false;
  const disabledVerdict = policyLib.evaluateAction(disabled, 'create_task');
  assert.equal(disabledVerdict.allowed, false);
  assert.match(disabledVerdict.reason, /停用/);

  // 未知动作一律不放行（策略白名单与大脑动作白名单分开）。
  assert.equal(policyLib.evaluateAction(disabled, 'rm_rf').allowed, false);
});

test('策略：PATCH 校验未知字段/动作/模式', () => {
  assert.equal(policyLib.validatePolicyPatch({ mode: 'sometimes' }).ok, false);
  assert.equal(policyLib.validatePolicyPatch({ rules: [{ action: 'fly' }] }).ok, false);
  assert.equal(policyLib.validatePolicyPatch({ typo: 1 }).ok, false);

  const ok = policyLib.validatePolicyPatch({
    mode: 'observe',
    rules: [{ action: 'create_task', enabled: false, mode: 'observe' }],
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, {
    mode: 'observe',
    rules: [{ action: 'create_task', enabled: false, mode: 'observe' }],
  });
});

test('策略：只有实际变化才升版本并记历史', () => {
  const base = policyLib.defaultPolicy();
  const noop = policyLib.applyPolicyPatch(base, {
    rules: [{ action: 'create_task', enabled: true, mode: 'auto' }],
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.policy.version, 1);

  const changed = policyLib.applyPolicyPatch(base, {
    mode: 'observe',
    rules: [{ action: 'consult_worker', enabled: false }],
  });
  assert.equal(changed.changed, true);
  assert.equal(changed.policy.version, 2);
  assert.equal(changed.policy.mode, 'observe');
  assert.deepEqual(changed.changedActions.sort(), ['*', 'consult_worker'].sort());
  assert.equal(changed.policy.history.length, 1);
  assert.equal(changed.policy.history[0].version, 2);
  assert.equal(changed.policy.history[0].mode, 'observe');
});

test('策略：恢复时容错，缺失规则按默认补齐', () => {
  const restored = policyLib.restorePolicy({
    version: 7,
    mode: 'observe',
    rules: [{ action: 'create_task', enabled: false }],
  });
  assert.equal(restored.version, 7);
  assert.equal(restored.mode, 'observe');
  assert.equal(restored.rules.length, policyLib.POLICY_ACTIONS.length);
  assert.equal(restored.rules.find((rule) => rule.action === 'create_task').enabled, false);
  assert.equal(restored.rules.find((rule) => rule.action === 'retry_task').enabled, true);
});

// ---------------------------------------------------------------- Attention / Report 纯函数

test('报告：七态归一化与推导', () => {
  assert.deepEqual(attentionLib.REPORT_STATUSES, [
    'progress',
    'waiting',
    'ready',
    'blocked',
    'failed',
    'dropped',
  ]);
  assert.equal(attentionLib.normalizeReport({ status: 'weird' }), null);
  assert.equal(attentionLib.normalizeReport('ready'), null);

  const report = attentionLib.normalizeReport({ status: 'blocked', note: '等上游数据' });
  assert.equal(report.status, 'blocked');
  assert.equal(report.note, '等上游数据');

  assert.equal(attentionLib.deriveReport({ status: 'completed' }), 'ready');
  assert.equal(attentionLib.deriveReport({ status: 'failed' }), 'failed');
  assert.equal(attentionLib.deriveReport({ status: 'cancelled' }), 'dropped');
  assert.equal(attentionLib.deriveReport({ status: 'waiting' }), 'waiting');
  assert.equal(attentionLib.deriveReport({ status: 'running' }), null);
  // 显式报告优先于推导。
  assert.equal(
    attentionLib.deriveReport({ status: 'completed', report: { status: 'blocked' } }),
    'blocked',
  );
});

test('收件箱：五类条目、排序、dismissed 过滤', () => {
  const nowMs = Date.now();
  const goals = new Map([
    [
      'goal_1',
      {
        id: 'goal_1',
        title: '晨间简报',
        status: 'active',
        pendingApproval: { id: 'appr_1', at: new Date(nowMs - 1000).toISOString(), reason: '到点跟进' },
      },
    ],
  ]);
  const tasks = new Map([
    [
      'task_wait',
      {
        id: 'task_wait',
        instruction: '等待输入的任务',
        status: 'waiting',
        updatedAt: new Date(nowMs - 2000).toISOString(),
        progress: { question: '选哪个方案？' },
      },
    ],
    [
      'task_hold',
      {
        id: 'task_hold',
        instruction: '自主新建的任务',
        status: 'queued',
        updatedAt: new Date(nowMs - 3000).toISOString(),
        mandate: { origin: 'brain', hold: true, holdReason: '策略观察模式', policyVersion: 2 },
      },
    ],
    [
      'task_failed',
      {
        id: 'task_failed',
        instruction: '失败的任务',
        status: 'failed',
        attempts: 2,
        maxAttempts: 2,
        autoRetry: false,
        finishedAt: new Date(nowMs - 4000).toISOString(),
        error: '设备执行失败',
      },
    ],
    [
      'task_old_failed',
      {
        id: 'task_old_failed',
        instruction: '昨天的失败任务',
        status: 'failed',
        attempts: 2,
        maxAttempts: 2,
        autoRetry: false,
        finishedAt: new Date(nowMs - 48 * 60 * 60 * 1000).toISOString(),
      },
    ],
  ]);
  const brain = { ownerAsk: { text: '要不要继续推进？', at: new Date(nowMs - 500).toISOString() } };

  const { items, counts } = attentionLib.buildAttention({ goals, tasks, brain, nowMs });
  const ids = items.map((item) => item.id);
  assert.deepEqual(
    items.map((item) => item.kind),
    ['approval', 'question', 'owner_ask', 'blocked', 'failed'],
  );
  assert.equal(counts.total, 5);
  assert.equal(counts.byKind.approval, 1);
  // 超过 24h 的失败不再打扰。
  assert.equal(ids.includes('task:task_old_failed:failed:2'), false);

  const dismissed = new Set([`task:${'task_failed'}:failed:2`]);
  const filtered = attentionLib.buildAttention({ goals, tasks, brain, nowMs, dismissed });
  assert.equal(filtered.items.some((item) => item.taskId === 'task_failed' && item.kind === 'failed'), false);
});

// ---------------------------------------------------------------- Hub 接口集成

test('接口：策略版本化 + observe 扣下自主任务 + 收件箱授权后放行', async (t) => {
  const env = await startTestHub(t);

  const initial = await request(env.base, 'GET', '/api/policy', { headers: adminHeaders(env) });
  assert.equal(initial.status, 200);
  assert.equal(initial.json.policy.version, 1);
  assert.equal(initial.json.policy.mode, 'auto');

  // 收紧为 observe：自主动作记录但不执行。
  const patched = await request(env.base, 'PATCH', '/api/policy', {
    headers: adminHeaders(env),
    body: { mode: 'observe' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.policy.version, 2);
  assert.equal(patched.json.policy.mode, 'observe');

  // 模拟大脑自主新建任务（带 inferred Mandate）。
  const task = env.hub.createTask(
    { instruction: '整理今天的任务清单', requirements: {} },
    { mandate: env.hub._buildMandate('brain') },
  );
  assert.equal(task.status, 'queued');
  assert.equal(task.mandate.hold, true);
  assert.equal(task.mandate.strength, 'inferred');
  assert.match(task.route.reason, /自主授权待确认/);

  const attention = await request(env.base, 'GET', '/api/attention', { headers: adminHeaders(env) });
  assert.equal(attention.status, 200);
  const held = attention.json.attention.items.find((item) => item.taskId === task.id);
  assert.ok(held, '收件箱应列出待授权的自主任务');
  assert.equal(held.kind, 'blocked');
  assert.equal(held.actions[0].id, 'allow');

  // 主人明确允许：任务获得 explicit 授权并被放行（无设备，仍排队等派发）。
  const allowed = await request(env.base, 'POST', `/api/tasks/${task.id}/authorize`, {
    headers: adminHeaders(env),
    body: { allowed: true },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.task.mandate.hold, false);
  assert.equal(allowed.json.task.mandate.strength, 'explicit');
  assert.equal(allowed.json.task.mandate.hand.bypass, true);
  const afterAuth = await request(env.base, 'GET', '/api/attention', { headers: adminHeaders(env) });
  assert.equal(afterAuth.json.attention.items.some((item) => item.taskId === task.id), false);

  // 恢复自动模式：版本继续递增，历史可审计。
  const restored = await request(env.base, 'PATCH', '/api/policy', {
    headers: adminHeaders(env),
    body: { mode: 'auto' },
  });
  assert.equal(restored.json.policy.version, 3);
  assert.equal(restored.json.policy.history.length, 2);

  // 快照里带 policy 与 attention（控制台首屏靠它渲染）。
  const snap = await request(env.base, 'GET', '/api/snapshot', { headers: adminHeaders(env) });
  assert.equal(snap.json.policy.version, 3);
  assert.ok(snap.json.attention && Array.isArray(snap.json.attention.items));
});

test('接口：任务可携带报告；设备结果里的报告覆盖推导', async (t) => {
  const env = await startTestHub(t);
  // 两台设备：报告任务占用一台，执行任务用另一台，互不抢并发槽。
  const deviceA = await registerDevice(env, makeManifest({ name: '设备 A' }));
  const device = await registerDevice(env, makeManifest({ name: '设备 B' }));

  // 创建时声明报告（例如上游数据未就绪，先标 blocked 等人决策）。
  const reported = await createTask(env, {
    instruction: '生成周报（等上游数据）',
    requirements: { deviceId: deviceA.deviceId },
    report: { status: 'blocked', note: '上游数据未就绪' },
  });
  assert.equal(reported.report.status, 'blocked');
  assert.equal(reported.report.label, '卡住了');

  const attention = await request(env.base, 'GET', '/api/attention', { headers: adminHeaders(env) });
  const blocked = attention.json.attention.items.find((item) => item.taskId === reported.id);
  assert.ok(blocked, '显式 blocked 报告应进入收件箱');
  assert.equal(blocked.kind, 'blocked');

  // 设备执行结果携带 ready 报告：终态推导被显式报告覆盖。
  const task = await createTask(env, {
    instruction: '整理文件夹',
    requirements: { deviceId: device.deviceId },
  });
  const acked = await ackTask(env, device, task.id);
  assert.equal(acked.status, 200);
  const result = await resultTask(env, device, task.id, {
    ok: true,
    output: { text: '完成' },
    report: { status: 'ready', note: '已整理 12 个文件' },
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.task.status, 'completed');
  assert.equal(result.json.task.report.status, 'ready');
  assert.equal(result.json.task.report.note, '已整理 12 个文件');
});

test('接口：非法策略补丁返回 400，且不产生新版本', async (t) => {
  const env = await startTestHub(t);
  const bad = await request(env.base, 'PATCH', '/api/policy', {
    headers: adminHeaders(env),
    body: { rules: [{ action: 'not_an_action', enabled: false }] },
  });
  assert.equal(bad.status, 400);
  const current = await request(env.base, 'GET', '/api/policy', { headers: adminHeaders(env) });
  assert.equal(current.json.policy.version, 1);
});

test('收件箱：管家提问带完整选项说明与查看入口', () => {
  const nowMs = Date.now();
  const longText = '反腐AI已完成全部调研并产出 design_draft.md，下一步需选定数据源方向才能继续推进开发。'.repeat(4);
  const brain = {
    ownerAsk: {
      text: longText,
      at: new Date(nowMs).toISOString(),
      options: [
        { id: 'o1', label: 'A 接大马政府 API', detail: '耗时约 3-5 天，使用真实本地数据。' },
        { id: 'o2', label: 'B 暂用 USASpending 演示', detail: '当天可上线，数据为美国联邦公开数据。' },
      ],
    },
  };
  const { items } = attentionLib.buildAttention({ goals: new Map(), tasks: new Map(), brain, nowMs });
  const item = items.find((entry) => entry.kind === 'owner_ask');
  assert.ok(item, '管家提问应进入收件箱');
  assert.equal(item.options.length, 2);
  assert.equal(item.options[0].detail, '耗时约 3-5 天，使用真实本地数据。');
  assert.equal(item.options[1].id, 'o2');
  assert.ok(item.detail.length > 100, '问题正文不应被截断到 300 字以内');
  const choose = item.actions.filter((action) => action.id === 'choose');
  assert.equal(choose.length, 2);
  assert.equal(choose[1].detail, '当天可上线，数据为美国联邦公开数据。');
  assert.ok(item.actions.some((action) => action.id === 'view' && action.label === '查看完整内容'));
});

test('收件箱：大脑后续轮次把 ownerAsk 置空时，仍未回应的提问不会从收件箱消失', () => {
  const nowMs = Date.now();
  const at = new Date(nowMs - 5 * 60 * 1000).toISOString();
  const ask = {
    text: '反腐AI 需要选定数据源方向（A/B/C）',
    at,
    goalId: null,
    options: [
      { id: 'o1', label: 'A 接政府 API', detail: '真实数据，3-5 天' },
      { id: 'o2', label: 'B 用 USASpending 演示', detail: '当天可用但非大马' },
    ],
  };
  const brain = { ownerAsk: null, ownerReply: null, decisions: [{ at, ownerAsk: ask }] };

  const { items } = attentionLib.buildAttention({ tasks: new Map(), goals: new Map(), brain, nowMs });
  const item = items.find((entry) => entry.kind === 'owner_ask');
  assert.ok(item, '未回应的历史提问应回退显示在收件箱');
  assert.equal(item.options.length, 2);
  assert.equal(item.options[0].detail, '真实数据，3-5 天');

  // 主人已经回应过：不再回退显示。
  const answered = attentionLib.buildAttention({
    tasks: new Map(),
    goals: new Map(),
    brain: { ...brain, ownerReply: { at: new Date(nowMs).toISOString(), optionId: 'o1', label: 'A 接政府 API' } },
    nowMs,
  });
  assert.equal(answered.items.some((entry) => entry.kind === 'owner_ask'), false);

  // 超过 24 小时的旧提问：不再反复打扰。
  const oldAt = new Date(nowMs - 25 * 60 * 60 * 1000).toISOString();
  const stale = attentionLib.buildAttention({
    tasks: new Map(),
    goals: new Map(),
    brain: { ownerAsk: null, ownerReply: null, decisions: [{ at: oldAt, ownerAsk: { ...ask, at: oldAt } }] },
    nowMs,
  });
  assert.equal(stale.items.some((entry) => entry.kind === 'owner_ask'), false);

  // 已经点过选项/回复过的提问（answeredAt）：即使 ownerReply 已被下一轮消费，也不再出现。
  const answeredAsk = attentionLib.buildAttention({
    tasks: new Map(),
    goals: new Map(),
    brain: { ownerAsk: null, ownerReply: null, decisions: [{ at, ownerAsk: { ...ask, answeredAt: new Date(nowMs).toISOString() } }] },
    nowMs,
  });
  assert.equal(answeredAsk.items.some((entry) => entry.kind === 'owner_ask'), false);
});
