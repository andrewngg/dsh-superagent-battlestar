'use strict';

/**
 * 老板批注按目标汇总（reviewNoteSummary）：纯函数聚合、/api/snapshot、
 * 大脑快照 + 大脑提示词（汇总必须排在「长期目标」之前）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { adminHeaders, request, startTestHub } = require('./_helpers.js');
const {
  buildBrainReviewSummaryLines,
  summarizeReviewNotesByGoal,
} = require('../lib/review-notes.js');
const { buildBrainPrompt } = require('../lib/brain.js');

function note(id, overrides = {}) {
  return {
    id,
    scope: 'goal',
    goalId: 'goal_a',
    goalName: 'A 目标',
    blockKind: 'goal',
    blockLabel: 'A 块',
    reviewDate: '2026-11-30',
    text: `批注 ${id}`,
    status: 'open',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    handledAt: null,
    ...overrides,
  };
}

async function postNote(env, body) {
  const res = await request(env.base, 'POST', '/api/review-notes', {
    headers: adminHeaders(env),
    body,
  });
  assert.equal(res.status, 200, res.text);
  return res.json.note;
}

test('批注汇总纯函数：分组计数、未处理在前、截断与上限', () => {
  assert.deepEqual(summarizeReviewNotesByGoal([]), []);
  assert.deepEqual(summarizeReviewNotesByGoal(null), []);

  const notes = [
    note('rn_a_old', { text: 'A 旧未处理', createdAt: '2026-11-01T00:00:00.000Z' }),
    note('rn_a_new', { text: 'A 新未处理', createdAt: '2026-11-03T00:00:00.000Z' }),
    note('rn_a_handled_1', {
      text: 'A 已处理 1',
      status: 'handled',
      createdAt: '2026-11-04T00:00:00.000Z',
      handledAt: '2026-11-04T01:00:00.000Z',
    }),
    note('rn_a_handled_2', {
      text: 'A 已处理 2',
      status: 'handled',
      createdAt: '2026-11-05T00:00:00.000Z',
      handledAt: '2026-11-05T01:00:00.000Z',
    }),
    note('rn_a_handled_3', {
      text: 'A 已处理 3',
      status: 'handled',
      createdAt: '2026-11-06T00:00:00.000Z',
    }),
    note('rn_b', { goalId: 'goal_b', goalName: 'B 目标', text: 'B 未处理', createdAt: '2026-11-02T00:00:00.000Z' }),
    note('rn_overview', {
      scope: 'overview',
      goalId: null,
      goalName: null,
      blockKind: 'overview',
      blockLabel: '总览',
      text: '总览批注',
      createdAt: '2026-11-02T12:00:00.000Z',
    }),
  ];

  const groups = summarizeReviewNotesByGoal(notes);
  // 有未处理的组优先；A 组最新活动最晚，排在最前。
  assert.equal(groups[0].key, 'goal:goal_a');
  assert.equal(groups[0].goalName, 'A 目标');
  assert.equal(groups[0].openCount, 2);
  assert.equal(groups[0].handledCount, 3);
  // 默认 perGoal=3、includeHandled=2：2 条未处理在前（最新在前），再最多 2 条已处理（最新在前）。
  assert.deepEqual(groups[0].items.map((item) => item.id), [
    'rn_a_new',
    'rn_a_old',
    'rn_a_handled_3',
    'rn_a_handled_2',
  ]);
  assert.deepEqual(groups[0].items.map((item) => item.status), ['open', 'open', 'handled', 'handled']);
  const overview = groups.find((group) => group.key === 'overview');
  assert.ok(overview);
  assert.equal(overview.openCount, 1);
  assert.equal(overview.goalName, null);
  assert.equal(overview.items[0].text, '总览批注');
  assert.equal(typeof groups[0].latestAt, 'string');

  // 截断：textLimit 生效并标记 truncated。
  const longText = '长'.repeat(500);
  const truncated = summarizeReviewNotesByGoal([note('rn_long', { text: longText })], { textLimit: 200 });
  assert.equal(truncated[0].items[0].truncated, true);
  assert.ok([...truncated[0].items[0].text].length <= 200);
  assert.ok(truncated[0].items[0].text.endsWith('…'));

  // 组上限与每目标条数上限可调。
  const manyNotes = Array.from({ length: 10 }, (_, index) =>
    note(`rn_g${index}`, {
      goalId: `goal_${index}`,
      goalName: `目标 ${index}`,
      createdAt: `2026-11-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    }),
  );
  assert.equal(summarizeReviewNotesByGoal(manyNotes, { groupLimit: 3 }).length, 3);
  const capped = summarizeReviewNotesByGoal(manyNotes, { groupLimit: 3, perGoal: 1 });
  assert.equal(capped[0].openCount, 1);
  assert.equal(capped[0].items.length, 1);
});

test('批注汇总提示词：标题、按目标分组与「总览」标签', () => {
  assert.deepEqual(buildBrainReviewSummaryLines([]), []);
  assert.deepEqual(buildBrainReviewSummaryLines(null), []);

  const groups = summarizeReviewNotesByGoal([
    note('rn_a1', { text: '先做作品集' }),
    note('rn_a2', { text: '再投简历' }),
    note('rn_h', { text: '已处理的事', status: 'handled', createdAt: '2026-11-02T00:00:00.000Z' }),
    note('rn_o', { scope: 'overview', goalId: null, goalName: null, blockKind: 'overview', blockLabel: '总览', text: '节奏放慢' }),
  ]);
  const lines = buildBrainReviewSummaryLines(groups);
  const text = lines.join('\n');
  assert.match(text, /## 老板的批注（按目标汇总；这是主人对你判断的修正，必须优先响应）/);
  assert.match(text, /### A 目标（2 条未处理 \/ 1 条已处理）/);
  assert.match(text, /- \[A 块\] 先做作品集/);
  assert.match(text, /### 总览（全局方向）/);
  assert.match(text, /- \[总览\] 节奏放慢/);
  // 没有 goalName 的目标分组退化成 goalId 标题；只有总览组用「总览」标签。
  const unnamed = summarizeReviewNotesByGoal([note('rn_x', { goalId: 'goal_x', goalName: null })]);
  const unnamedText = buildBrainReviewSummaryLines(unnamed).join('\n');
  assert.match(unnamedText, /### goal_x（1 条未处理 \/ 0 条已处理）/);
});

test('批注汇总：snapshot 与大脑提示词按目标聚合、处理状态实时反映', async (t) => {
  const env = await startTestHub(t, { brainTickMs: 600000 });
  const goalA = (await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: { title: 'A 目标' },
  })).json.goal;
  const goalB = (await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: { title: 'B 目标' },
  })).json.goal;

  const noteA1 = await postNote(env, { goalId: goalA.id, text: 'A 的批注：先做作品集' });
  await postNote(env, { goalId: goalA.id, text: 'A 的批注：先练两周再投' });
  const handledA = await postNote(env, { goalId: goalA.id, text: 'A 的旧批注（会被处理）' });
  await request(env.base, 'PATCH', `/api/review-notes/${handledA.id}`, {
    headers: adminHeaders(env),
    body: { status: 'handled' },
  });
  await postNote(env, { goalId: goalB.id, text: 'B 的批注：别急着投简历' });
  await postNote(env, { text: '总览批注：节奏放慢一点' });

  // /api/snapshot 带按目标汇总。
  const snapRes = await request(env.base, 'GET', '/api/snapshot', { headers: adminHeaders(env) });
  assert.equal(snapRes.status, 200);
  const summary = snapRes.json.reviewNoteSummary;
  assert.ok(Array.isArray(summary));
  const groupA = summary.find((group) => group.key === `goal:${goalA.id}`);
  assert.ok(groupA);
  assert.equal(groupA.goalName, 'A 目标');
  assert.equal(groupA.openCount, 2);
  assert.equal(groupA.handledCount, 1);
  assert.equal(groupA.items.length, 3);
  assert.ok(groupA.items.some((item) => item.id === noteA1.id));
  assert.ok(groupA.items.some((item) => item.id === handledA.id));
  assert.equal(groupA.items.filter((item) => item.status === 'open').length, 2);
  assert.equal(groupA.items.filter((item) => item.status === 'handled').length, 1);
  const overviewGroup = summary.find((group) => group.key === 'overview');
  assert.ok(overviewGroup);
  assert.equal(overviewGroup.openCount, 1);
  assert.equal(typeof summary[0].latestAt, 'string');

  // 正文截断到 200（snapshot 的汇总口径）。
  const longNote = await postNote(env, { goalId: goalB.id, text: '长'.repeat(400) });
  const snapRes2 = await request(env.base, 'GET', '/api/snapshot', { headers: adminHeaders(env) });
  const groupB = snapRes2.json.reviewNoteSummary.find((group) => group.key === `goal:${goalB.id}`);
  const longItem = groupB.items.find((item) => item.id === longNote.id);
  assert.equal(longItem.truncated, true);
  assert.ok([...longItem.text].length <= 200);

  // 大脑快照带汇总，且提示词把它放在「长期目标」之前。
  const brainSnap = env.hub._brainSnapshot();
  assert.ok(Array.isArray(brainSnap.reviewNotesSummary));
  assert.equal(brainSnap.reviewNotesSummary.length, 3);
  const prompt = buildBrainPrompt(brainSnap);
  assert.match(prompt.user, /## 老板的批注（按目标汇总；这是主人对你判断的修正，必须优先响应）/);
  assert.match(prompt.user, /### A 目标（2 条未处理 \/ 1 条已处理）/);
  assert.match(prompt.user, /A 的批注：先做作品集/);
  assert.match(prompt.user, /### 总览（全局方向）/);
  assert.match(prompt.user, /总览批注：节奏放慢一点/);
  assert.ok(prompt.user.indexOf('按目标汇总') < prompt.user.indexOf('## 长期目标'));
  // 旧平铺批注段已删除，不再出现「来自每日复盘」。
  assert.ok(!prompt.user.includes('老板的批注（来自每日复盘'));

  // 处理掉一条 A 的未处理批注后，计数实时变化。
  const openA = groupA.items.find((item) => item.status === 'open');
  await request(env.base, 'PATCH', `/api/review-notes/${openA.id}`, {
    headers: adminHeaders(env),
    body: { status: 'handled' },
  });
  const afterHandled = env.hub.snapshot().reviewNoteSummary.find((group) => group.key === `goal:${goalA.id}`);
  assert.equal(afterHandled.openCount, 1);
  assert.equal(afterHandled.handledCount, 2);
  assert.equal(afterHandled.items.filter((item) => item.status === 'open').length, 1);
});
