'use strict';

/**
 * 任务自主报备（self-report，2026-12-13 起）。
 *
 * 背景：任务执行中，Agent 只能通过 progress 告诉 Hub「最近一条步骤」，
 * 一旦执行器静默（长下载、大模型思考、工具卡住），母机侧就只能等超时，
 * 无法判断任务到底是在跑、卡住、还是执行进程已经死了。
 *
 * 本模块由设备代理进程自己维护「每个任务的实时状态」，随心跳一起上报，
 * 同时在 worker 模式（2026-12-16 起）下持久化到 stateDir/task-reports.json，
 * 状态一变化就通过 onChange 回调让代理立刻推送给 Hub：
 *   - phase：accepted（已接收）/ working（执行中）/ waiting_input（等主人回答）
 *            / completed / failed / cancelled（终态）
 *   - detail：最近一次进度/阶段说明（最长 200 字）
 *   - lastActivityAt：最近一次「真实活动」（静默心跳不算），用于计算停滞秒数
 *   - cliPid / cliAlive：本机 CLI 子进程 pid 与存活状态（进程死了但任务还挂着的场景可被看见）
 *   - stalled：代理侧自己判断的软停滞（超过 stallMs 无活动），与 Hub 的看门狗互相印证
 *   - output / error：终态结果，供 Hub 在结果上报丢失时也能收到 worker 的最终结果
 *
 * 与 progress 的区别：
 *   1) progress 是执行器内部的步骤文案，可能长时间没有；
 *   2) self-report 每个心跳都报（默认 10s），执行器完全静默也照报；
 *   3) 终态后会保留 finalTtlMs，让 Hub 能确认「设备侧已经结束了」，
 *      即使结果上报丢失，也能看到任务已完成（用于排查「结果丢了」类僵尸）；
 *   4) worker 模式保存到磁盘，代理重启后会重新上报未过期的任务报备。
 */

const fs = require('node:fs');
const path = require('node:path');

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
const ALL_PHASES = new Set(Object.values(PHASES));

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

/** 压缩终态结果，避免把超大输出写进报备文件/心跳（Hub 侧还会再做 normalizeOutput）。 */
function compactOutput(value) {
  if (value == null) return null;
  if (typeof value === 'string') return { text: value.slice(0, 20000) };
  if (typeof value !== 'object') return null;
  try {
    const text = JSON.stringify(value);
    if (!text) return null;
    if (text.length <= 60000) return value;
    return { text: text.slice(0, 20000) };
  } catch {
    return null;
  }
}

class TaskReporter {
  constructor(options = {}) {
    this.stallMs = clampInt(options.stallMs, DEFAULTS.stallMs, 15000, 60 * 60 * 1000);
    this.finalTtlMs = clampInt(options.finalTtlMs, DEFAULTS.finalTtlMs, 60 * 1000, 60 * 60 * 1000);
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.stateFile = options.stateFile ? String(options.stateFile) : '';
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;
    this.tasks = new Map();
    this._load();
  }

