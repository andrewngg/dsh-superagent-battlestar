'use strict';

/**
 * 前端静态回归：目标页的子目标默认折叠。
 *
 * 背景（用户反馈）：目标一多，每个主目标下面直接铺开全部子目标卡片，
 * 目标页第一次打开就要频繁下拉。这里锁定：
 * 1. 主目标卡片下先渲染「展开 N 个子目标」开关，子目标列表默认不显示；
 * 2. 只有 `.goal-tree.is-open` 时才显示子目标；
 * 3. 点开关切换展开状态（会话内记忆，刷新后回到默认折叠）；
 * 4. 英文模式下开关文案有对应翻译。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (relPath) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');

test('目标页子目标默认折叠，点开关才展开', () => {
  const app = read('hub/web/assets/app.js');
  assert.match(app, /function goalSubgoalsOpen\(id\)/, '应有子目标展开状态查询');
  assert.match(app, /function goalSubgoalToggle\(id, count, open\)/, '应渲染子目标折叠开关');
  assert.match(app, /function toggleGoalSubgoals\(button\)/, '应有切换展开状态的函数');
  assert.match(app, /'aria-expanded': open \? 'true' : 'false'/, '开关应带 aria-expanded');
  assert.match(app, /'aria-controls': goalSubgoalsId\(id\)/, '开关应关联子目标列表');

  // 默认收起：goalTreeCard 只在会话里点开过（state.subgoalOpen）时才加 is-open。
  assert.match(
    app,
    /function goalTreeCard\(goal\) \{[\s\S]{0,400}const open = goalSubgoalsOpen\(goal\.id\);[\s\S]{0,200}wrap\.classList\.toggle\('is-open', open\)/,
    'goalTreeCard 应按会话内展开状态决定是否 is-open',
  );
  assert.match(app, /state\.subgoalOpen = new Set\(\)/, '展开状态应存在会话内 Set，刷新后回到默认折叠');
  assert.doesNotMatch(app, /localStorage[\s\S]{0,40}subgoal|subgoal[\s\S]{0,40}localStorage/i, '不应持久化子目标展开状态');

  const toggleBody = app.match(/function toggleGoalSubgoals\(button\) \{[\s\S]*?\n  \}/);
  assert.ok(toggleBody, '应能读到 toggleGoalSubgoals 实现');
  assert.match(toggleBody[0], /if \(open\) state\.subgoalOpen\.add\(id\);/, '展开时记住');
  assert.match(toggleBody[0], /else state\.subgoalOpen\.delete\(id\);/, '收起时清掉');
  assert.match(toggleBody[0], /button\.setAttribute\('aria-expanded', open \? 'true' : 'false'\)/, '切换后同步 aria-expanded');
});

test('样式表默认隐藏子目标列表，展开态才显示', () => {
  const css = read('hub/web/assets/style.css');
  assert.match(css, /\.goal-subgoals \{\s*display: none;/, '子目标列表默认 display:none');
  assert.match(css, /\.goal-tree\.is-open > \.goal-subgoals \{ display: flex; \}/, 'is-open 时显示子目标');
  assert.match(css, /\.goal-subgoal-toggle \{/, '应有折叠开关样式');
  assert.match(css, /\.goal-tree\.is-open > \.goal-subgoal-toggle \.icon \{ transform: rotate\(90deg\); \}/, '展开时箭头旋转');
});

test('子目标折叠开关的英文文案已覆盖，静态资源版本号一致', () => {
  const i18n = read('hub/web/assets/i18n.js');
  assert.match(i18n, /\[\/\^展开 \(\\d\+\) 个子目标\$\/, 'Show \$1 sub-goal\(s\)'\]/, '展开文案要有英文模式');
  assert.match(i18n, /\[\/\^收起 \(\\d\+\) 个子目标\$\/, 'Hide \$1 sub-goal\(s\)'\]/, '收起文案要有英文模式');

  const html = read('hub/web/index.html');
  const versions = [...html.matchAll(/\?v=([A-Za-z0-9]+)/g)].map((match) => match[1]);
  assert.equal(versions.length, 4, 'index.html 应有 4 处静态资源版本号');
  assert.equal(new Set(versions).size, 1, '静态资源版本号应保持一致');
});
