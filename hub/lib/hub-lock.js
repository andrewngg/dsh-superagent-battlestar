'use strict';

/**
 * 数据目录单实例锁：避免两个 Hub 进程同时使用同一个 data-dir（状态文件互相覆盖、任务"卡住"）。
 *
 * 锁文件：<dataDir>/hub.lock.json
 *   { pid, port, host, version, cwd, startedAt, restart }
 *
 * 规则：
 * - 启动时若锁存在且 pid 仍存活（且不是自己）→ 拒绝启动（HUB_LOCK_HELD）。
 * - 自重启（BUTLER_RESTART=1）允许接管锁：旧进程正在退出，新进程需要无缝接替。
 * - 正常关闭/退出时只删除自己持有的锁（pid 匹配）。
 */

const fs = require('node:fs');
const path = require('node:path');

const LOCK_FILE = 'hub.lock.json';

function lockPath(dataDir) {
  return path.join(dataDir, LOCK_FILE);
}

/** 判断 pid 是否还存活（EPERM 视为存活：进程存在但无权操作）。 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function readLock(dataDir) {
  try {
    const raw = fs.readFileSync(lockPath(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 获取数据目录锁；已有存活实例占用时抛出 HUB_LOCK_HELD。
 * @param {string} dataDir
 * @param {object} info 额外写入锁文件的信息（port/host/version/cwd/restart）
 * @param {{force?: boolean}} options force=true 时接管（自重启用）
 */
function acquireHubLock(dataDir, info = {}, { force = false } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const existing = readLock(dataDir);
  if (existing && existing.pid !== process.pid && isPidAlive(existing.pid) && !force) {
    const err = new Error(
      `数据目录「${dataDir}」已被运行中的 Hub 占用（PID ${existing.pid}，端口 ${existing.port || '?'}）。` +
        '请先停止该实例，或换一个 --data-dir / --port。'
    );
    err.code = 'HUB_LOCK_HELD';
    err.lock = existing;
    throw err;
  }
  const lock = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    ...info,
  };
  fs.writeFileSync(lockPath(dataDir), JSON.stringify(lock, null, 2), 'utf8');
  return lock;
}

/** 释放锁（仅当锁当前由本进程持有时删除）。 */
function releaseHubLock(dataDir) {
  try {
    const existing = readLock(dataDir);
    if (existing && existing.pid === process.pid) {
      fs.rmSync(lockPath(dataDir), { force: true });
    }
  } catch {
    /* 忽略清理失败 */
  }
}

module.exports = { LOCK_FILE, lockPath, isPidAlive, readLock, acquireHubLock, releaseHubLock };
