'use strict';

/**
 * 前端静态回归：目标到点已改为自主运行，卡片文案不能还写着「等待同意」。
 *
 * 背景：目标调度器已改为到点直接创建并执行跟进任务（不再生成待确认提案），
 * 但目标卡片「下次执行」仍残留旧文案「到点先征求你的同意」，会让主人误以为
 * 子目标/目标任务卡在等待批准。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = path.join(ROOT, 'hub', 'web', 'assets', 'app.js');

test('目标卡片：到点自主执行，不再提示等待主人同意', () => {
  const app = fs.readFileSync(APP, 'utf8');
  assert.match(app, /到点自动执行/, '目标卡片应提示「到点自动执行」');
  assert.doesNotMatch(app, /到点先征求你的同意/, '不应再提示等待同意');
  assert.doesNotMatch(app, /等你同意后才执行/, '旧版待确认提案不应再写「等你同意」');
});

test('目标卡片：旧版 pendingApproval 只作为兼容数据提示', () => {
  const app = fs.readFileSync(APP, 'utf8');
  assert.match(app, /旧版待确认提案/, '旧版待确认提案应有兼容说明');
});
