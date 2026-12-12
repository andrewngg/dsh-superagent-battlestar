'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { probeAdb, isPermissionFailure } = require('../lib/capability');

function fakeSpawn(result) {
  return () => result;
}

test('probeAdb：未配置 adb 时标记为 skipped', () => {
  const result = probeAdb('');
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
});

test('probeAdb：adb 正常输出 version 时为 ok', () => {
  const result = probeAdb('C:\\adb\\adb.exe', {
    spawn: fakeSpawn({ status: 0, stdout: 'Android Debug Bridge version 1.0.41\n', stderr: '' }),
  });
  assert.equal(result.ok, true);
  assert.match(result.output, /Android Debug Bridge/);
});

test('probeAdb：沙箱拒绝执行（EPERM）时返回错误码，供看门狗识别', () => {
  const err = new Error('spawnSync adb.exe EPERM');
  err.code = 'EPERM';
  const result = probeAdb('C:\\adb\\adb.exe', { spawn: fakeSpawn({ error: err }) });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EPERM');
  assert.equal(isPermissionFailure(result.code), true);
});

test('probeAdb：adb 存在但非零退出码时视为不可用', () => {
  const result = probeAdb('/usr/bin/adb', {
    spawn: fakeSpawn({ status: 1, stdout: '', stderr: 'adb server version mismatch' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'exit');
  assert.match(result.error, /退出码 1/);
});

test('isPermissionFailure：只把权限类错误当作沙箱信号', () => {
  assert.equal(isPermissionFailure('EPERM'), true);
  assert.equal(isPermissionFailure('EACCES'), true);
  assert.equal(isPermissionFailure('ENOENT'), false);
  assert.equal(isPermissionFailure(''), false);
});
