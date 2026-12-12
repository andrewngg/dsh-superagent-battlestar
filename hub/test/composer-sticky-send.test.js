'use strict';

/**
 * 前端静态回归：横屏/矮窗口下「发送指令」按钮必须常驻可见。
 *
 * 背景：任务页右栏的「发指令」表单比窗口高时（宽而矮的横屏），底部 .composer-foot
 * 会滚出视野，用户只能靠 Ctrl+Enter 发送。修复方式是把 .composer-foot 吸底
 * （桌面/平板布局 `position: sticky; bottom: 6px`），这里锁定该行为不被回退：
 *   - 必须在 min-width:601px 的媒体查询内生效（手机端有固定底部导航，不能吸底）；
 *   - 必须带不透明背景，吸底时不与下方字段文字重叠；
 *   - 表单折叠时仍由全局 `[hidden] { display: none !important }` 隐藏，不出现幽灵按钮。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('矮窗口下发送操作栏吸底，桌面布局内常驻可见', () => {
  const css = read('hub/web/assets/style.css');

  // 吸底规则必须挂在桌面/平板媒体查询里，且作用在 #task-form 的 .composer-foot 上。
  assert.match(
    css,
    /@media \(min-width: 601px\) \{\s*#task-form \.composer-foot \{\s*position: sticky;/,
    '应在 min-width:601px 下把 .composer-foot 设为 sticky（手机端底部导航会遮挡，不能吸底）',
  );
  assert.match(
    css,
    /@media \(min-width: 601px\) \{[\s\S]{0,600}?position: sticky;[\s\S]{0,200}?bottom: 6px;/,
    '吸底偏移应为 6px，保证发送按钮与窗口底部留出间距',
  );

  const stickyBlock = /@media \(min-width: 601px\) \{\s*#task-form \.composer-foot \{([\s\S]*?)\n  \}/.exec(css);
  assert.ok(stickyBlock, '应能定位到吸底样式块');
  const body = stickyBlock[1];
  assert.match(body, /background:\s*linear-gradient\(/, '吸底栏要有不透明背景，避免与滚动中的字段文字重叠');
  assert.match(body, /z-index:\s*[1-9]/, '吸底栏需要提升层级，盖在字段之上');
  assert.doesNotMatch(body, /display:\s*none/, '吸底栏不能隐藏，否则按钮仍不可见');

  // 手机端（≤600px）不得对表单底部操作栏吸底。
  const mobileBlock = css.slice(css.indexOf('@media (max-width: 600px)'));
  assert.doesNotMatch(
    mobileBlock.slice(0, 8000),
    /#task-form \.composer-foot \{[^}]*position: sticky/,
    '手机端有 fixed 底部导航，不应再吸底',
  );
});

test('折叠表单不显示发送按钮，吸底不会出现幽灵操作栏', () => {
  const css = read('hub/web/assets/style.css');
  assert.match(css, /\[hidden\] \{ display: none !important; \}/, '折叠/隐藏元素必须真的不渲染');
  const html = read('hub/web/index.html');
  assert.match(html, /<form id="task-form" autocomplete="off" hidden>/, '指令表单默认收起');
  assert.match(html, /<button type="submit"[^>]*id="send-btn"/, '发送按钮仍在表单底部操作栏内');
});
