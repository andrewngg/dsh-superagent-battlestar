'use strict';

/**
 * 技能包注入（2026-12-12）：
 * 1. 页面/界面/视觉类任务自动带 uiux-design + coding-standards；
 * 2. 编码类任务带 coding-standards；
 * 3. 普通任务不注入（避免 Hermes 因未安装技能报 unknown_skill）；
 * 4. 用户显式给的 skills 保留，检测到的追加在后；
 * 5. 流水线：第 1 步（开发步）拿到步骤技能 + 检测技能。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestHub,
  makeManifest,
  registerDevice,
  createTask,
  getTask,
} = require('./_helpers.js');

const PIPELINE_RULE = {
  id: 'coding-pipeline',
  name: '写代码流水线',
  when: { instruction: '(写|实现).*(功能|页面)' },
  pipeline: {
    steps: [
      {
        name: '本地编程',
        instruction: '{{instruction}}\n用 programmer 技能实现。',
        requirements: { skills: ['programmer'] },
        timeoutSec: 300,
      },
    ],
  },
};

test('设计类任务注入 uiux-design + coding-standards', async (t) => {
  const env = await startTestHub(t);
  const task = await createTask(env, { instruction: '做一个响应式的登录页，风格简洁，配色偏深色' });
  assert.deepEqual(task.requirements.skills, ['uiux-design', 'coding-standards']);
  assert.ok(task.events.some((event) => event.type === 'skills'), '应记录技能包事件');
});

test('编码类任务注入 coding-standards', async (t) => {
  const env = await startTestHub(t);
  const task = await createTask(env, { instruction: '修复导出接口的 bug，补一个单元测试' });
  assert.deepEqual(task.requirements.skills, ['coding-standards']);
});

test('普通任务不注入技能', async (t) => {
  const env = await startTestHub(t);
  const task = await createTask(env, { instruction: '把今天的会议纪要整理成三条结论' });
  assert.deepEqual(task.requirements.skills, []);
});

test('显式 skills 保留，检测到的追加在后', async (t) => {
  const env = await startTestHub(t);
  const task = await createTask(env, {
    instruction: '给设置页做暗色主题重设计，样式要对齐设计规范',
    requirements: { skills: ['custom-skill'] },
  });
  assert.deepEqual(task.requirements.skills, ['custom-skill', 'uiux-design', 'coding-standards']);
});

test('流水线第 1 步合并步骤技能与检测技能', async (t) => {  const env = await startTestHub(t, { routingRules: [PIPELINE_RULE] });
  // 设备声明了编码/设计技能包时，注入的技能不会被降级（没有设备支持才降级为 hint）。
  await registerDevice(
    env,
    makeManifest({
      skills: [
        { id: 'programmer', name: '编程' },
        { id: 'uiux-design', name: 'UI/UX 设计整合' },
        { id: 'coding-standards', name: '编码规范' },
      ],
    }),
  );
  const parent = await createTask(env, { instruction: '写一个设置页面，包含开关和表单' });
  assert.equal(parent.isPlan, true);
  assert.equal(parent.childTaskIds.length, 1);
  const step = await getTask(env, parent.childTaskIds[0]);
  assert.deepEqual(step.requirements.skills, ['programmer', 'uiux-design', 'coding-standards']);
});

test('降级为软提示时，派发载荷仍带注入技能（技能装在设备本机）', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ skills: [] }));
  const task = await createTask(env, {
    instruction: '重做设置页的布局与配色，深色优先',
    requirements: { deviceId: device.id },
    timeoutSec: 120,
  });
  assert.deepEqual(task.requirements.skills, [], '没有设备声明技能包时不应保留硬技能');
  assert.deepEqual(task.requirements.hint, ['uiux-design', 'coding-standards'], '应降级为提示');
  const internal = env.hub.tasks.get(task.id);
  const deviceObj = env.hub.devices.get(device.id);
  const command = env.hub._buildRunCommand(internal, deviceObj);
  assert.deepEqual(
    command.payload.requirements.skills,
    ['uiux-design', 'coding-standards'],
    '发给设备的技能列表要包含注入的技能包',
  );
});
