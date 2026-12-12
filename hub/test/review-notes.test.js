'use strict';

/**
 * 老板批注（reviewNotes）：存储、四个 Admin API、以及大脑/夜间复盘/目标跟进三条注入链路。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const {
  adminHeaders,
  makeTempDir,
  readStateFile,
  request,
  startHubAt,
  startTestHub,
} = require('./_helpers.js');
const {
  MAX_REVIEW_NOTE_TEXT,
  MAX_REVIEW_NOTES,
  brainReviewNotes,
  buildBrainReviewNotesLines,
  buildGoalReviewNotesLines,
  buildNightlyReviewNotesLines,
  capReviewNotes,
  normalizeReviewNoteRequest,
  restoreReviewNote,
  reviewNoteToJson,
  snapshotReviewNotes,
} = require('../lib/review-notes.js');
const { buildBrainPrompt } = require('../lib/brain.js');
const { buildGoalCheckInstruction } = require('../lib/goals.js');

function isoMinute(value) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(value || ''));
}

function rawNote(overrides = {}) {
  return {
    id: 'rn_00000001',
    scope: 'goal',
    goalId: 'goal_alpha',
    goalName: 'A 目标',
    blockKind: 'progress',
    blockLabel: '今日进展',
    reviewDate: '2026-11-30',
    text: '这条批注要优先响应',
    status: 'open',
    createdAt: '2026-11-30T01:00:00.000Z',
    updatedAt: '2026-11-30T01:00:00.000Z',
    handledAt: null,
    ...overrides,
  };
}

async function createGoal(env, overrides = {}) {
  const res = await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: {
      title: '测试目标',
      description: '推进测试目标并复盘',
      schedule: { type: 'daily', time: '09:30' },
      ...overrides,
    },
  });
  assert.equal(res.status, 200, res.text);
  return res.json.goal;
}

async function postNote(env, body) {
  const res = await request(env.base, 'POST', '/api/review-notes', {
    headers: adminHeaders(env),
    body,
  });
  assert.equal(res.status, 200, res.text);
  return res.json.note;
}

test('review notes 纯逻辑：归一化、校验与错误信息', () => {
  const trimmed = normalizeReviewNoteRequest({ text: '  把简历投完再复盘  ' });
  assert.equal(trimmed.ok, true);
  assert.equal(trimmed.value.text, '把简历投完再复盘');
  assert.equal(trimmed.value.scope, 'overview');
  assert.equal(trimmed.value.goalId, null);

  const goalNote = normalizeReviewNoteRequest(
    { goalId: 'goal_alpha', text: '先做作品集' },
    { goalExists: (goalId) => goalId === 'goal_alpha' },
  );
  assert.equal(goalNote.ok, true);
  assert.equal(goalNote.value.scope, 'goal');
  assert.equal(goalNote.value.goalId, 'goal_alpha');

  assert.equal(normalizeReviewNoteRequest({ text: '   ' }).ok, false);
  assert.match(normalizeReviewNoteRequest({ text: '  ' }).errors.join('；'), /批注内容不能为空/);
  const tooLong = normalizeReviewNoteRequest({ text: '字'.repeat(MAX_REVIEW_NOTE_TEXT + 1) });
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.errors.join('；'), /最多 2000 字/);
  assert.match(
    normalizeReviewNoteRequest({ text: '正文', scope: 'goal' }).errors.join('；'),
    /目标批注必须指定 goalId/,
  );
  const missingGoal = normalizeReviewNoteRequest(
    { text: '正文', goalId: 'goal_missing' },
    { goalExists: () => false },
  );
  assert.equal(missingGoal.ok, false);
  assert.match(missingGoal.errors.join('；'), /目标不存在：goal_missing/);
  assert.match(
    normalizeReviewNoteRequest({ text: '正文', blockKind: 'unknown' }).errors.join('；'),
    /批注位置/,
  );

  // 显式 overview 会忽略 goalId；更新时保留原 scope/goalId，并允许改状态。
  const overview = normalizeReviewNoteRequest(
    { text: '总览', goalId: 'goal_alpha', scope: 'overview' },
    { goalExists: () => true },
  );
  assert.equal(overview.ok, true);
  assert.equal(overview.value.goalId, null);
  assert.equal(overview.value.scope, 'overview');

  const partial = normalizeReviewNoteRequest(
    { status: 'handled' },
    { partial: true, base: rawNote() },
  );
  assert.equal(partial.ok, true);
  assert.equal(partial.value.status, 'handled');
  assert.equal(partial.value.text, undefined);
  assert.equal(partial.value.goalId, undefined);
});

test('review notes 纯逻辑：上限裁剪、恢复容错与三种映射', () => {
  // 上限 100：先丢最旧的已处理批注，再丢最旧的未处理批注。
  const notes = [];
  for (let index = 0; index < MAX_REVIEW_NOTES; index += 1) {
    notes.push(rawNote({ id: `rn_${String(index).padStart(8, '0')}`, status: index < 3 ? 'handled' : 'open' }));
  }
  const capped = capReviewNotes([...notes, rawNote({ id: 'rn_new00001', createdAt: '2026-11-30T02:00:00.000Z' })]);
  assert.equal(capped.length, MAX_REVIEW_NOTES);
  assert.ok(!capped.some((note) => note.id === 'rn_00000000'));
  assert.ok(capped.some((note) => note.id === 'rn_00000001'));
  assert.ok(capped.some((note) => note.id === 'rn_new00001'));

  assert.equal(restoreReviewNote(null), null);
  assert.equal(restoreReviewNote({ id: 'rn_x' }), null);
  const restored = restoreReviewNote({
    id: 'rn_restore',
    text: '  恢复的批注  ',
    scope: 'overview',
    goalId: 'goal_alpha',
    status: 'handled',
    createdAt: '2026-11-30T03:00:00.000Z',
  });
  assert.equal(restored.goalId, null);
  assert.equal(restored.text, '恢复的批注');
  assert.equal(restored.status, 'handled');
  assert.equal(restored.handledAt, restored.createdAt);
  const degraded = restoreReviewNote({ id: 'rn_degraded', text: '正文', status: 'weird', scope: 'goal' });
  assert.equal(degraded.status, 'open');
  assert.equal(degraded.handledAt, null);
  assert.equal(degraded.scope, 'overview');

  // snapshot：最新 20 条、正文截 400、truncated 标记。
  const many = [];
  for (let index = 0; index < 25; index += 1) {
    many.push(rawNote({
      id: `rn_snap${String(index).padStart(4, '0')}`,
      createdAt: `2026-11-30T04:${String(index).padStart(2, '0')}:00.000Z`,
      text: index === 24 ? '长'.repeat(500) : `批注 ${index}`,
    }));
  }
  const snap = snapshotReviewNotes(many);
  assert.equal(snap.length, 20);
  assert.equal(snap[0].id, 'rn_snap0024');
  assert.equal(snap[0].truncated, true);
  assert.ok([...snap[0].text].length <= 400);
  assert.equal(snap[1].truncated, false);

  // brain 映射：只含 open、最新 8 条、字段固定。
  const brain = brainReviewNotes(many);
  assert.equal(brain.length, 8);
  assert.deepEqual(Object.keys(brain[0]).sort(), ['at', 'blockLabel', 'goalName', 'text']);
  assert.equal(brain[0].at, '2026-11-30T04:24:00.000Z');
  const withHandled = brainReviewNotes([rawNote({ id: 'rn_h', status: 'handled', createdAt: '2026-11-30T05:00:00.000Z' })]);
  assert.deepEqual(withHandled, []);

  const brainLines = buildBrainReviewNotesLines([
    { goalName: 'A 目标', blockLabel: null, text: '先做作品集', at: '2026-11-30T06:00:00.000Z' },
    { goalName: null, blockLabel: '总览', text: '节奏放慢', at: null },
  ]);
  assert.match(brainLines.join('\n'), /## 老板的批注/);
  assert.match(brainLines.join('\n'), /A 目标：先做作品集（2026-11-30T06:00:00.000Z）/);
  assert.match(brainLines.join('\n'), /总览：节奏放慢/);

  const nightlyLines = buildNightlyReviewNotesLines([
    rawNote({ id: 'rn_n1', goalId: 'goal_alpha', goalName: 'A 目标', text: 'A 的批注' }),
    rawNote({ id: 'rn_n2', scope: 'overview', goalId: null, goalName: null, text: '总览批注' }),
  ]);
  const nightly = nightlyLines.join('\n');
  assert.match(nightly, /## 老板的批注（2 条未处理/);
  assert.match(nightly, /### 目标：A 目标/);
  assert.match(nightly, /### 总览批注/);
  assert.match(nightly, /采纳 \/ 不采纳 \+ 对应调整/);

  const goalLines = buildGoalReviewNotesLines([
    rawNote({ id: 'rn_g1', text: '先做作品集' }),
    rawNote({ id: 'rn_g2', status: 'handled', text: '这条已处理' }),
  ]);
  assert.equal(goalLines.length, 2);
  assert.match(goalLines[0], /老板的批注（1 条未处理/);
  assert.match(goalLines[1], /先做作品集/);
  assert.ok(!goalLines.join('\n').includes('这条已处理'));
});

test('老板批注 API：CRUD、校验、事件、快照与大脑唤醒', async (t) => {
  const env = await startTestHub(t, { brainTickMs: 600000 });

  const unauthorized = await request(env.base, 'GET', '/api/review-notes');
  assert.equal(unauthorized.status, 401);

  const goalA = await createGoal(env, { title: '求职投递' });
  await createGoal(env, { title: '作品集' });

  const created = await postNote(env, {
    goalId: goalA.id,
    blockKind: 'progress',
    blockLabel: '今日进展',
    reviewDate: '2026-11-30',
    text: '  今天投得太散，先聚焦三家公司  ',
  });
  assert.match(created.id, /^rn_[a-z0-9]{8}$/);
  assert.equal(created.scope, 'goal');
  assert.equal(created.goalId, goalA.id);
  assert.equal(created.goalName, '求职投递');
  assert.equal(created.blockKind, 'progress');
  assert.equal(created.blockLabel, '今日进展');
  assert.equal(created.reviewDate, '2026-11-30');
  assert.equal(created.text, '今天投得太散，先聚焦三家公司');
  assert.equal(created.status, 'open');
  assert.equal(created.handledAt, null);
  assert.ok(isoMinute(created.createdAt));
  assert.equal(created.createdAt, created.updatedAt);

  const overview = await postNote(env, { text: '整体节奏放慢一点，先保证睡眠' });
  assert.equal(overview.scope, 'overview');
  assert.equal(overview.goalId, null);
  assert.equal(overview.goalName, null);

  // 新批注立即可见（最新在前）。
  const listed = await request(env.base, 'GET', '/api/review-notes', { headers: adminHeaders(env) });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.notes.length, 2);
  assert.equal(listed.json.notes[0].id, overview.id);
  assert.equal(listed.json.notes[1].id, created.id);
  assert.ok(isoMinute(listed.json.hubTime));

  // 400/404 校验。
  const empty = await request(env.base, 'POST', '/api/review-notes', {
    headers: adminHeaders(env),
    body: { text: '   ' },
  });
  assert.equal(empty.status, 400);
  assert.match(empty.text, /批注内容不能为空/);
  const overlong = await request(env.base, 'POST', '/api/review-notes', {
    headers: adminHeaders(env),
    body: { text: '字'.repeat(MAX_REVIEW_NOTE_TEXT + 1) },
  });
  assert.equal(overlong.status, 400);
  assert.match(overlong.text, /最多 2000 字/);
  const unknownGoal = await request(env.base, 'POST', '/api/review-notes', {
    headers: adminHeaders(env),
    body: { goalId: 'goal_missing', text: '正文' },
  });
  assert.equal(unknownGoal.status, 400);
  assert.match(unknownGoal.text, /目标不存在/);
  const goalWithoutId = await request(env.base, 'POST', '/api/review-notes', {
    headers: adminHeaders(env),
    body: { scope: 'goal', text: '正文' },
  });
  assert.equal(goalWithoutId.status, 400);
  assert.match(goalWithoutId.text, /目标批注必须指定 goalId/);

  // PATCH 正文 → PATCH handled（写 handledAt）→ 改回 open（清 handledAt）。
  const textPatched = await request(env.base, 'PATCH', `/api/review-notes/${created.id}`, {
    headers: adminHeaders(env),
    body: { text: '改后的批注：只投三家公司' },
  });
  assert.equal(textPatched.status, 200, textPatched.text);
  assert.equal(textPatched.json.note.text, '改后的批注：只投三家公司');
  assert.equal(textPatched.json.note.status, 'open');

  const handled = await request(env.base, 'PATCH', `/api/review-notes/${created.id}`, {
    headers: adminHeaders(env),
    body: { status: 'handled' },
  });
  assert.equal(handled.status, 200, handled.text);
  assert.equal(handled.json.note.status, 'handled');
  assert.ok(isoMinute(handled.json.note.handledAt));

  const reopened = await request(env.base, 'PATCH', `/api/review-notes/${created.id}`, {
    headers: adminHeaders(env),
    body: { status: 'open' },
  });
  assert.equal(reopened.status, 200, reopened.text);
  assert.equal(reopened.json.note.status, 'open');
  assert.equal(reopened.json.note.handledAt, null);

  const unknownNote = await request(env.base, 'PATCH', '/api/review-notes/rn_missing', {
    headers: adminHeaders(env),
    body: { text: '正文' },
  });
  assert.equal(unknownNote.status, 404);
  assert.match(unknownNote.text, /批注不存在/);

  // 事件流：创建/更新/删除都可被 SSE 收件箱之外的历史事件读到。
  const types = env.hub.events.map((event) => event.type);
  assert.ok(types.includes('review.note.created'));
  assert.ok(types.includes('review.note.updated'));
  const createdEvent = env.hub.events.find((event) => event.type === 'review.note.created');
  assert.equal(createdEvent.data.note.text, '今天投得太散，先聚焦三家公司');

  // POST 后大脑被立即唤醒（nextThinkAt ≈ 现在）。
  assert.ok(env.hub.brain.enabled);
  const thinkAt = Date.parse(env.hub.brain.nextThinkAt || '');
  assert.ok(Number.isFinite(thinkAt));
  assert.ok(Math.abs(thinkAt - Date.now()) < 5000);

  // snapshot 带 reviewNotes：最新 20 条、text 截断 + truncated。
  const huge = await postNote(env, { text: '长'.repeat(500) });
  const snap = env.hub.snapshot();
  assert.ok(Array.isArray(snap.reviewNotes));
  assert.equal(snap.reviewNotes[0].id, huge.id);
  assert.equal(snap.reviewNotes[0].truncated, true);
  assert.ok([...snap.reviewNotes[0].text].length <= 400);
  const snapshotRes = await request(env.base, 'GET', '/api/snapshot', { headers: adminHeaders(env) });
  assert.equal(snapshotRes.status, 200);
  assert.ok(Array.isArray(snapshotRes.json.reviewNotes));
  assert.equal(snapshotRes.json.reviewNotes.length, 3);

  // 上限 100：直接造 101 条，最旧的未处理批注被丢弃。
  for (let index = 0; index < 101; index += 1) {
    env.hub.createReviewNote({ text: `容量测试 ${index}` });
  }
  assert.equal(env.hub.reviewNotes.length, MAX_REVIEW_NOTES);
  assert.ok(!env.hub.reviewNotes.some((note) => note.text === '整体节奏放慢一点，先保证睡眠'));

  // DELETE 后列表不再包含，事件带 noteId。
  const toDelete = await postNote(env, { text: '待删除的批注' });
  const deletedRes = await request(env.base, 'DELETE', `/api/review-notes/${toDelete.id}`, {
    headers: adminHeaders(env),
  });
  assert.equal(deletedRes.status, 200, deletedRes.text);
  assert.deepEqual(deletedRes.json.deleted, true);
  assert.equal(deletedRes.json.noteId, toDelete.id);
  const afterDelete = await request(env.base, 'GET', '/api/review-notes', {
    headers: adminHeaders(env),
  });
  assert.ok(!afterDelete.json.notes.some((note) => note.id === toDelete.id));
  assert.ok(env.hub.events.some((event) => event.type === 'review.note.deleted' && event.data.noteId === toDelete.id));

  // 持久化文件里保留批注。
  env.hub.schedulePersist();
  await env.hub.flushState();
  const state = await readStateFile(env.dataDir);
  assert.ok(Array.isArray(state.reviewNotes));
  assert.equal(state.reviewNotes.length, env.hub.reviewNotes.length);
  assert.ok(state.reviewNotes.every((note) => typeof note.id === 'string' && note.id.startsWith('rn_')));
});

test('老板的批注注入：大脑提示词 / 夜间复盘 / 目标跟进', async (t) => {
  const env = await startTestHub(t, { brainTickMs: 600000 });
  const goalA = await createGoal(env, { title: 'A 目标' });
  const goalB = await createGoal(env, { title: 'B 目标' });

  env.hub.createReviewNote({ goalId: goalA.id, text: 'A 的批注：先做作品集' });
  env.hub.createReviewNote({ goalId: goalB.id, text: 'B 的批注：别急着投简历' });
  const overview = env.hub.createReviewNote({ text: '总览批注：节奏放慢一点' });

  // 1) 大脑快照：只含 open、字段固定；提示词含「老板的批注」与正文。
  const brainSnap = env.hub._brainSnapshot();
  assert.equal(brainSnap.reviewNotes.length, 3);
  assert.deepEqual(Object.keys(brainSnap.reviewNotes[0]).sort(), ['at', 'blockLabel', 'goalName', 'text']);
  const prompt = buildBrainPrompt(brainSnap);
  assert.match(prompt.user, /## 老板的批注（按目标汇总；这是主人对你判断的修正，必须优先响应）/);
  assert.match(prompt.user, /### A 目标（1 条未处理 \/ 0 条已处理）/);
  assert.match(prompt.user, /A 的批注：先做作品集/);
  assert.match(prompt.user, /### 总览（全局方向）/);
  assert.match(prompt.user, /总览批注：节奏放慢一点/);
  // 汇总放在「长期目标」之前，模型先看到老板的修正再看目标。
  assert.ok(prompt.user.indexOf('按目标汇总') < prompt.user.indexOf('## 长期目标'));
  assert.ok(Array.isArray(brainSnap.reviewNotesSummary));
  assert.equal(brainSnap.reviewNotesSummary.length, 3);
  assert.match(prompt.system, /未处理批注/);

  // 已处理批注不再喂给大脑。
  env.hub.updateReviewNote(overview.id, { status: 'handled' });
  const filteredSnap = env.hub._brainSnapshot();
  assert.equal(filteredSnap.reviewNotes.length, 2);
  assert.ok(!filteredSnap.reviewNotes.some((note) => note.text.includes('总览批注')));

  // 2) 夜间复盘：按目标分组 + 总览，保留五段结构。
  const nightly = env.hub._buildNightlyReviewInstruction('2026-11-30');
  assert.match(nightly, /## 老板的批注（2 条未处理/);
  assert.match(nightly, /### 目标：A 目标/);
  assert.match(nightly, /A 的批注：先做作品集/);
  assert.match(nightly, /B 的批注：别急着投简历/);
  assert.match(nightly, /## 5\. 目标下一步细节/);
  assert.match(nightly, /# 每日总结 2026-11-30/);

  // 3) 目标跟进指令：只带该目标的 open 批注（≤6 条），不含别家/总览。
  const direct = buildGoalCheckInstruction(goalA, null, env.hub.openReviewNotesForGoal(goalA.id));
  assert.match(direct, /老板的批注（1 条未处理/);
  assert.match(direct, /A 的批注：先做作品集/);
  assert.ok(!direct.includes('B 的批注'));
  assert.ok(!direct.includes('总览批注'));

  const { task } = env.hub.requestGoalCheck(goalA.id);
  assert.match(task.instruction, /A 的批注：先做作品集/);
  assert.ok(!task.instruction.includes('B 的批注'));

  // 处理掉 A 的批注后，目标跟进指令不再包含它。
  const openA = env.hub.openReviewNotesForGoal(goalA.id);
  assert.equal(openA.length, 1);
  env.hub.updateReviewNote(openA[0].id, { status: 'handled' });
  assert.deepEqual(env.hub.openReviewNotesForGoal(goalA.id), []);
  const afterHandled = buildGoalCheckInstruction(goalA, null, env.hub.openReviewNotesForGoal(goalA.id));
  assert.ok(!afterHandled.includes('A 的批注'));
});

test('老板批注：重启后从 state.json 恢复', async (t) => {
  const dataDir = await makeTempDir('butler-review-notes-');
  t.after(async () => {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  const env1 = await startHubAt(dataDir);
  await createGoal(env1, { title: '重启目标' });
  try {
    const goal = (await request(env1.base, 'GET', '/api/goals', { headers: adminHeaders(env1) })).json.goals[0];
    const created = await postNote(env1, {
      goalId: goal.id,
      blockKind: 'plan',
      blockLabel: '明天计划',
      reviewDate: '2026-12-01',
      text: '重启后还要看到这条批注',
    });
    assert.equal(created.status, 'open');
    env1.hub.schedulePersist();
    await env1.hub.flushState();
  } finally {
    await env1.close();
  }

  const env2 = await startHubAt(dataDir);
  try {
    const listed = await request(env2.base, 'GET', '/api/review-notes', {
      headers: adminHeaders(env2),
    });
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.json.notes.length, 1);
    const note = listed.json.notes[0];
    assert.equal(note.text, '重启后还要看到这条批注');
    assert.equal(note.status, 'open');
    assert.equal(note.goalName, '重启目标');
    assert.equal(note.blockKind, 'plan');
    assert.equal(note.blockLabel, '明天计划');
    assert.equal(note.reviewDate, '2026-12-01');
    assert.equal(note.handledAt, null);
  } finally {
    await env2.close();
  }
});
