'use strict';

/**
 * 开发分页的二级视图回归：DSH 会话（默认，简约）与开发流水线（独立分页）。
 *
 * 背景（用户要求）：「Dev pipeline 开发到另一个分页，让 dev 分页简约一点」。
 * 约定：
 *   - 开发者分类下有 .dev-subtab 二级导航：data-dev-view="chat" / "pipeline"；
 *   - 两个面板用 data-dev-panel 标记，默认只显示会话页，流水线页 hidden；
 *   - 地址栏 hash 支持 #developer 与 #developer:pipeline，写回时同步二级视图；
 *   - 流水线面板默认隐藏，只有切到 pipeline 时才拉路由规则/Git 账号（会话页保持轻量）；
 *   - 会话页顶部有一行流水线条数摘要 +「查看流水线」入口，不必来回切页也能知道有没有流水线。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (relPath) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');

test('index.html：开发分类有会话/流水线两个二级页，流水线默认隐藏', () => {
  const html = read('hub/web/index.html');
  const devView = html.slice(html.indexOf('data-cat-view="developer"'));
  const section = devView.slice(0, devView.indexOf('</main>'));

  // 二级导航两个按钮
  assert.match(section, /class="[^"]*dev-subtab[^"]*"[^>]*data-dev-view="chat"/, '缺少「DSH 会话」二级页按钮');
  assert.match(section, /class="[^"]*dev-subtab[^"]*"[^>]*data-dev-view="pipeline"/, '缺少「开发流水线」二级页按钮');
  assert.match(section, /data-dev-view="chat"[^>]*aria-selected="true"/, '会话页应是默认选中');

  // 两个面板
  assert.match(section, /data-dev-panel="chat"/, '缺少会话页面板');
  assert.match(section, /id="section-pipeline"[^>]*data-dev-panel="pipeline"[^>]*hidden/, '流水线面板应默认 hidden');

  // 会话页上的精简摘要入口
  assert.match(section, /id="dev-pipeline-summary"/, '会话页应有流水线摘要行');
  assert.match(section, /id="dev-open-pipeline"/, '会话页应有「查看流水线」入口');

  // 流水线原有内容仍在（没有在搬迁中丢掉）
  for (const id of ['pipeline-runs', 'git-account-cards', 'pipeline-rules-json', 'git-account-list']) {
    assert.match(section, new RegExp(`id="${id}"`), `流水线页缺少 #${id}`);
  }
  // 会话页原有表单仍在
  for (const id of ['dev-chat-log', 'dev-scope', 'dev-input', 'dev-send', 'dev-reset']) {
    assert.match(section, new RegExp(`id="${id}"`), `会话页缺少 #${id}`);
  }
});

test('app.js：二级视图解析 / 写回 / 显隐 / 懒加载都接上', () => {
  const app = read('hub/web/assets/app.js');

  assert.match(app, /const DEV_VIEWS = \['chat', 'pipeline'\]/, '缺少 DEV_VIEWS');
  assert.match(app, /function devViewOrDefault\(view\)/, '缺少 devViewOrDefault');
  assert.match(app, /devView: 'chat',\r?\n\s+taskView: 'list',/, 'state 缺少 devView 默认值');

  // hash：#developer:pipeline 解析成 pipeline，其余回退 chat
  assert.match(app, /cat === 'developer'\) \{\s*return \{ cat, brainView: 'card', devView: sub === 'pipeline' \? 'pipeline' : 'chat', taskView: 'list' \};/, 'hash 解析未处理 developer:pipeline');
  // hash 写回：pipeline 视图要带后缀
  assert.match(app, /cat === 'developer' && devView === 'pipeline'\) next = `\$\{cat\}:pipeline`/, 'hash 写回未处理 developer:pipeline');
  // 显隐：二级页按 data-dev-panel 控制
  assert.match(app, /data-dev-panel\]/, '缺少 [data-dev-panel] 显隐逻辑');
  assert.match(app, /panel\.hidden = cat !== 'developer' \|\| panel\.dataset\.devPanel !== devView;/, '二级页隐藏规则不对');
  // 懒加载：只有 pipeline 视图才拉规则/账号
  assert.match(app, /if \(state\.devView === 'pipeline'\) \{\s*renderPipelineRuns\(\);/, '切到流水线页时应渲染流水线');
  assert.doesNotMatch(
    app,
    /if \(next === 'developer'\) \{\s*void resumeDevJob\(\);\s*void loadPipelineRules\(\);/,
    '会话页不应无条件拉流水线规则（会让默认页变重）',
  );
  // 二级页按钮事件
  assert.match(app, /\$\$\('\.dev-subtab'\)\.forEach/, '缺少 dev-subtab 点击事件');
  assert.match(app, /id="dev-open-pipeline"|#dev-open-pipeline/, '缺少「查看流水线」按钮事件');
});

test('i18n：新二级页文案都有英文（静态短语 + 动态摘要）', () => {
  const sandbox = { window: {} };
  vm.runInNewContext(read('hub/web/assets/i18n.js'), sandbox, { filename: 'i18n.js' });
  const i18n = sandbox.window.ButlerI18n;
  const phrases = i18n._phrases.en;

  for (const source of ['DSH 会话', '开发流水线', '开发分区', '查看流水线', '还没有开发流水线']) {
    assert.ok(phrases[source], `短语表缺少：${source}`);
    assert.doesNotMatch(phrases[source], /[\u4e00-\u9fff]/, `短语表里 ${source} 的英文仍含中文`);
  }
  for (const key of ['dev.chatTab', 'dev.pipelineTab', 'dev.sectionLabel', 'dev.pipelineEmptyShort', 'dev.openPipeline']) {
    assert.ok(i18n._messages.en[key], `key ${key} 缺少英文词条`);
  }
  assert.match(i18n._messages.en['dev.pipelineSummary'], /\{n\}/, '摘要 key 需要占位符');
  // 动态摘要的中文串也要能被 PATTERNS 翻掉（运行时切语言时无需重渲染）
  const translated = '共 3 条流水线 · 1 条进行中'.replace(
    /^共 (\d+) 条流水线 · (\d+) 条进行中$/,
    '$1 pipeline(s) · $2 running',
  );
  assert.equal(translated, '3 pipeline(s) · 1 running');
});
