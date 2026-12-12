'use strict';

/**
 * 执行器自检：在设备代理启动时验证「外部可执行文件能不能真的被拉起来」。
 *
 * 背景：设备代理被启动在受限沙箱（如 DSH workspace-write）里时，spawn 出的 adb 会被
 * 拒绝（EPERM/EACCES），代理看起来在线、心跳正常，但手机任务 100% 失败。这里把探测
 * 结果固定成一条可查询的记录，交给看门狗（worker-workspace/watch-workers.ps1）处理。
 */

const { spawnSync } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 8000;

/**
 * 运行 `<adb> version` 判断 adb 是否可用。
 * @param {string} file adb 可执行文件路径
 * @param {{ timeoutMs?: number, spawn?: Function }} [options] 便于测试注入
 * @returns {{ ok: boolean, skipped?: boolean, error?: string, code?: string, output?: string }}
 */
function probeAdb(file, options = {}) {
  const target = String(file || '').trim();
  if (!target) return { ok: false, skipped: true, error: '未配置 adb' };
  const spawn = typeof options.spawn === 'function' ? options.spawn : spawnSync;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  try {
    const result = spawn(target, ['version'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    });
    if (!result) return { ok: false, error: 'spawn 返回空结果', code: 'spawn_null' };
    if (result.error) {
      const code = result.error.code || '';
      return { ok: false, error: result.error.message || String(result.error), code };
    }
    if (result.status !== 0) {
      const stderr = String(result.stderr || '').trim().slice(0, 300);
      return { ok: false, error: `adb 退出码 ${result.status}${stderr ? `：${stderr}` : ''}`, code: 'exit' };
    }
    return { ok: true, output: String(result.stdout || '').trim().slice(0, 200) };
  } catch (err) {
    const code = err && err.code ? err.code : '';
    return { ok: false, error: (err && err.message) || String(err), code };
  }
}

/** 沙箱/权限类失败（不是 adb 不存在、也不是手机没连）。 */
function isPermissionFailure(code) {
  return code === 'EPERM' || code === 'EACCES' || code === 'EINVAL';
}

module.exports = { probeAdb, isPermissionFailure, DEFAULT_TIMEOUT_MS };