  /** 收到任务、进入本机队列时登记（执行前也持久化，代理重启时才能发现未完成任务）。 */
  accept(task = {}) {
    const id = shortText(task.id, 80);
    if (!id) return null;
    const existing = this.tasks.get(id);
    if (existing) return existing;
    const now = this.now();
    const record = {
      id,
      attempt: Number.isFinite(task.attempt) ? Math.trunc(task.attempt) : null,
      startedAt: now,
      phase: PHASES.ACCEPTED,
      detail: shortText(task.instruction, 120) || '已接收，等待执行',
      lastActivityAt: now,
      closedAt: null,
      cliPid: null,
      exitCode: null,
      output: null,
      error: null,
    };
    this.tasks.set(id, record);
    this._trim();
    this._changed();
    return record;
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
      output: null,
      error: null,
    };
    this.tasks.set(id, record);
    this._trim();
    this._changed();
    return record;
  }

  /** 执行器产生真实活动（进度/工具调用/输出）。静默心跳不算活动。 */
  activity(taskId, message, opts = {}) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    if (opts && opts.silent) return;
    record.lastActivityAt = this.now();
    let phaseChanged = false;
    if (record.phase === PHASES.ACCEPTED) {
      record.phase = PHASES.WORKING;
      phaseChanged = true;
    }
    const detail = shortText(message, DEFAULTS.maxTextLength);
    const detailChanged = Boolean(detail) && detail !== record.detail;
    if (detail) record.detail = detail;
    if (phaseChanged) this._changed();
    else if (detailChanged) this._saveOnly();
  }

  /** 切换阶段（等待回答、恢复执行等）。 */
  phase(taskId, name, detail) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    const next = String(name);
    const phaseChanged = ALL_PHASES.has(next) && record.phase !== next;
    if (ALL_PHASES.has(next)) record.phase = next;
    record.lastActivityAt = this.now();
    const text = shortText(detail, DEFAULTS.maxTextLength);
    if (text) record.detail = text;
    if (phaseChanged) this._changed();
    else this._saveOnly();
  }

  /** 执行器报告本机 CLI 子进程已启动。 */
  childPid(taskId, pid) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    if (!Number.isFinite(pid) || pid <= 0) return;
    record.cliPid = Math.trunc(pid);
    record.exitCode = null;
    record.lastActivityAt = this.now();
    this._saveOnly();
  }

  /** 执行器报告本机 CLI 子进程已退出（即使任务本身还没收尾）。 */
  childExit(taskId, code) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    record.exitCode = Number.isFinite(code) ? Math.trunc(code) : null;
    record.lastActivityAt = this.now();
    this._saveOnly();
  }

  /**
   * 任务结束：保留一段时间的终态报备。phase = completed / failed / cancelled。
   * extra.output / extra.error 会被一起带给 Hub，保证结果上报丢失时仍能收敛任务状态。
   */
  end(taskId, phase, detail, extra = {}) {
    const record = this.tasks.get(String(taskId));
    if (!record) return;
    const next = String(phase || PHASES.FAILED);
    record.phase = ALL_PHASES.has(next) ? next : PHASES.FAILED;
    record.closedAt = this.now();
    record.lastActivityAt = record.closedAt;
    const text = shortText(detail, DEFAULTS.maxTextLength);
    if (text) record.detail = text;
    if (extra && extra.output !== undefined) record.output = compactOutput(extra.output);
    if (extra && extra.error !== undefined) {
      record.error = shortText(extra.error, 2000) || null;
    }
    this._changed();
  }

  /** 心跳里取当前要上报的任务列表（只含活动任务与未过期的终态）。 */
  snapshot(now = this.now()) {
    const reports = [];
    let removed = false;
    for (const [id, record] of this.tasks) {
      const final = FINAL_PHASES.has(record.phase);
      if (final && now - (record.closedAt || now) > this.finalTtlMs) {
        this.tasks.delete(id);
        removed = true;
        continue;
      }
      const lastActivity = Math.max(0, Math.trunc(now - record.lastActivityAt));
      const report = {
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
      };
      if (record.output !== null && record.output !== undefined) report.output = record.output;
      if (record.error) report.error = record.error;
      reports.push(report);
    }
    if (removed) this._saveOnly();
    reports.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    return reports.slice(-DEFAULTS.maxTasks);
  }

  _trim() {
    if (this.tasks.size <= DEFAULTS.maxTasks) return;
    const ordered = [...this.tasks.values()].sort((a, b) => a.startedAt - b.startedAt);
    const overflow = this.tasks.size - DEFAULTS.maxTasks;
    for (const record of ordered.slice(0, overflow)) this.tasks.delete(record.id);
  }

  _load() {
    if (!this.stateFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.tasks) ? raw.tasks : [];
      let interrupted = false;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const id = shortText(item.id, 80);
        if (!id) continue;
        const phase = ALL_PHASES.has(item.phase) ? item.phase : PHASES.ACCEPTED;
        const record = {
          id,
          attempt: Number.isFinite(item.attempt) ? Math.trunc(item.attempt) : null,
          startedAt: Number.isFinite(Number(item.startedAt)) ? Math.trunc(Number(item.startedAt)) : this.now(),
          phase,
          detail: shortText(item.detail, DEFAULTS.maxTextLength),
          lastActivityAt: Number.isFinite(Number(item.lastActivityAt))
            ? Math.trunc(Number(item.lastActivityAt))
            : this.now(),
          closedAt: Number.isFinite(Number(item.closedAt)) ? Math.trunc(Number(item.closedAt)) : null,
          cliPid: Number.isFinite(Number(item.cliPid)) && Number(item.cliPid) > 0 ? Math.trunc(Number(item.cliPid)) : null,
          exitCode: Number.isFinite(Number(item.exitCode)) ? Math.trunc(Number(item.exitCode)) : null,
          output: item.output !== undefined ? compactOutput(item.output) : null,
          error: item.error ? shortText(item.error, 2000) : null,
        };
        // 上次代理进程留下的未终态记录：代理已重启，任务不会继续执行，主动收敛为失败上报。
        if (!FINAL_PHASES.has(record.phase)) {
          const now = this.now();
          record.phase = PHASES.FAILED;
          record.closedAt = now;
          record.lastActivityAt = now;
          record.detail = '设备代理重启，任务已中断';
          record.error = '设备代理重启，任务已中断，请重新发送';
          interrupted = true;
        }
        this.tasks.set(id, record);
      }
      if (this.tasks.size) this._trim();
      if (interrupted) this._saveOnly();
    } catch {
      /* 持久化文件缺失/损坏时从空开始 */
    }
  }

  _saveOnly() {
    if (!this.stateFile) return;
    try {
      const dir = path.dirname(this.stateFile);
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({ version: 1, savedAt: this.now(), tasks: [...this.tasks.values()] });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch {
      /* 磁盘错误不能影响任务执行 */
    }
  }

  _changed() {
    this._saveOnly();
    if (this.onChange) {
      try {
        this.onChange(this);
      } catch {
        /* 推送回调失败不影响报备 */
      }
    }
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
