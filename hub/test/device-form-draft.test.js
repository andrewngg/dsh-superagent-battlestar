'use strict';

/**
 * 设备抽屉输入草稿保护（2026-12-11）：
 * 设备每次心跳都会改 lastSeenAt，抽屉指纹随之变化触发重建。
 * 如果「添加服务 / 在设备上打开网页」的输入不写草稿，输入到一半就会
 * 被重建清空（看起来像页面一直在刷新）。这里静态锁住草稿链路，
 * 避免以后重构 buildDeviceBody 时又把保护弄丢。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const appPath = path.join(__dirname, '..', 'web', 'assets', 'app.js');
const src = fs.readFileSync(appPath, 'utf8');

test('设备抽屉表单草稿：状态、助手与重建保护齐全', () => {
  assert.match(src, /let deviceServiceFormDraft = null;/);
  assert.match(src, /let deviceDrawerRefreshTimer = null;/);
  assert.match(src, /function deviceServiceFormOf\(id\)/);
  assert.match(src, /function saveDeviceServiceFormDraft\(id, patch\)/);
  assert.match(src, /function clearDeviceServiceFormDraft\(id\)/);
  assert.match(src, /function deviceFormInputFocused\(\)/);
  assert.match(src, /function scheduleDeviceDrawerRefresh\(id\)/);
  assert.match(src, /if \(!force && deviceFormInputFocused\(\)\) \{\s+scheduleDeviceDrawerRefresh\(id\);/);
});

test('服务表单与打开网页输入都实时写草稿、重建后回填', () => {
  assert.match(src, /saveDeviceServiceFormDraft\(device\.id, \{ serviceName: event\.target\.value \}\)/);
  assert.match(src, /saveDeviceServiceFormDraft\(device\.id, \{ servicePort: event\.target\.value \}\)/);
  assert.match(src, /saveDeviceServiceFormDraft\(device\.id, \{ servicePath: event\.target\.value \}\)/);
  assert.match(src, /saveDeviceServiceFormDraft\(device\.id, \{ openUrl: event\.target\.value \}\)/);
  assert.match(src, /serviceNameInput\.value = String\(formDraft\.serviceName \|\| ''\);/);
  assert.match(src, /openUrlInput\.value = String\(formDraft\.openUrl \|\| ''\);/);
});

test('关闭/打开抽屉清空草稿，添加成功后清空服务字段但保留网址', () => {
  assert.match(src, /clearDeviceServiceFormDraft\(state\.drawer\.id\);/);
  assert.match(src, /deviceServiceFormDraft = null;\s+if \(deviceDrawerRefreshTimer\)/);
  assert.match(
    src,
    /saveDeviceServiceFormDraft\(device\.id, \{ serviceName: '', servicePort: '', servicePath: '', serviceScheme: 'http' \}\);/,
  );
});
