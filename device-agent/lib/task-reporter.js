'use strict';

/**
 * 任务自主报备（self-report，2026-12-13 起）。
 *
 * 背景：任务执行中，Agent 只能通过 progress 告诉 Hub「最近一条步骤」，
 * 一旦执行器静默（长下载、大模型思考、工具卡住），母机侧就只能等超时，
 * 无法判断任务到底是在跑、卡住、还是执行进程已经死了。
 *
 * 本模块由设备代理进程自己维护「每个任务的实时状态」，随心跳一起上报：
 *   - phase：accepted（已接收）/ working（执行中）/ waiting_input（等主人回答）
 *            / completed / failed / cancelled（终态）
 *   - detail：最近一次进度/阶段说明（最长 200 字）
 *   - lastActivityAt：最近一次「真实活动」（静默心跳不算），用于计算停滞秒数
 *   - cliPid / cliAlive：本机 CLI 子进程 pid 与存活状态（进程死了但任务还挂着的场景可被看见）
 *   - stalled：代理侧自己判断的软停滞（超过 stallMs 无活动），与 Hub 的看门狗互相印证
 *
 * 与 progress 的区别：
 *   1) progress 是执行器内部的步骤文案，可能长时间没有；
 *   2) self-report 每个心跳都报（默认 10s），执行器完全静默也照报；
 *   3) 终态后会保留 finalTtlMs，让 Hub 能确认「设备侧已经结束了」，
 *      即使结果上报丢失，也能看到任务已完成（用于排查「结果丢了」类僵尸）。
 */

const PHASES = Object.freeze({
  ACCEPTED: 'accepted',
  WORKING: 'working',
  WAITING_INPUT: 'waiting_input',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

const PHASE_LABELS = Object.freeze({
  accepted: '已接收',
  working: '执行中',
  waiting_input: '等待回答',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
});

const FINAL_PHASES = new Set([PHASES.COMPLETED, PHASES.FAILED, PHASES.CANCELLED]);

const DEFAULTS = Object.freeze({
  stallMs: 300 * 1000,
  finalTtlMs: 10 * 60 * 1000,
  maxTextLength: 200,
  maxTasks: 20,
});

function clampInt(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function shortText(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

/** 判断进程是否还活着：EPERM 说明进程存在但没有权限（Windows 上常见），也算活着。 */
function isProcessAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

class TaskReporter {
  constructor(options = {}) {
    this.stallMs = clampInt(options.stallMs, DEFAULTS.stallMs, 15000, 60 * 60 * 1000);
    this.finalTtlMs = clampInt(options.finalTtlMs, DEFAULTS.finalTtlMs, 60 * 1000, 60 * 60 * 1000);
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.tasks = new Map();
  }

  /** 收到任务、准备执行时登记。 */
  begin(task = {}) {
    const id = shortText(task.id, 80);
    if (!id) return null;
    const now = this.now();
    const record = {
      id,
      attempt: Number.isFinite(task.attempt) ? Math.trunc(task.attempt) : null,
      startedAt: now,
      phase: PHASES.ACCEPTED,
      detail: shortText(task.instruction, 120),
      lastActivityAt: now,
      closedAt: null,
      cliPid: null,
      exitCode: null,
    };
    this.tasks.set(id, record);
    this._trim();
    return record;
  }

  /** 执行器产生真实活动（进度/工具调用/输出）。静默心跳不算活动。 */
  activity(taskId, message, opts = {}) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    if (opts && opts.silent) return;
    record.lastActivityAt = this.now();
    if (record.phase === PHASES.ACCEPTED) record.phase = PHASES.WORKING;
    const detail = shortText(message, DEFAULTS.maxTextLength);
    if (detail) record.detail = detail;
  }

  /** 切换阶段（等待回答、恢复执行等）。 */
  phase(taskId, name, detail) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    if (PHASES[name] || Object.values(PHASES).includes(name) || name === 'working' || name === 'waiting_input') {
      record.phase = String(name);
    }
    record.lastActivityAt = this.now();
    const text = shortText(detail, DEFAULTS.maxTextLength);
    if (text) record.detail = text;
  }

  /** 执行器报告本机 CLI 子进程已启动。 */
  childPid(taskId, pid) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    if (!Number.isFinite(pid) || pid <= 0) return;
    record.cliPid = Math.trunc(pid);
    record.exitCode = null;
    record.lastActivityAt = this.now();
  }

  /** 执行器报告本机 CLI 子进程已退出（即使任务本身还没收尾）。 */
  childExit(taskId, code) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    record.exitCode = Number.isFinite(code) ? Math.trunc(code) : null;
    record.lastActivityAt = this.now();
  }

  /** 任务结束：保留一段时间的终态报备。phase = completed / failed / cancelled。 */
  end(taskId, phase, detail) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    record.phase = String(phase || PHASES.FAILED);
    record.closedAt = this.now();
    record.lastActivityAt = record.closedAt;
    const text = shortText(detail, DEFAULTS.maxTextLength);
    if (text) record.detail = text;
  }

  /** 心跳里取当前要上报的任务列表（只含活动任务与未过期的终态）。 */
  snapshot(now = this.now()) {
    const reports = [];
    for (const [id, record] of this.tasks) {
      const final = FINAL_PHASES.has(record.phase);
      if (final && now - (record.closedAt || now) > this.finalTtlMs) {
        this.tasks.delete(id);
        continue;
      }
      const lastActivity = Math.max(0, Math.trunc(now - record.lastActivityAt));
      reports.push({
        id: record.id,
        attempt: record.attempt,
        phase: record.phase,
        phaseLabel: PHASE_LABELS[record.phase] || record.phase,
        detail: record.detail,
        startedAt: new Date(record.startedAt).toISOString(),
        elapsedSec: Math.max(0, Math.round(((record.closedAt || now) - record.startedAt) / 1000)),
        progressAgeSec: Math.round(lastActivity / 1000),
        stalled: !final && record.phase !== PHASES.WAITING_INPUT && lastActivity >= this.stallMs,
        stallSec: Math.round(this.stallMs / 1000),
        cliPid: record.cliPid,
        cliAlive: record.cliPid ? isProcessAlive(record.cliPid) : null,
        exitCode: record.exitCode,
      });
    }
    reports.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    return reports.slice(-DEFAULTS.maxTasks);
  }

  _trim() {
    if (this.tasks.size <= DEFAULTS.maxTasks) return;
    const ordered = [...this.tasks.values()].sort((a, b) => a.startedAt - b.startedAt);
    const overflow = this.tasks.size - DEFAULTS.maxTasks;
    for (const record of ordered.slice(0, overflow)) this.tasks.delete(record.id);
  }
}

module.exports = {
  PHASES,
  PHASE_LABELS,
  FINAL_PHASES,
  DEFAULTS,
  TaskReporter,
  createTaskReporter: (options) => new TaskReporter(options),
  isProcessAlive,
};
