'use strict';

/**
 * 任务页补全与筛选测试：
 * 1) /api/tasks 的 offset 分页（旧任务/历史线程根能被找回）；
 * 2) 前端任务页「非每日任务 / 每日任务 / 全部任务」、搜索、加载更多与快照合并静态契约；
 * 3) 新增中文 UI 文案的英文翻译覆盖。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  startTestHub,
  request,
  adminHeaders,
  createTask,
} = require('./_helpers.js');

const root = path.join(__dirname, '..', 'web');

test('GET /api/tasks 支持 offset 分页并保留旧任务', async (t) => {
  const env = await startTestHub(t);
  const created = [];
  for (let i = 0; i < 5; i += 1) {
    const task = await createTask(env, { instruction: `分页测试任务 ${i}` });
    created.push(task);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const headers = adminHeaders(env);
  const page0 = await request(env.base, 'GET', '/api/tasks?limit=2&offset=0', { headers });
  const page1 = await request(env.base, 'GET', '/api/tasks?limit=2&offset=2', { headers });
  const page2 = await request(env.base, 'GET', '/api/tasks?limit=2&offset=4', { headers });
  assert.equal(page0.status, 200);
  assert.equal(page1.status, 200);
  assert.equal(page2.status, 200);
  assert.equal(page0.json.tasks.length, 2);
  assert.equal(page1.json.tasks.length, 2);
  assert.equal(page2.json.tasks.length, 1);
  const ids = [...page0.json.tasks, ...page1.json.tasks, ...page2.json.tasks].map((task) => task.id);
  assert.equal(new Set(ids).size, 5, '分页结果不应重复或遗漏');
  assert.deepEqual(ids, [...created].reverse().map((task) => task.id), '按 createdAt 倒序分页');

  const beyond = await request(env.base, 'GET', '/api/tasks?limit=5&offset=99', { headers });
  assert.equal(beyond.status, 200);
  assert.equal(beyond.json.tasks.length, 0);
});

test('任务页静态契约：每日/非每日筛选、搜索、加载更多与完整任务集合并', () => {
  const app = fs.readFileSync(path.join(root, 'assets', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const i18n = fs.readFileSync(path.join(root, 'assets', 'i18n.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'assets', 'style.css'), 'utf8');

  assert.match(app, /taskKind:\s*'manual'/);
  assert.match(app, /function isRoutineTask\(/);
  assert.match(app, /function taskMatchesSearch\(/);
  assert.match(app, /async function ensureAllTasksLoaded\(/);
  assert.match(app, /offset=\$\{offset\}/);
  assert.match(app, /state\.taskKind/);
  assert.match(app, /state\.taskSearch/);
  assert.match(app, /taskVisibleLimit \+= 40/);
  assert.match(app, /function searchEditDistanceAtMost\(/);
  assert.match(app, /if \(!wasSearching && taskSearch\.value\.trim\(\)\) state\.taskKind = 'all';/);
  assert.match(html, /id="task-kind-filters"/);
  assert.match(html, /data-kind="manual"[\s\S]*?data-kind="daily"[\s\S]*?data-kind="all"/);
  assert.match(html, /id="task-search"/);
  assert.match(html, /模糊搜索任务（指令、ID、输出）/);
  assert.match(html, /id="tasks-load-more"/);
  assert.match(html, /20261217c/);
  assert.match(css, /\.task-load-more\[hidden\]\s*\{\s*display:\s*none;/);
  for (const phrase of ['非每日任务', '每日任务', '全部任务', '加载更多任务', '没有匹配的任务', '模糊搜索任务（指令、ID、输出）']) {
    assert.ok(i18n.includes(phrase), `i18n.js 缺少文案：${phrase}`);
  }
  // 主任务卡片收起时展示最后一次子任务，点开详情或直接「从此步继续」。
  assert.match(app, /function lastSubtaskOf\(/);
  assert.match(app, /function taskLastChildRow\(/);
  assert.match(app, /action === 'follow-up-child'\) startFollowUp\(actionBtn\.dataset\.taskId\)/);
  assert.match(css, /\.task-last-child\s*\{/);
  assert.ok(i18n.includes('最后子任务'), 'i18n.js 缺少文案：最后子任务');
  // 任务列表按同线程最后发起的子任务时间倒序。
  assert.match(app, /function taskLatestSubtaskAt\(/);
  assert.match(app, /latestSubtaskAt: taskLatestSubtaskAt\(root, group\)/);
});

test('任务排序时间：按子任务最近创建时间取最大值，忽略主任务自身和已删除任务', () => {
  const app = fs.readFileSync(path.join(root, 'assets', 'app.js'), 'utf8');
  const match = app.match(/function taskLatestSubtaskAt\(root, group\) \{[\s\S]*?\n  \}/);
  assert.ok(match, '未找到 taskLatestSubtaskAt 源码');
  const parseIso = (value) => {
    const at = Date.parse(value);
    return Number.isFinite(at) ? at : null;
  };
  const arr = (value) => (Array.isArray(value) ? value : []);
  const isTrashed = (item) => Boolean(item && (item.trashed || item.trashedAt));
  const taskLatestSubtaskAt = new Function(
    'arr', 'parseIso', 'isTrashed',
    `${match[0]}\nreturn taskLatestSubtaskAt;`,
  )(arr, parseIso, isTrashed);

  const rootTask = { id: 'root', createdAt: '2026-12-14T08:00:00.000Z' };
  assert.equal(
    taskLatestSubtaskAt(rootTask, [rootTask, { id: 'child', createdAt: '2026-12-16T20:42:08.995Z' }]),
    Date.parse('2026-12-16T20:42:08.995Z'),
  );
  assert.equal(
    taskLatestSubtaskAt(rootTask, [rootTask, { id: 'child-late', createdAt: '2026-12-16T20:40:00.000Z' }, { id: 'child-latest', createdAt: '2026-12-16T20:42:08.995Z' }]),
    Date.parse('2026-12-16T20:42:08.995Z'),
  );
  assert.equal(
    taskLatestSubtaskAt(rootTask, [rootTask, { id: 'trash', createdAt: '2026-12-17T00:00:00.000Z', trashedAt: '2026-12-17T01:00:00.000Z' }]),
    Date.parse('2026-12-14T08:00:00.000Z'),
  );
  // 没有子任务时退回主任务自身创建时间
  assert.equal(taskLatestSubtaskAt(rootTask, [rootTask]), Date.parse('2026-12-14T08:00:00.000Z'));
});

test('最后子任务：按计划步骤/创建时间取最后一条，并跳过已归档与已删除', () => {
  const app = fs.readFileSync(path.join(root, 'assets', 'app.js'), 'utf8');
  const match = app.match(/function lastSubtaskOf\(task\) \{[\s\S]*?\n  \}/);
  assert.ok(match, '未找到 lastSubtaskOf 源码');
  const state = {
    tasks: [
      { id: 'c1', planStep: 1, createdAt: '2026-12-17T01:00:00Z' },
      { id: 'c2', planStep: 3, createdAt: '2026-12-17T02:00:00Z' },
      { id: 'c3', planStep: 2, createdAt: '2026-12-17T03:00:00Z' },
      { id: 'c4', planStep: 9, createdAt: '2026-12-17T04:00:00Z', archived: true },
    ],
  };
  const childTasksOf = (task) => (task.childTaskIds || []).map((id) => state.tasks.find((item) => item.id === id)).filter(Boolean);
  const isTrashed = (item) => !!item.trashed;
  const lastSubtaskOf = new Function('state', 'childTasksOf', 'isTrashed', `${match[0]}\nreturn lastSubtaskOf;`)(state, childTasksOf, isTrashed);

  assert.equal(lastSubtaskOf({ id: 'root' }), null, '非计划任务不应有最后子任务');
  assert.equal(lastSubtaskOf({ id: 'root', isPlan: true, childTaskIds: ['c1', 'c2', 'c3', 'c4'] }).id, 'c2');
  state.tasks = [
    { id: 'd1', createdAt: '2026-12-17T01:00:00Z' },
    { id: 'd2', createdAt: '2026-12-17T03:00:00Z' },
    { id: 'd3', createdAt: '2026-12-17T02:00:00Z', trashed: true },
  ];
  assert.equal(lastSubtaskOf({ id: 'root', isPlan: true, childTaskIds: ['d1', 'd2', 'd3'] }).id, 'd2');
});

test('任务模糊搜索：包含/子序列/拼写近似匹配与排序打分', () => {
  const app = fs.readFileSync(path.join(root, 'assets', 'app.js'), 'utf8');
  const start = app.indexOf('  function searchCompact(value)');
  const end = app.indexOf('  function filteredTasks()', start);
  assert.ok(start >= 0 && end > start, '未找到搜索函数源码');
  const source = app.slice(start, end);
  const state = { taskSearch: '' };
  const helpers = new Function('state', `${source}\nreturn { searchTermScore, taskSearchScore, taskMatchesSearch };`)(state);

  assert.ok(helpers.searchTermScore('终止', '启动 terminal 任务') === 0);
  assert.ok(helpers.searchTermScore('terminal', '启动 terminal 任务') > 0, '包含应命中');
  assert.ok(helpers.searchTermScore('terminl', '启动 terminal 任务') > 0, '拼写近似应命中');
  assert.ok(helpers.searchTermScore('tsk3d', 'task_3d41au2f') > 0, '去标点/子序列应命中');
  assert.equal(helpers.searchTermScore('zzzzzz', 'terminal task'), 0);
  assert.ok(helpers.searchTermScore('terminal', '启动 terminal 任务') > helpers.searchTermScore('tsk', 'terminal task'));

  state.taskSearch = 'terminal 任务';
  const group = [
    { id: 'task_0p5i9qqr', instruction: '启动 terminal 任务并汇报结果', requirements: {}, context: {} },
    { id: 'task_3d41au2f', instruction: '继续', output: 'terminal 完成', requirements: {}, context: {} },
  ];
  assert.ok(helpers.taskSearchScore(group[0], group) > 0, '多关键词应命中同线程');
  assert.ok(helpers.taskMatchesSearch(group[0], group));
  state.taskSearch = '不存在的关键词xyz';
  assert.equal(helpers.taskSearchScore(group[0], group), 0);
});
