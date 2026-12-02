'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const webDir = path.join(__dirname, '..', 'web');
const html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(webDir, 'assets', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(webDir, 'assets', 'style.css'), 'utf8');

test('任务面板：一键清空失败任务按钮与失败列表展开', () => {
  // 任务面板头部有一键清空按钮（默认隐藏，仅在失败筛选且存在可清任务时显示）。
  assert.ok(html.includes('id="tasks-clear-failed"'));
  assert.ok(html.includes('id="tasks-clear-failed" hidden'));

  // 清空逻辑覆盖「仅子任务失败」的根任务（计划/线程）。
  assert.ok(app.includes('function failedRootTasks('));
  assert.ok(app.includes('const failedRoots = failedRootTasks();'));

  // 按钮显隐与计数由 renderRecoveryHint 更新；点击绑定到批量回收。
  assert.ok(app.includes("const clearBtn = $('#tasks-clear-failed')"));
  assert.ok(app.includes('清空失败任务（'));
  assert.ok(app.includes("clearFailedBtn.addEventListener('click', () => void trashAllFailedTasks())"));

  // 失败筛选下取消移动端任务列表的最大高度，改为页面整体滚动。
  assert.ok(app.includes("is-expanded', state.taskFilter === 'failed'"));
  assert.ok(css.includes('.task-list.is-expanded { max-height: none; overflow-y: visible;'));
});
