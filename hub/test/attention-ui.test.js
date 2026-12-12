'use strict';

/**
 * 前端静态回归：任务页也需要能看到「待裁决」完整内容。
 *
 * 背景：注意力收件箱原本只在概览页，任务页看不到管家提问的选项说明，
 * 用户必须离开任务页才能裁决。这里锁定三件事：
 *  - 任务页有收件箱挂载点；
 *  - 渲染函数/选项说明样式存在；
 *  - 「查看完整内容」动作与滚动定位存在。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('任务页展示需要你处理的事项，并支持查看完整裁决内容', () => {
  const html = read('hub/web/index.html');
  assert.match(html, /id="tasks-attention"/, '任务页应有 #tasks-attention 挂载点');

  const app = read('hub/web/assets/app.js');
  assert.match(app, /function renderTasksAttention\(\)/, '应存在 renderTasksAttention');
  assert.match(app, /renderTasksAttention\(\)/, '渲染流程应调用 renderTasksAttention');
  assert.match(app, /tasks-attention/, '应引用 #tasks-attention');
  assert.match(app, /attention-action-detail/, '选项说明应有独立样式节点');
  assert.match(app, /attention-actions-rich/, '带说明的裁决选项应使用纵向布局类');
  assert.match(app, /kind === 'view'/, '应处理「查看完整内容」动作');
  assert.match(app, /attention-item-rich/, '带说明的裁决项应换行，按钮不能和正文挤在同一行');
  assert.match(app, /hideCancel/, '查看完整内容应弹出只读详情对话框');
  assert.match(app, /title: item\.title \|\| '查看完整内容'/, '查看完整内容应展示完整正文');

  const css = read('hub/web/assets/style.css');
  assert.match(css, /\.tasks-attention/, '应有任务页收件箱样式');
  assert.match(css, /\.attention-action-detail/, '应有选项说明样式');
  assert.match(css, /\.attention-actions\.attention-actions-rich/, '裁决选项应纵向全宽排列');
  assert.match(css, /white-space: normal/, '选项文案应允许换行，不能把页面撑宽');
  assert.match(css, /\.attention-item\.attention-item-rich/, '带说明的裁决项正文与按钮应上下分行');
  assert.match(css, /#modal-message \{ white-space: pre-wrap/, '详情对话框应保留换行');
  assert.match(css, /@media \(max-width: 720px\)/, '窄屏应收起横向排列');
});
