'use strict';

/**
 * 前端静态回归：发指令表单每次打开都默认收起。
 *
 * 背景：任务页右栏的「发指令」表单长期占满一屏，用户看下方任务列表时需要先滚动。
 * 这里锁定：默认收起、按钮初始文案是「展开」、点按钮可展开/收起，
 * 且「继续任务/修改指令」会自动展开（不因为收起而看不到输入框）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('发指令表单默认收起、按钮初始为展开，继续或修改任务时自动展开', () => {
  const html = read('hub/web/index.html');
  assert.match(html, /id="task-form-toggle"/, '应有展开/收起按钮');
  assert.match(html, /aria-controls="task-form"/, '按钮应关联指令表单');
  assert.match(html, /aria-expanded="false"/, '初始应收起');
  assert.match(html, /id="task-form-toggle-label">展开</, '收起时按钮文案应为「展开」');
  assert.match(html, /<form id="task-form" autocomplete="off" hidden>/, '指令表单默认应收起');

  const app = read('hub/web/assets/app.js');
  assert.match(app, /function setTaskFormCollapsed\(collapsed, options = \{\}\)/, '应有统一折叠函数');
  assert.match(app, /form\.hidden = state\.taskFormCollapsed/, '折叠应隐藏表单');
  assert.match(app, /label\.textContent = state\.taskFormCollapsed \? '展开' : '收起'/, '按钮文案应切换');
  assert.match(app, /setTaskFormCollapsed\(state\.taskView !== 'command'\);/, '启动时默认收起（深链直达指令分页除外）');
  assert.match(app, /taskFormToggle\.addEventListener\('click'/, '按钮应绑定点击事件');
  assert.doesNotMatch(app, /butler\.taskFormCollapsed/, '不应持久化展开状态，每次打开都默认收起');

  assert.match(app, /function editTaskInstruction\(id\) \{[\s\S]{0,240}setTaskFormCollapsed\(false\)/, '修改指令时应自动展开');
  assert.match(app, /function startFollowUp\(id\) \{[\s\S]{0,240}setTaskFormCollapsed\(false\)/, '继续任务时应自动展开');
});
