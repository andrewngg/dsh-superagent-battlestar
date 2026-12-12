'use strict';

/**
 * 任务分类「待裁决」页回归（用户要求）：「把 tasks-attention 做成一个待裁决页面，
 * 方便一览等待决定的事情」。
 *
 * 约定：
 *   - 任务分类下有 .task-subtab 二级导航：data-task-view="list"（默认）/ "decisions"；
 *   - 两个面板用 data-task-panel 标记，任务列表默认显示，待裁决页默认 hidden；
 *   - 地址栏 hash 支持 #tasks 与 #tasks:decisions，写回时同步二级视图；
 *   - 待裁决页按 kind 筛选（全部/等你决定/待回答/被挡住/失败待处理/待批准），带数量统计；
 *   - 任务列表页只保留一条入口横幅（「N 项待裁决」+「打开待裁决」），不再逐条铺开。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (relPath) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');

test('index.html：任务分类有列表/指令/待裁决三个二级页，指令与待裁决默认隐藏', () => {
  const html = read('hub/web/index.html');
  const tasksView = html.slice(html.indexOf('data-cat-view="tasks"'));
  const section = tasksView.slice(0, tasksView.indexOf('data-cat-view="brain"'));

  // 二级导航三个按钮，列表默认选中
  assert.match(section, /class="[^"]*task-subtab[^"]*"[^>]*data-task-view="list"/, '缺少「任务」二级页按钮');
  assert.match(section, /class="[^"]*task-subtab[^"]*"[^>]*data-task-view="command"/, '缺少「指令」二级页按钮');
  assert.match(section, /class="[^"]*task-subtab[^"]*"[^>]*data-task-view="decisions"/, '缺少「待裁决」二级页按钮');
  assert.match(section, /data-task-view="list"[^>]*aria-selected="true"/, '任务列表应是默认选中');

  // 三个面板，指令与待裁决默认隐藏
  assert.match(section, /class="layout single" data-task-panel="list"/, '缺少任务列表面板');
  assert.match(section, /class="layout single" data-task-panel="command" hidden/, '指令面板应默认 hidden');
  assert.match(section, /data-task-panel="decisions" hidden/, '待裁决面板应默认 hidden');

  // 发指令表单搬进「指令」分页，不再挤在任务列表右栏
  const panelAt = section.indexOf('data-task-panel="command"');
  const formAt = section.indexOf('id="task-form"');
  assert.ok(panelAt >= 0 && formAt > panelAt, '发指令表单应在指令面板内');
  assert.doesNotMatch(section, /class="col-rail"/, '任务列表页不应再保留右栏发指令面板');

  // 待裁决页结构
  for (const id of ['section-decisions', 'decisions-sub', 'decisions-filter', 'decisions-summary', 'decisions-list', 'decisions-empty', 'decisions-refresh']) {
    assert.match(section, new RegExp(`id="${id}"`), `待裁决页缺少 #${id}`);
  }
  // 筛选按钮覆盖各 kind
  for (const kind of ['all', 'owner_ask', 'question', 'blocked', 'failed', 'approval']) {
    assert.match(section, new RegExp(`data-decision-filter="${kind}"`), `缺少筛选按钮：${kind}`);
  }

  // 任务列表页仍保留入口横幅（只做入口，不再逐条铺开）
  assert.match(section, /id="tasks-attention"/, '任务列表页缺少待裁决入口横幅');
  // 列表页原有结构没有在搬迁中丢掉
  for (const id of ['task-list', 'task-form', 'task-filters']) {
    assert.match(section, new RegExp(`id="${id}"`), `任务列表页缺少 #${id}`);
  }
});

test('app.js：二级视图解析 / 写回 / 显隐 / 筛选 / 入口横幅都接上', () => {
  const app = read('hub/web/assets/app.js');

  assert.match(app, /const TASK_VIEWS = \['list', 'command', 'decisions'\]/, '缺少 TASK_VIEWS');
  assert.match(app, /function taskViewOrDefault\(view\)/, '缺少 taskViewOrDefault');
  assert.match(app, /taskView: 'list',\r?\n\s+decisionFilter: 'all',/, 'state 缺少 taskView/decisionFilter 默认值');

  // hash：#tasks:command / #tasks:decisions 解析成对应视图，其余回退 list
  assert.match(app, /sub === 'decisions' \? 'decisions' : sub === 'command' \? 'command' : 'list'/, 'hash 解析未处理 tasks 二级视图');
  // hash 写回：非列表视图要带后缀
  assert.match(app, /cat === 'tasks' && taskView && taskView !== 'list'\) next = `\$\{cat\}:\$\{taskView\}`/, 'hash 写回未处理 tasks 二级视图');
  // 进入「指令」分页自动展开表单
  assert.match(app, /state\.taskView === 'command' && state\.taskFormCollapsed\) setTaskFormCollapsed\(false\)/, '进入指令分页应自动展开表单');
  // 继续/修改任务先切到指令分页，避免表单在别的分页里看不见
  assert.match(app, /function editTaskInstruction\(id\) \{[\s\S]{0,240}taskView: 'command'/, '修改指令时应切到指令分页');
  assert.match(app, /function startFollowUp\(id\) \{[\s\S]{0,300}taskView: 'command'/, '继续任务时应切到指令分页');
  // 显隐：二级页按 data-task-panel 控制
  assert.match(app, /data-task-panel\]/, '缺少 [data-task-panel] 显隐逻辑');
  assert.match(app, /panel\.hidden = cat !== 'tasks' \|\| panel\.dataset\.taskPanel !== taskView;/, '二级页隐藏规则不对');
  // 渲染：筛选 + 数量 + 空态
  assert.match(app, /function renderDecisionsPage\(\)/, '缺少 renderDecisionsPage');
  assert.match(app, /state\.attentionItems\)\.filter\(\(item\) => item\.kind === filter\)|shown = filter === 'all'/, '待裁决页缺少按 kind 筛选');
  assert.match(app, /id="task-decision-count"|#task-decision-count/, '缺少待裁决数量角标');
  // 入口横幅只做入口
  assert.match(app, /打开待裁决/, '入口横幅缺少「打开待裁决」按钮');
  // 二级页按钮与筛选事件
  assert.match(app, /\$\$\('\.task-subtab'\)\.forEach/, '缺少 task-subtab 点击事件');
  assert.match(app, /\$\$\('#decisions-filter \.filter-chip'\)\.forEach/, '缺少筛选按钮事件');
  // 进入待裁决页刷新一次
  assert.match(app, /if \(state\.taskView === 'decisions'\) void refreshAttentionInbox\(\);/, '进入待裁决页应刷新一次');

  // 英文模式：渲染时同步翻译（不依赖 MutationObserver 的异步刷新）
  assert.match(app, /sub\.textContent = tx\(items\.length/, '待裁决页副标题应同步翻译');
  assert.doesNotMatch(app, /（筛选：\$\{meta\(filter\)\.label\}）/, '副标题不应拼接中文筛选标签');
  assert.match(app, /I18N\.apply\(panel\)/, '待裁决面板重建后应定向翻译一次');
  assert.match(app, /tx\(\(ATTENTION_META\[kind\] \|\| ATTENTION_META\.blocked\)\.label\)/, '入口横幅明细应同步翻译 kind 标签');
});

test('i18n：待裁决页文案有英文（静态短语 + 动态计数）', () => {
  const sandbox = { window: {} };
  vm.runInNewContext(read('hub/web/assets/i18n.js'), sandbox, { filename: 'i18n.js' });
  const i18n = sandbox.window.ButlerI18n;
  const phrases = i18n._phrases.en;

  for (const source of ['待裁决', '任务分区', '打开待裁决', '现在没有需要你决定的事', '重新拉取待裁决列表', '指令', '发指令 / 继续任务']) {
    assert.ok(phrases[source], `短语表缺少：${source}`);
    assert.doesNotMatch(phrases[source], /[\u4e00-\u9fff]/, `短语表里 ${source} 的英文仍含中文`);
  }

  const patterns = i18n._patterns;
  const translate = (text) => {
    for (const [re, replacement] of patterns) {
      if (re.test(text)) return text.replace(re, replacement);
    }
    return text;
  };
  assert.equal(translate('3 项待裁决'), '3 decision(s) pending');
  assert.equal(translate('共 2 项等待你决定'), '2 item(s) waiting for your decision');
});
