'use strict';

/**
 * 条件路由规则（hub/lib/routing-rules.js）：校验、匹配、模板展开、字段合并。
 * 这些是纯函数，不启动 Hub。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const routingRules = require('../lib/routing-rules');

const VALID_RULE = {
  id: 'coding-pipeline',
  name: '写代码流水线',
  when: { instruction: '(写|改|修|实现).*(代码|脚本|功能)' },
  pipeline: {
    workdir: 'C:/work/{{taskId}}',
    steps: [
      { name: '本地编程', instruction: '{{instruction}}', requirements: { deviceId: 'dev_local' } },
      { name: 'API 一审', instruction: '审核', requirements: { model: 'deepseek-chat' }, timeoutSec: 600 },
    ],
  },
};

test('validate：接受 {version, rules} 与裸数组', () => {
  const wrapped = routingRules.validate({ version: 1, rules: [VALID_RULE] });
  assert.equal(wrapped.ok, true, wrapped.errors.join('；'));
  assert.equal(wrapped.rules.length, 1);
  assert.equal(wrapped.rules[0].pipeline.steps.length, 2);

  const bare = routingRules.validate([{ id: 'only-apply', apply: { requirements: { tags: ['x'] } } }]);
  assert.equal(bare.ok, true, bare.errors.join('；'));
});

test('validate：非法正则 / 未知来源 / 重复 id / 空规则都要报错', () => {
  const bad = routingRules.validate({
    rules: [
      { id: 'bad-regex', when: { instruction: '[未闭合' }, apply: { requirements: { tags: ['a'] } } },
      { id: 'bad-source', when: { sources: ['nobody'] }, apply: { requirements: { tags: ['a'] } } },
      { id: 'dup', apply: { requirements: { tags: ['a'] } } },
      { id: 'dup', apply: { requirements: { tags: ['b'] } } },
      { id: 'empty' },
    ],
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.rules.length, 0);
  const text = bad.errors.join('；');
  assert.match(text, /不是合法正则/);
  assert.match(text, /未知来源/);
  assert.match(text, /id 重复/);
  assert.match(text, /需要 apply 或 pipeline/);
});

test('validate：pipeline 步数上限与超时范围', () => {
  const tooMany = routingRules.validate({
    rules: [{
      id: 'many',
      pipeline: { steps: Array.from({ length: 7 }, () => ({ name: 'x', instruction: 'y' })) },
    }],
  });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.errors.join('；'), /最多 6 步/);

  const badTimeout = routingRules.validate({
    rules: [{ id: 't', apply: { requirements: { tags: ['a'] }, timeoutSec: 5 } }],
  });
  assert.equal(badTimeout.ok, false);
});

test('matchRule：按顺序命中第一条，支持来源/项目/长度过滤', () => {
  const { rules } = routingRules.validate({
    rules: [
      { id: 'brain-only', when: { sources: ['brain'], instruction: '代码' }, apply: { requirements: { tags: ['b'] } } },
      { id: 'user-code', when: { instruction: '代码' }, apply: { requirements: { tags: ['u'] } } },
      { id: 'proj', when: { project: ['demo'], instruction: '分析' }, apply: { requirements: { tags: ['p'] } } },
      { id: 'long', when: { minChars: 20 }, apply: { requirements: { tags: ['l'] } } },
    ],
  });
  const brainHit = routingRules.matchRule(rules, { instruction: '帮我写代码', source: 'brain' });
  assert.equal(brainHit.rule.id, 'brain-only');

  const userHit = routingRules.matchRule(rules, { instruction: '帮我写代码', source: 'user' });
  assert.equal(userHit.rule.id, 'user-code');

  const projHit = routingRules.matchRule(rules, { instruction: '分析', project: 'demo', source: 'user' });
  assert.equal(projHit.rule.id, 'proj');

  const disabledText = routingRules.matchRule(rules, { instruction: '打招呼', source: 'user' });
  assert.equal(disabledText, null);
});

test('expandTemplate：已知变量替换，未知变量原样保留并汇报', () => {
  const out = routingRules.expandTemplate('工作目录 {{workdir}}，任务 {{taskId}}，未知 {{nope}}', {
    workdir: 'C:/work/t1',
    taskId: 'task_1',
  });
  assert.equal(out.text, '工作目录 C:/work/t1，任务 task_1，未知 {{nope}}');
  assert.deepEqual(out.missing, ['nope']);
});

test('applyToTask：只填空，不覆盖用户显式值', () => {
  const { rules } = routingRules.validate({
    rules: [{
      id: 'fill',
      apply: {
        requirements: { deviceId: 'dev_rule', model: 'deepseek-chat', skills: ['programmer'] },
        priority: 4,
        timeoutSec: 1200,
      },
    }],
  });
  const rule = rules[0];
  const value = {
    instruction: '写代码',
    requirements: { deviceId: null, skills: [], tags: [] },
    priority: 3,
    timeoutSec: 300,
  };
  const filled = routingRules.applyToTask(rule, value, {});
  assert.equal(filled.requirements.deviceId, 'dev_rule');
  assert.deepEqual(filled.requirements.skills, ['programmer']);
  assert.equal(filled.priority, 4);
  assert.equal(filled.timeoutSec, 1200);

  const userValue = {
    instruction: '写代码',
    requirements: { deviceId: 'dev_user', skills: ['user-skill'], tags: ['user'] },
    priority: 2,
    timeoutSec: 900,
  };
  const userSet = routingRules.applyToTask(rule, userValue, {
    requirements: { deviceId: 'dev_user', skills: ['user-skill'], tags: ['user'] },
    priority: 2,
    timeoutSec: 900,
  });
  assert.equal(userSet.requirements.deviceId, 'dev_user');
  assert.deepEqual(userSet.requirements.skills, ['user-skill']);
  assert.deepEqual(userSet.requirements.tags, ['user']);
  assert.equal(userSet.priority, 2);
  assert.equal(userSet.timeoutSec, 900);
  // 用户没填的 model 仍然会由规则补上，note 只记录真正补过的字段。
  assert.equal(userSet.requirements.model, 'deepseek-chat');
  assert.match(userSet.note, /model/);
});
