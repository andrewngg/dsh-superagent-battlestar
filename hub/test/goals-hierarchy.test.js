'use strict';

/**
 * 两级目标层级：parentId 校验（创建/编辑）、树形列表、删除主目标时子目标转一级、
 * 以及「目标跟进 / 夜间复盘 / 大脑提示词」三条链路里的层级展示。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { adminHeaders, request, startTestHub } = require('./_helpers.js');
const {
  MAX_GOAL_ID,
  buildGoalCheckInstruction,
  goalToJson,
  normalizeGoalRequest,
  restoreGoal,
} = require('../lib/goals.js');
const { buildBrainPrompt } = require('../lib/brain.js');

async function createGoal(env, body) {
  const res = await request(env.base, 'POST', '/api/goals', { headers: adminHeaders(env), body });
  assert.equal(res.status, 200, res.text);
  return res.json.goal;
}

async function patchGoal(env, goalId, body) {
  return request(env.base, 'PATCH', `/api/goals/${goalId}`, { headers: adminHeaders(env), body });
}

async function deleteGoal(env, goalId) {
  return request(env.base, 'DELETE', `/api/goals/${goalId}`, { headers: adminHeaders(env) });
}

test('目标层级：parentId 归一化、恢复与 JSON 输出', () => {
  // 空白字符串 → null；两端空白被裁剪。
  assert.equal(normalizeGoalRequest({ title: '主目标', parentId: '' }).value.parentId, null);
  assert.equal(normalizeGoalRequest({ title: '主目标', parentId: '   ' }).value.parentId, null);
  assert.equal(normalizeGoalRequest({ title: '子目标', parentId: '  goal_parent  ' }).value.parentId, 'goal_parent');
  assert.equal(normalizeGoalRequest({ title: '主目标' }).value.parentId, null);
  // 超长 id 报错。
  const tooLong = normalizeGoalRequest({ title: '子目标', parentId: 'g'.repeat(MAX_GOAL_ID + 1) });
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.errors.some((error) => /上一级目标 id 最多/.test(error)));
  // 非字符串报错。
  const badType = normalizeGoalRequest({ title: '子目标', parentId: 42 });
  assert.equal(badType.ok, false);
  // partial 未传 parentId 时保持旧值，传 null 时清空。
  const base = { title: '子目标', parentId: 'goal_parent' };
  assert.equal(normalizeGoalRequest({ nickname: '别名' }, { partial: true, base }).value.parentId, undefined);
  assert.equal(
    normalizeGoalRequest({ parentId: null }, { partial: true, base }).value.parentId,
    null,
  );

  const restored = restoreGoal({ id: 'goal_a', title: 'A', parentId: 'goal_root', status: 'active' });
  assert.equal(restored.parentId, 'goal_root');
  assert.equal(restoreGoal({ id: 'goal_b', title: 'B' }).parentId, null);
  // 恢复时按长度上限截断，避免脏数据撑爆层级字段。
  assert.equal(restoreGoal({ id: 'goal_b', title: 'B', parentId: 'x'.repeat(200) }).parentId.length, MAX_GOAL_ID);

  const jsonA = goalToJson(restoreGoal({ id: 'goal_a', title: 'A', parentId: 'goal_root', status: 'active' }));
  assert.equal(jsonA.parentId, 'goal_root');
  assert.equal(goalToJson(restoreGoal({ id: 'goal_b', title: 'B' })).parentId, null);

  // 目标跟进指令：带上所属主目标的上下文。
  const child = {
    id: 'goal_child',
    title: '子目标',
    nickname: '',
    status: 'active',
    parentId: 'goal_root',
    checks: [],
  };
  const parent = {
    id: 'goal_root',
    title: '主目标',
    nickname: '主目标昵称',
    status: 'active',
    lastSummary: '继续做作品集',
  };
  const instruction = buildGoalCheckInstruction(child, null, [], { parentGoal: parent });
  assert.match(instruction, /所属主目标：主目标昵称（goal_root）/);
  assert.match(instruction, /状态 active/);
  assert.match(instruction, /上次结论：继续做作品集/);
  // 不传 parentGoal 时不出现这一行。
  assert.ok(!buildGoalCheckInstruction(child, null, []).includes('所属主目标'));
});

test('目标层级：创建子目标、树形列表、编辑与删除的 API 行为', async (t) => {
  const env = await startTestHub(t, { brainTickMs: 600000 });

  const parent = await createGoal(env, { title: '主目标：求职' });
  const other = await createGoal(env, { title: '另一个主目标' });
  const childA = await createGoal(env, { title: '子目标 A', parentId: parent.id });
  const childB = await createGoal(env, { title: '子目标 B', parentId: parent.id });
  assert.equal(childA.parentId, parent.id);
  assert.equal(childB.parentId, parent.id);
  assert.equal(parent.parentId, null);

  // snapshot / GET 列表里都带 parentId。
  const snap = await request(env.base, 'GET', '/api/snapshot', { headers: adminHeaders(env) });
  assert.equal(snap.status, 200);
  const snapById = new Map(snap.json.goals.map((goal) => [goal.id, goal]));
  assert.equal(snapById.get(childA.id).parentId, parent.id);
  assert.equal(snapById.get(parent.id).parentId, null);

  // 树形列表：主目标在前、子目标挂在 children 下，子目标不单独出现。
  const tree = env.hub.listGoalTree();
  const treeParent = tree.find((entry) => entry.goal.id === parent.id);
  assert.ok(treeParent);
  assert.deepEqual(treeParent.children.map((goal) => goal.id).sort(), [childA.id, childB.id].sort());
  const flatIds = tree.flatMap((entry) => [entry.goal.id, ...entry.children.map((goal) => goal.id)]);
  assert.equal(flatIds.length, 4);
  assert.ok(tree.every((entry) => entry.goal.parentId === null));

  // 创建子目标时拒绝不存在的上一级。
  const missingParent = await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: { title: '孤儿', parentId: 'goal_missing' },
  });
  assert.equal(missingParent.status, 400);
  assert.match(missingParent.json.error.message, /上一级目标不存在：goal_missing/);

  // 只支持两级：不能给子目标再挂子目标。
  const thirdLevel = await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: { title: '孙目标', parentId: childA.id },
  });
  assert.equal(thirdLevel.status, 400);
  assert.match(thirdLevel.json.error.message, /只支持两级/);

  // 编辑：把子目标提升为一级目标。
  const promote = await patchGoal(env, childA.id, { parentId: null });
  assert.equal(promote.status, 200, promote.text);
  assert.equal(promote.json.goal.parentId, null);
  assert.equal(env.hub.getGoal(childA.id).parentId, null);
  // 提升后可以再挂回主目标。
  const reattach = await patchGoal(env, childA.id, { parentId: parent.id });
  assert.equal(reattach.status, 200, reattach.text);
  assert.equal(reattach.json.goal.parentId, parent.id);

  // 编辑：自己不能当自己的上一级。
  const selfParent = await patchGoal(env, other.id, { parentId: other.id });
  assert.equal(selfParent.status, 400);
  assert.match(selfParent.json.error.message, /目标不能设为自己的上一级/);

  // 编辑：已有子目标的主目标不能再挂到别的目标下（否则会出现第三级）。
  const parentUnderOther = await patchGoal(env, parent.id, { parentId: other.id });
  assert.equal(parentUnderOther.status, 400);
  assert.match(parentUnderOther.json.error.message, /该目标下已有子目标/);
  assert.equal(env.hub.getGoal(parent.id).parentId, null);

  // 编辑：上一级不存在。
  const badParent = await patchGoal(env, other.id, { parentId: 'goal_missing' });
  assert.equal(badParent.status, 400);
  assert.match(badParent.json.error.message, /上一级目标不存在/);

  // 删除主目标：子目标仍存在，并自动转为一级目标；事件与日志可追踪。
  const beforeDelete = env.hub.events.length;
  const removed = await deleteGoal(env, parent.id);
  assert.equal(removed.status, 200, removed.text);
  const childAAfter = await request(env.base, 'GET', `/api/goals/${childA.id}`, {
    headers: adminHeaders(env),
  });
  assert.equal(childAAfter.status, 200);
  assert.equal(childAAfter.json.goal.parentId, null);
  assert.equal(env.hub.getGoal(childB.id).parentId, null);
  const newEvents = env.hub.events.slice(beforeDelete);
  assert.ok(newEvents.some((event) => event.type === 'goal.deleted' && event.data.goalId === parent.id));
  const childUpdates = newEvents.filter(
    (event) => event.type === 'goal.updated' && [childA.id, childB.id].includes(event.data.goal.id),
  );
  assert.equal(childUpdates.length, 2);
  assert.ok(childUpdates.every((event) => event.data.goal.parentId === null));

  // 删除后子目标作为顶层目标出现在树里。
  const treeAfter = env.hub.listGoalTree();
  assert.ok(treeAfter.every((entry) => entry.goal.id !== parent.id));
  assert.ok(treeAfter.some((entry) => entry.goal.id === childA.id && entry.children.length === 0));
});

test('目标层级：夜间复盘与大脑提示词按「主目标 → 子目标」展示', async (t) => {
  const env = await startTestHub(t, { brainTickMs: 600000 });
  const parent = await createGoal(env, { title: '主目标：求职', nickname: '求职' });
  const child = await createGoal(env, { title: '子目标：作品集', parentId: parent.id });
  const rootOnly = await createGoal(env, { title: '独立的健康目标' });

  // 夜间复盘：标题带子目标数量，子目标缩进列在主目标下、不占编号。
  // （listGoals 按更新时间倒序，因此不假设具体的编号顺序。）
  const nightly = env.hub._buildNightlyReviewInstruction('2026-12-01');
  assert.match(nightly, /## 长期目标（3 个｜含 1 个子目标）/);
  const nightlyLines = nightly.split('\n');
  const numberedNightly = nightlyLines.filter((line) => /^\d+\. /.test(line));
  assert.equal(numberedNightly.length, 2);
  assert.ok(numberedNightly.some((line) => /^\d+\. 求职（标题：主目标：求职）/.test(line) && line.includes(parent.id)));
  assert.ok(numberedNightly.some((line) => /^\d+\. 独立的健康目标/.test(line) && line.includes(rootOnly.id)));
  const nightlyChildLines = nightlyLines.filter((line) => line.includes('子目标：子目标：作品集'));
  assert.equal(nightlyChildLines.length, 1);
  assert.ok(nightlyChildLines[0].includes(`（${child.id}）`));
  assert.ok(/^   - 子目标：/.test(nightlyChildLines[0]));
  assert.ok(!numberedNightly.some((line) => line.includes('子目标：作品集')));

  // 大脑快照：子目标带 parentId / parentName。
  const brainSnap = env.hub._brainSnapshot();
  const snapParent = brainSnap.goals.find((goal) => goal.id === parent.id);
  const snapChild = brainSnap.goals.find((goal) => goal.id === child.id);
  assert.equal(snapParent.parentId, null);
  assert.equal(snapChild.parentId, parent.id);
  assert.equal(snapChild.parentName, '求职');

  // 大脑提示词：子目标缩进挂在主目标后，顶层编号连续（子目标不占编号）。
  const prompt = buildBrainPrompt(brainSnap);
  const userLines = prompt.user.split('\n');
  const numberedGoals = userLines.filter((line) => /^\d+\. /.test(line) && line.includes('｜状态'));
  assert.equal(numberedGoals.length, 2);
  assert.ok(numberedGoals.some((line) => /^\d+\. 求职（/.test(line) && line.includes(parent.id)));
  assert.ok(numberedGoals.some((line) => /^\d+\. 独立的健康目标（/.test(line) && line.includes(rootOnly.id)));
  const childLines = userLines.filter((line) => line.includes('↳ 子目标：子目标：作品集'));
  assert.equal(childLines.length, 1);
  assert.ok(childLines[0].includes(`（${child.id}）`));
  assert.ok(!numberedGoals.some((line) => line.includes('子目标：作品集')));
});
