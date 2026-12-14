// 任务表单「项目」字段：select2 式组合框（选已有 / 直接输入新建）。
// 这是纯静态契约测试：确保标记、样式、脚本接线与 i18n 文案在后续改动里不被拆掉。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "web");
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");

const INDEX = read("index.html");
const APP = read("assets/app.js");
const CSS = read("assets/style.css");
const I18N = read("assets/i18n.js");

test("index.html 里的项目字段是「输入框 + 下拉建议」的组合框", () => {
  assert.match(INDEX, /<div class="combo" id="req-project-combo">/, "缺少 .combo 容器");
  assert.match(INDEX, /<input[^>]*id="req-project"[^>]*role="combobox"/, "输入框缺少 combobox 角色");
  assert.match(INDEX, /<input[^>]*id="req-project"[^>]*aria-controls="req-project-menu"/, "输入框缺少 aria-controls");
  assert.match(INDEX, /<ul class="combo-menu" id="req-project-menu" role="listbox" hidden>/, "缺少下拉建议容器");
  assert.match(INDEX, /选择已有项目，或输入新项目名/, "缺少 placeholder 提示");
  assert.match(INDEX, /下拉选择已有项目，也可直接输入新项目名/, "缺少字段说明");
});

test("app.js 已接好组合框：建议列表、键盘操作、选中与关闭", () => {
  assert.match(APP, /function projectMenuItems\(filter = ''\)/);
  assert.match(APP, /function renderProjectMenu\(\)/);
  assert.match(APP, /function pickProject\(key\)/);
  assert.match(APP, /function moveProjectCursor\(delta\)/);
  assert.match(APP, /projectCursor: -1/);
  assert.match(APP, /const projectMenu = \$\('#req-project-menu'\)/);
  assert.match(APP, /addEventListener\('input', \(\) => \{\r?\n\s*state\.projectCursor = -1;/, "input 事件应重置高亮");
  assert.match(APP, /event\.key === 'ArrowDown' \|\| event\.key === 'ArrowUp'/, "缺少方向键支持");
  assert.match(APP, /event\.key === 'Enter'/, "缺少回车选中");
  assert.match(APP, /if \(projectMenuOpen\(\)\) renderProjectMenu\(\);/, "加载完项目后应补渲染已打开的菜单");
});

test("样式与 i18n：组合框视觉与英文文案齐全", () => {
  assert.match(CSS, /\.combo-menu \{/);
  assert.match(CSS, /\.combo-option\.is-active/);
  for (const phrase of [
    "选择已有项目，或输入新项目名",
    "下拉选择已有项目，也可直接输入新项目名；从项目卡片点「新建任务」会自动填好。",
    "项目列表加载中…",
    "也可直接输入新项目名，回车即可创建",
  ]) {
    assert.ok(I18N.includes(`'${phrase}'`), `i18n 缺少短语：${phrase}`);
  }
  assert.match(I18N, /没有匹配项目：直接回车创建「\(\.\+\)」/);
});
