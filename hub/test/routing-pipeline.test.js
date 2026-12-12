'use strict';

/**
 * 条件路由规则接入 Hub：
 * 1. 规则命中后自动展开顺序流水线（本地编程 → API 审核），后一步在排队等前一步；
 * 2. 前一步结束后，结果摘要会注入后一步指令再放行；
 * 3. 只带 apply 的规则改写 requirements/优先级（不建流水线）；
 * 4. GET/PUT /api/routing-rules 读写规则文件并热生效。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestHub,
  request,
  adminHeaders,
  makeManifest,
  registerDevice,
  createTask,
  ackTask,
  resultTask,
  getTask,
  waitFor,
} = require('./_helpers.js');

const PIPELINE_RULE = {
  id: 'coding-pipeline',
  name: '写代码流水线',
  when: { instruction: '(写|实现).*(代码|功能)' },
  pipeline: {
    workdir: 'C:/tmp/butler-pipeline/{{taskId}}',
    steps: [
      {
        name: '本地编程',
        instruction: '{{instruction}}\n先用 programmer 技能在本机实现。',
        requirements: { skills: ['programmer'] },
        timeoutSec: 300,
      },
      {
        name: 'API 一审',
        instruction: '审核第 1 步的实现，指出必须修的问题。',
        requirements: { model: 'deepseek-chat' },
        timeoutSec: 300,
      },
    ],
  },
};

const DEVICE_MANIFEST = makeManifest({
  skills: [{ id: 'programmer', name: '编程' }],
  models: [{ id: 'deepseek-chat', provider: 'deepseek' }],
});

test('流水线：规则命中 → 展开两步 → 第二步排队等第一步、结束后注入结果再放行', async (t) => {
  const env = await startTestHub(t, { routingRules: [PIPELINE_RULE] });
  const device = await registerDevice(env, DEVICE_MANIFEST);

  const parent = await createTask(env, { instruction: '帮我写代码实现一个导出功能' });
  assert.equal(parent.isPlan, true);
  assert.equal(parent.childTaskIds.length, 2);
  assert.equal(parent.pipeline.ruleId, 'coding-pipeline');
  assert.match(parent.pipeline.workdir, /butler-pipeline\/task_/);
  assert.ok(parent.events.some((event) => /routing-rule/.test(event.type)));

  const [step1Id, step2Id] = parent.childTaskIds;
  const first = await waitFor(
    async () => {
      const task = await getTask(env, step1Id);
      return task.status === 'assigned' ? task : null;
    },
    { label: '第一步派发' },
  );
  assert.match(first.instruction, /【流水线·第 1\/2 步】本地编程/);
  assert.match(first.instruction, /C:\/tmp\/butler-pipeline\/task_/);
  assert.equal(first.assignedDeviceId, device.deviceId);

  await ackTask(env, device, step1Id);
  const second = await getTask(env, step2Id);
  assert.equal(second.status, 'queued', '第二步必须等第一步结束');

  await resultTask(env, device, step1Id, { ok: true, output: { text: '实现了 exportReport()，文件 code.py' } });

  const injected = await waitFor(
    async () => {
      const task = await getTask(env, step2Id);
      return /【上一步结果】/.test(task.instruction) && task.status !== 'queued' ? task : null;
    },
    { label: '第二步注入上一步结果并派发' },
  );
  assert.match(injected.instruction, /【流水线·第 2\/2 步】API 一审/);
  assert.match(injected.instruction, /【上一步结果】第 1 步「本地编程」状态：completed/);
  assert.match(injected.instruction, /实现了 exportReport\(\)/);
  assert.ok(injected.events.some((event) => event.type === 'pipeline.context'));
  assert.equal(injected.assignedDeviceId, device.deviceId);

  await ackTask(env, device, step2Id);
  await resultTask(env, device, step2Id, { ok: true, output: { text: '审核通过' } });

  const parentDone = await waitFor(
    async () => {
      const task = await getTask(env, parent.id);
      return task.status === 'completed' ? task : null;
    },
    { label: '流水线父任务完成' },
  );
  assert.match(parentDone.output.text, /2 步流水线已结束/);
});

test('流水线：第一步失败时不放行第二步', async (t) => {
  const env = await startTestHub(t, { routingRules: [PIPELINE_RULE] });
  const device = await registerDevice(env, DEVICE_MANIFEST);
  const parent = await createTask(env, { instruction: '写代码实现登录功能' });
  const [step1Id, step2Id] = parent.childTaskIds;

  await waitFor(
    async () => ((await getTask(env, step1Id)).status === 'assigned' ? true : null),
    { label: '第一步派发' },
  );
  await ackTask(env, device, step1Id);
  await resultTask(env, device, step1Id, { ok: false, error: '本机没有安装依赖' });

  const failed = await waitFor(
    async () => {
      const task = await getTask(env, step1Id);
      return task.status === 'failed' ? task : null;
    },
    { label: '第一步失败' },
  );
  assert.match(failed.error, /依赖/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const second = await getTask(env, step2Id);
  assert.equal(second.status, 'queued', '前一步失败时后续步骤保持在排队');
});

test('apply 规则：只改写 requirements 与优先级，不建流水线', async (t) => {
  const env = await startTestHub(t, {
    routingRules: [{
      id: 'pin-programmer',
      name: '代码任务固定本机',
      when: { instruction: '重构|重构代码' },
      apply: { requirements: { skills: ['programmer'] }, timeoutSec: 900 },
    }],
  });
  await registerDevice(env, DEVICE_MANIFEST);
  const task = await createTask(env, { instruction: '重构代码里的导出逻辑' });
  assert.equal(task.isPlan, false);
  assert.deepEqual(task.requirements.skills, ['programmer']);
  assert.equal(task.timeoutSec, 900);
  assert.ok(
    task.events.some((event) => event.type === 'routing-rule' && /代码任务固定本机/.test(event.message)),
    '任务事件里要能看到命中的规则',
  );
});

test('POST /api/tasks 带 pipeline:false 时不被规则展开（运维任务逃生门）', async (t) => {
  const env = await startTestHub(t, { routingRules: [PIPELINE_RULE] });
  await registerDevice(env, DEVICE_MANIFEST);
  const task = await createTask(env, {
    instruction: '实现一个脚本并写代码说明',
    pipeline: false,
    requirements: { deviceId: DEVICE_MANIFEST.id },
  });
  assert.equal(task.isPlan, false);
  assert.ok(
    !task.events.some((event) => event.type === 'routing-rule'),
    '跳过展开时不应写 routing-rule 事件',
  );
});

test('流水线步骤不会被「本机」字样劫持：设备只认步骤 requirements', async (t) => {
  const env = await startTestHub(t, { routingRules: [PIPELINE_RULE] });
  // 一台名字+标签都是「本机」的设备（模拟母机），它没有 programmer 技能。
  await registerDevice(env, makeManifest({ name: '本机', tags: ['本机'], skills: [], models: [] }));
  const coder = await registerDevice(env, DEVICE_MANIFEST);

  const parent = await createTask(env, {
    // 带 python/文件后缀 → 会触发电脑侧指令守卫；步骤仍应留在有 programmer 技能的设备。
    instruction: '写代码实现一个导出功能，用 python 脚本把 data 目录的 csv 合并成 xlsx',
  });
  const step1Id = parent.childTaskIds[0];
  const first = await waitFor(
    async () => {
      const task = await getTask(env, step1Id);
      return task.status === 'assigned' ? task : null;
    },
    { label: '第一步派发到有 programmer 技能的设备' },
  );
  assert.equal(first.assignedDeviceId, coder.deviceId);
  assert.equal(first.requirements.deviceId, null, '步骤文案里的「本机」不应写进 requirements.deviceId');
  assert.deepEqual(first.requirements.skills, ['programmer']);
});

test('GET/PUT /api/routing-rules：写文件后立即生效、非法规则被拒绝', async (t) => {
  const env = await startTestHub(t);
  const empty = await request(env.base, 'GET', '/api/routing-rules', { headers: adminHeaders(env) });
  assert.equal(empty.status, 200);
  assert.equal(empty.json.exists, false);
  assert.deepEqual(empty.json.rules, []);
  assert.match(empty.json.file, /routing-rules\.json$/);

  const bad = await request(env.base, 'PUT', '/api/routing-rules', {
    headers: adminHeaders(env),
    body: { rules: [{ id: 'bad', when: { instruction: '[未闭合' }, apply: { requirements: { tags: ['a'] } } }] },
  });
  assert.equal(bad.status, 400);

  const put = await request(env.base, 'PUT', '/api/routing-rules', {
    headers: adminHeaders(env),
    body: { rules: [PIPELINE_RULE] },
  });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.rules.length, 1);
  assert.equal(put.json.exists, true);

  // 写入后热生效：紧接着建任务就应展开成流水线。
  const device = await registerDevice(env, DEVICE_MANIFEST);
  const created = await createTask(env, { instruction: '写代码实现批量导出' });
  assert.equal(created.isPlan, true);
  assert.equal(created.childTaskIds.length, 2);

  const again = await request(env.base, 'GET', '/api/routing-rules', { headers: adminHeaders(env) });
  assert.equal(again.status, 200);
  assert.equal(again.json.rules[0].pipeline.steps.length, 2);
  // GET 要把 RegExp 还原成源码，方便直接看清规则、复制回去编辑。
  assert.equal(again.json.rules[0].when.instruction, '(写|实现).*(代码|功能)');
  assert.ok(device.deviceId);
});
