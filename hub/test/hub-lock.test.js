'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { lockPath, readLock, acquireHubLock, releaseHubLock, isPidAlive } = require('../lib/hub-lock');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-lock-'));
}

function spawnSleeper() {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
}

test('获取/读取/释放锁', () => {
  const dir = tempDir();
  try {
    const lock = acquireHubLock(dir, { port: 7317, host: '0.0.0.0' });
    assert.equal(lock.pid, process.pid);
    const stored = readLock(dir);
    assert.equal(stored.pid, process.pid);
    assert.equal(stored.port, 7317);
    releaseHubLock(dir);
    assert.equal(readLock(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同一进程重复获取视为覆盖（自重启等价场景）', () => {
  const dir = tempDir();
  try {
    acquireHubLock(dir, { port: 7317 });
    const second = acquireHubLock(dir, { port: 7317, restart: true });
    assert.equal(second.pid, process.pid);
    releaseHubLock(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('存活的其他进程持锁时拒绝启动', async () => {
  const dir = tempDir();
  const child = spawnSleeper();
  try {
    fs.writeFileSync(lockPath(dir), JSON.stringify({ pid: child.pid, port: 9999 }));
    assert.throws(
      () => acquireHubLock(dir, { port: 7317 }),
      (err) => err && err.code === 'HUB_LOCK_HELD' && err.lock && err.lock.pid === child.pid
    );
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('force=true 可接管存活进程的锁（自重启）', () => {
  const dir = tempDir();
  const child = spawnSleeper();
  try {
    fs.writeFileSync(lockPath(dir), JSON.stringify({ pid: child.pid, port: 9999 }));
    const lock = acquireHubLock(dir, { port: 7317 }, { force: true });
    assert.equal(lock.pid, process.pid);
    releaseHubLock(dir);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('陈旧锁（进程已不存在）可被接管', () => {
  const dir = tempDir();
  try {
    const deadPid = 999999; // 几乎不可能存在；若偶然存在则跳过断言
    if (!isPidAlive(deadPid)) {
      fs.writeFileSync(lockPath(dir), JSON.stringify({ pid: deadPid, port: 9999 }));
      const lock = acquireHubLock(dir, { port: 7318 });
      assert.equal(lock.pid, process.pid);
      assert.equal(readLock(dir).port, 7318);
    }
    releaseHubLock(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
