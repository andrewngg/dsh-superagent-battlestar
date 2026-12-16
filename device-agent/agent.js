#!/usr/bin/env node
'use strict';

/**
 * BattleStar 设备代理。
 *
 * 流程（docs/PROTOCOL.md §8）：
 *   探测能力 → 注册（首次用加入码；之后用本地 deviceId+deviceToken 更新 manifest）
 *   → 心跳循环（默认 10s，携带 status/load/metrics，顺带领取命令）
 *   → 空闲时 GET /commands?waitMs=25000 长轮询
 *   → 收到 run_task 先 ack，再按 limits.maxConcurrentTasks 并发执行
 *   → 周期 progress（>=800ms 节流）→ result
 *   断线指数退避（1s→30s）；SIGINT 优雅注销退出。
 *
 * CLI：
 *   node device-agent/agent.js --hub http://127.0.0.1:7317 --join-code ABCD \
 *     --name 书房工作站 --config device-agent/config.example.json --state-dir ~/.super-butler --once
 */

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { discover, loadConfig, AGENT_VERSION } = require('./lib/discovery');
const { createExecutor, makeProgressThrottle } = require('./lib/executors');
const { probeAdb } = require('./lib/capability');
const { createLogger } = require('./lib/logger');
const { HubClient, ApiError } = require('./lib/hub-client');
const { normalizeBaseUrl } = require('./lib/http');
const { discoverHub, hubPortFromUrl } = require('./lib/hub-discovery');
const { resolveStateDir, resolveStateFile, loadState, saveState } = require('./lib/state');
const { createMetricsSampler } = require('./lib/metrics');
const { createTaskReporter, PHASES } = require('./lib/task-reporter');
const { discoverWebServices } = require('./lib/web-services');
const { normalizeManifest } = require('../shared/protocol.js');
const { computeAgentFingerprint } = require('../shared/agent-fingerprint.js');

const DEFAULTS = Object.freeze({
  hub: 'http://127.0.0.1:7317',
  // 心跳默认 30s：设备多、任务重时降低轮询压力；Hub 设置页可调（5–300s），随心跳响应下发。
  intervalMs: 30000,
  pollWaitMs: 25000,
  minHeartbeatMs: 5000,
  maxHeartbeatMs: 300000,
  stopTimeoutMs: 6000,
  idleBackoffMs: 200,
  maxSeenCommandIds: 500,
  backoffBaseMs: 1000,
  backoffMaxMs: 30000,
  // 排队命令上限：防止 Hub 重派件无限堆积；满时丢弃新 run_task 并等待 Hub 稍后重投。
  maxQueueSize: 8,
});

function isNetworkError(err) {
  if (!err) return false;
  if (err.isNetworkError) return true;
  if (err.name === 'AbortError') return false;
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|socket hang up/i.test(
    `${err.code || ''} ${err.message || ''}`,
  );
}

/** 配置/参数错误：不可重试，CLI 以退出码 2 结束。 */
class FatalSetupError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FatalSetupError';
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function clampInt(value, min, max, fallback) {
  const n = Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * `open_url` 命令的目标网址：只接受 http/https，最长 2000 字符；非法返回空字符串。
 * 用于「在设备可见浏览器里打开网页」的扫码/登录授权（Hub POST /api/devices/:id/open-url）。
 * @param {{payload?: object, url?: string}} command
 * @returns {string}
 */
function openUrlTarget(command) {
  const payload = isPlainObject(command) && isPlainObject(command.payload) ? command.payload : {};
  const raw = isPlainObject(command) && typeof command.url === 'string' ? command.url : payload.url;
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!url || url.length > 2000) return '';
  return /^https?:\/\//i.test(url) ? url : '';
}

function shorten(text, maxLength) {
  const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

function pickCapabilities(manifest) {
  return {
    tags: asArray(manifest && manifest.tags),
    models: asArray(manifest && manifest.models),
    profiles: asArray(manifest && manifest.profiles),
    gateways: asArray(manifest && manifest.gateways),
    skills: asArray(manifest && manifest.skills),
    resources: (manifest && manifest.resources) || {},
    limits: (manifest && manifest.limits) || { maxConcurrentTasks: 1 },
  };
}

class Agent {
  /**
   * @param {object} [options]
   * @param {string} [options.hub] Hub 地址
   * @param {string} [options.joinCode] 首次注册加入码
   * @param {string} [options.name] 设备名
   * @param {object} [options.config] 配置文件内容（能力/执行器/发现开关）
   * @param {string} [options.stateDir] 状态目录
   * @param {string} [options.stateFile] 状态文件（优先于 stateDir）
   * @param {number} [options.intervalMs] 心跳间隔
   * @param {number} [options.pollWaitMs] 空闲长轮询等待
   * @param {string} [options.executorType] 强制执行器类型
   * @param {object} [options.manifest] 跳过能力探测，直接使用给定 manifest（测试用）
   * @param {object} [options.logger] 自定义 logger
   * @param {object} [options.env] 环境变量
   */
  constructor(options = {}) {
    this.options = options;
    this.env = options.env || process.env;
    this.config = isPlainObject(options.config) ? { ...options.config } : {};
    this.log = options.logger || createLogger({ level: 'info', prefix: options.name || 'agent' });

    this.hubUrl = normalizeBaseUrl(options.hub || this.config.hub || DEFAULTS.hub);
    this.joinCode = options.joinCode || this.config.joinCode || this.env.BUTLER_JOIN_CODE || null;
    // 显式传入的加入码（CLI/config/env）优先于本地保存的码，用于人工救援；
    // 未显式指定时启动会采用状态文件里由 Hub 同步下来的最新码。
    this._joinCodeExplicit = Boolean(options.joinCode || this.config.joinCode || this.env.BUTLER_JOIN_CODE);
    this.autoDiscover = options.discoverHub !== undefined
      ? options.discoverHub !== false
      : this.config.discoverHub !== false;
    if (this.env.BUTLER_DISCOVER_HUB === '0') this.autoDiscover = false;
    this.needsDiscovery = false;
    this.lastDiscoveryAt = 0;
    // 心跳间隔：显式 options（测试/嵌入调用）允许低于下限；配置文件/CLI 与 Hub 下发值统一夹在 5–300 秒。
    this.intervalMs = options.intervalMs !== undefined
      ? clampInt(options.intervalMs, 50, DEFAULTS.maxHeartbeatMs, DEFAULTS.intervalMs)
      : clampInt(this.config.intervalMs, DEFAULTS.minHeartbeatMs, DEFAULTS.maxHeartbeatMs, DEFAULTS.intervalMs);
    this.pollWaitMs = clampInt(
      options.pollWaitMs !== undefined ? options.pollWaitMs : this.config.pollWaitMs,
      0,
      30000,
      DEFAULTS.pollWaitMs,
    );
    // 代理源码指纹：随 manifest/心跳上报，Hub 据此判断这台工作机的代理代码是否最新。
    this.agentFingerprint = (() => {
      try {
        return computeAgentFingerprint(path.resolve(__dirname, '..'));
      } catch {
        return '';
      }
    })();
    this.stopTimeoutMs = clampInt(options.stopTimeoutMs, 0, 60000, DEFAULTS.stopTimeoutMs);
    // 执行期间向 Hub 发送 keepalive 的间隔：让 Hub 按“最后一次设备活动”而不是固定墙钟算超时，
    // 网页检索这类耗时可能超过 timeoutSec 的任务，只要设备还在跑就不会被误判超时。
    this.taskKeepaliveMs = clampInt(
      options.taskKeepaliveMs !== undefined ? options.taskKeepaliveMs : this.config.taskKeepaliveMs,
      50,
      60000,
      15000,
    );
    // GitHub 推送凭据：连上主电脑（Hub/Mainframe）后自动领取，只注入本进程派生的 git 子进程环境。
    // 拿到一次就不再重复请求；主电脑没配置时记一次提示，不阻塞任务执行。
    this.githubCredentialApplied = false;
    this.githubCredentialMissingLogged = false;
    this.maxQueueSize = clampInt(
      options.maxQueueSize !== undefined ? options.maxQueueSize : this.config.maxQueueSize,
      1,
      100,
      DEFAULTS.maxQueueSize,
    );
    const explicitName = options.name || this.config.name;
    this.stateName = explicitName || os.hostname();
    this.stateDir = resolveStateDir({ stateDir: options.stateDir || this.config.stateDir, env: this.env });
    this.stateFile = resolveStateFile({
      stateFile: options.stateFile,
      stateDir: this.stateDir,
      name: this.stateName,
      hubUrl: this.hubUrl,
    });
    // 任务自主报备：每个任务随心跳上报阶段/最近活动/CLI 存活/停滞秒数，
    // 让母机在「没有进度文案」时也能看到任务还在不在跑。可用 BUTLER_TASK_REPORT_STALL_MS 调整软停滞阈值。
    // worker 模式（2026-12-16 起）下还会持久化到 stateDir/task-reports.json 并即时推送状态变化，
    // 代理重启后未过期的报备会被重新上报，由 Hub 据此更新任务状态。
    this.taskReportPushTimer = null;
    this.taskReporter = createTaskReporter({
      stallMs: clampInt(
        this.env.BUTLER_TASK_REPORT_STALL_MS,
        300000,
        30000,
        1800000,
      ),
      stateFile: path.join(this.stateDir, 'task-reports.json'),
      onChange: () => this._scheduleTaskReportPush(),
    });

    this.state = null;
    this.manifest = null;
    this.device = null;
    this.client = null;
    this.executor = null;
    this.maxConcurrent = 1;
    this.deviceCapabilities = null;

    this.queue = [];
    this.running = new Map();
    this.executions = new Set();
    this.seenCommandIds = new Set();
    this.seenCommandOrder = [];
    // 同一 taskId 只允许在队列/执行中存在一份；ackedTasks 记录“入队即 ack”过的任务，
    // 用于排队期间的 keepalive（Hub 不再把忙碌设备误判为 ack timeout）。
    this.taskIdIndex = new Set();
    this.ackedTasks = new Set();
    this.queueKeepaliveTimer = null;

    this.stopped = false;
    this.connecting = null;
    this._restartRequested = false;
    this.failures = 0;
    this.heartbeatLoopPromise = null;
    this.pollLoopPromise = null;
    // 母机网页服务自动发现：后台循环更新，随心跳上报给 Hub。
    this.webServiceLoopPromise = null;
    this.webServices = null;
    this._webServicesSig = '';
    this.sleepers = new Set();
    this.pollAbort = new AbortController();

    this.metrics = createMetricsSampler();
    this.startedAt = Date.now();
    this.stats = {
      registeredAt: null,
      heartbeats: 0,
      polls: 0,
      commands: 0,
      tasksCompleted: 0,
      tasksFailed: 0,
      tasksCancelled: 0,
      duplicateCommands: 0,
      queueDropped: 0,
      resultsIgnored: 0,
    };

    this._stopPromise = new Promise((resolve) => {
      this._resolveStop = resolve;
    });
  }

  // -------------------------------------------------------------------------
  // 初始化
  // -------------------------------------------------------------------------

  async init() {
    // 1. 本地状态
    const loaded = await loadState(this.stateFile);
    if (loaded.error) this.log.warn(loaded.error);
    this.state = loaded.state;
    if (this.state && this.state.hub && !this.options.hub && !this.config.hub) {
      if (normalizeBaseUrl(this.state.hub) !== this.hubUrl) {
        this.log.warn(
          `状态文件所属 Hub（${this.state.hub}）与当前 Hub（${this.hubUrl}）不一致，将按当前 Hub 重新注册`,
        );
        this.state = null;
      }
    }
    // Hub 轮换加入码后会在心跳里同步，代理把新码存进状态文件；
    // 未显式传 --join-code 时优先用这份最新码，重启或令牌失效后直接就能重注册。
    if (!this._joinCodeExplicit && this.state && nonEmptyString(this.state.joinCode)) {
      if (this.joinCode !== this.state.joinCode) {
        this.log.info('使用状态文件里同步保存的设备加入码');
      }
      this.joinCode = this.state.joinCode;
    }

    // 2. 能力探测 + config 合并
    const effectiveConfig = { ...this.config };
    if (this.options.name) effectiveConfig.name = this.options.name;
    if (this.options.kind) effectiveConfig.kind = this.options.kind;
    if (this.options.platform) effectiveConfig.platform = this.options.platform;
    if (this.options.endpoint) effectiveConfig.endpoint = this.options.endpoint;
    if (asArray(this.options.tags).length) {
      effectiveConfig.tags = [...asArray(this.options.tags), ...asArray(effectiveConfig.tags)];
    }
    effectiveConfig.discovery = {
      ...(isPlainObject(this.config.discovery) ? this.config.discovery : {}),
      ...(this.options.noDsh ? { dsh: false } : {}),
      ...(this.options.noOllama ? { ollama: false } : {}),
    };
    this.config = effectiveConfig;

    let manifest;
    if (this.options.manifest) {
      const normalized = normalizeManifest(this.options.manifest);
      if (normalized.errors.length) throw new FatalSetupError(`manifest 校验失败：${normalized.errors.join('；')}`);
      manifest = normalized.manifest;
    } else {
      const discovered = await discover({
        config: effectiveConfig,
        env: this.env,
        homeDir: this.options.homeDir,
        dshHome: this.options.dshHome,
        ollamaHost: this.options.ollamaHost,
      });
      manifest = discovered.manifest;
      for (const warning of discovered.warnings) this.log.warn(`能力探测：${warning}`);
      this.log.debug(`探测结果：${JSON.stringify(discovered.probing)}`);
    }

    // 第一次运行用主机名占位时，沿用状态文件里保存的设备名，避免设备“换名”
    if (!this.options.name && !this.config.name && this.state && nonEmptyString(this.state.name)) {
      manifest.name = this.state.name.slice(0, 64);
    }
    // 指纹始终由本机源码重新计算（--manifest/options.manifest 也不受外部字段影响）。
    if (this.agentFingerprint) manifest.agentFingerprint = this.agentFingerprint;
    this.manifest = manifest;
    this.maxConcurrent = clampInt(manifest.limits && manifest.limits.maxConcurrentTasks, 1, 8, 1);
    this.deviceCapabilities = pickCapabilities(manifest);
    this.executor = createExecutor({
      config: effectiveConfig,
      type: this.options.executorType,
      hubUrl: this.hubUrl,
      env: this.env,
      cwd: this.options.cwd,
      stateDir: this.stateDir,
      deviceName: manifest.name,
      log: this.log,
    });
    this._checkExecutorEnvironment();

    this.log.info(
      `能力清单：${manifest.name}（${manifest.kind}/${manifest.platform}）｜` +
        `模型 ${manifest.models.length}｜技能 ${manifest.skills.length}｜` +
        `profile ${manifest.profiles.length}｜gateway ${manifest.gateways.length}｜` +
        `并发 ${this.maxConcurrent}｜执行器 ${this.executor.type}`,
    );
    return this.manifest;
  }

  /**
   * 启动时检查执行器所需环境，把“沙箱/权限导致 CLI 立刻退出”的问题提前暴露到日志里，
   * 避免任务只留下一条难以排查的「Hermes CLI 退出码 1」。
   */
  _checkExecutorEnvironment() {
    const executorCfg = this.config && this.config.executor;
    if (!executorCfg) return;
    if (executorCfg.type === 'mika') {
      this._checkMikaExecutor(executorCfg.mika);
      return;
    }
    if (executorCfg.type !== 'cli') return;
    const cli = isPlainObject(executorCfg.cli) ? executorCfg.cli : {};
    const hermes = isPlainObject(cli.hermes) ? cli.hermes : {};
    const home =
      nonEmptyString(hermes.home) ? hermes.home : nonEmptyString(this.env.HERMES_HOME) ? this.env.HERMES_HOME : '';
    if (!home) return;
    try {
      fs.accessSync(home, fs.constants.W_OK);
    } catch (err) {
      const code = err && err.code ? err.code : String(err && err.message);
      if (code === 'ENOENT') return;
      this.log.warn(
        `执行器环境异常：Hermes home 不可写（${home}，${code}）。` +
          'CLI 任务会立刻失败（日志里表现为「Hermes CLI 退出码 1」且无输出）；' +
          '设备代理可能运行在受限沙箱中，请在普通用户会话重新启动设备代理。',
      );
    }
  }

  /**
   * Mika 代理启动自检：代理看起来在线、心跳正常，不代表它拉得起 adb。
   * 沙箱里启动的代理 spawn adb 会 EPERM，手机任务必然失败。这里把探测结果写到
   * <stateDir>/capability.json，看门狗（worker-workspace/watch-workers.ps1）
   * 会据此杀死这类代理并在普通会话里重拉。
   */
  _checkMikaExecutor(mikaCfg) {
    const mika = isPlainObject(mikaCfg) ? mikaCfg : {};
    const adb = nonEmptyString(mika.adb) ? mika.adb : '';
    if (!adb) return; // Wi-Fi 模式 / 没有 adb：无从探测
    let result;
    try {
      result = probeAdb(adb);
    } catch (err) {
      result = { ok: false, error: (err && err.message) || String(err), code: 'probe_error' };
    }
    const record = {
      at: new Date().toISOString(),
      pid: process.pid,
      adb,
      ok: result.ok === true,
      code: result.code || '',
      error: result.error || '',
    };
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(path.join(this.stateDir, 'capability.json'), JSON.stringify(record, null, 2), 'utf8');
    } catch (err) {
      this.log.warn(`无法写入执行器自检结果（${path.join(this.stateDir, 'capability.json')}）：${err && err.message}`);
    }
    if (record.ok) {
      this.log.info(`执行器自检通过：adb 可用（${adb}）`);
      return;
    }
    this.log.warn(
      `执行器自检失败：无法启动 adb（${record.code || record.error}，${adb}）。` +
        '手机任务会立刻失败；设备代理很可能运行在受限沙箱中，' +
        '看门狗会自动杀死并重拉，或在普通用户会话重新启动设备代理。',
    );
  }

  // -------------------------------------------------------------------------
  // 注册 / 重连
  // -------------------------------------------------------------------------

  async connect() {
    if (this.stopped) throw new FatalSetupError('设备代理已停止');
    if (this.device && this.client) return this.device;
    if (this.connecting) return this.connecting;
    this.connecting = this._establish()
      .catch((err) => {
        this.connecting = null;
        throw err;
      })
      .then((device) => {
        this.connecting = null;
        return device;
      });
    return this.connecting;
  }

  async _discoverHub() {
    if (!this.autoDiscover) return false;
    const now = Date.now();
    if (now - this.lastDiscoveryAt < 15000) return false;
    this.lastDiscoveryAt = now;
    const port = hubPortFromUrl(this.hubUrl, 7317);
    this.log.info(`Hub 不可达，正在局域网自动发现 :${port} …`);
    try {
      const found = await discoverHub({ port, timeoutMs: 700, concurrency: 48 });
      if (!found) {
        this.log.warn(`局域网未发现 Hub（端口 ${port}），继续使用 ${this.hubUrl}`);
        return false;
      }
      if (found.baseUrl !== this.hubUrl) {
        this.log.info(`自动发现 Hub：${found.baseUrl}（${found.name}）`);
        this.hubUrl = found.baseUrl;
      }
      this.needsDiscovery = false;
      return true;
    } catch (err) {
      this.log.warn(`局域网发现 Hub 失败：${err && err.message ? err.message : err}`);
      return false;
    }
  }

  async _establish() {
    if (this.needsDiscovery) {
      await this._discoverHub();
      this.needsDiscovery = false;
    }
    // 2.1 有本地令牌：先用 POST /:id/manifest 更新并恢复
    if (this.state && this.state.deviceId && this.state.deviceToken) {
      const resumeClient = new HubClient({
        baseUrl: this.hubUrl,
        deviceId: this.state.deviceId,
        deviceToken: this.state.deviceToken,
        joinCode: this.joinCode,
      });
      try {
        const res = await resumeClient.updateManifest(this.manifest);
        this.client = resumeClient;
        // manifest 响应也带当前加入码：母机轮换过也能顺手同步，不必等心跳。
        await this._syncJoinCode(res.json && res.json.joinCode);
        this.device = this._deviceFromManifest(res.json && res.json.device);
        this.stats.registeredAt = this.stats.registeredAt || this.state.registeredAt || new Date().toISOString();
        if (this.state.hub !== this.hubUrl) {
          this.state.hub = this.hubUrl;
          try {
            await saveState(this.stateFile, this.state);
          } catch (err) {
            this.log.warn(`保存自动发现的新 Hub 地址失败：${err.message}`);
          }
        }
        this.log.info(`已用本地令牌恢复设备 ${this.state.deviceId}，manifest 已更新`);
        this._onConnected();
        return this.device;
      } catch (err) {
        if (err instanceof ApiError && err.isAuthError) {
          this.log.warn(`本地设备令牌已失效（HTTP ${err.status} ${err.code}），改用加入码重新注册`);
          this.state = { ...this.state, deviceId: null, deviceToken: null };
        } else if (err instanceof ApiError && !err.isNetworkError) {
          throw new FatalSetupError(`更新设备 manifest 失败：${err.message}`);
        } else {
          throw err; // 网络问题：交给外层退避重试
        }
      }
    }

    // 2.2 首次注册（需要加入码）
    if (!this.joinCode) {
      throw new FatalSetupError(
        '设备尚未注册，且未提供加入码：请用 --join-code <code> 或设置环境变量 BUTLER_JOIN_CODE',
      );
    }
    const regClient = new HubClient({ baseUrl: this.hubUrl, joinCode: this.joinCode });
    let res;
    try {
      res = await regClient.register(this.manifest, {
        joinCode: this.joinCode,
        deviceId: this.state && this.state.deviceId,
        deviceToken: this.state && this.state.deviceToken,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        throw new FatalSetupError(`注册被拒绝（${err.code}）：加入码无效或已过期，请检查 --join-code`);
      }
      if (err instanceof ApiError && err.status === 403) {
        throw new FatalSetupError(`注册被拒绝（${err.code}）：Hub 不允许该设备注册`);
      }
      if (err instanceof ApiError && err.status === 409) {
        throw new FatalSetupError(`注册冲突（${err.code}）：${err.message}`);
      }
      throw err;
    }

    const body = (res.json && typeof res.json === 'object' && res.json) || {};
    if (!nonEmptyString(body.deviceId) || !nonEmptyString(body.deviceToken)) {
      throw new FatalSetupError('注册响应缺少 deviceId/deviceToken，请确认 Hub 实现符合协议 §5.2');
    }
    regClient.setDevice(body.deviceId, body.deviceToken);
    this.client = regClient;
    this.device = this._deviceFromManifest(null, body.deviceId);
    if (Number.isFinite(body.heartbeatIntervalMs)) {
      const next = clampInt(body.heartbeatIntervalMs, 100, DEFAULTS.maxHeartbeatMs, this.intervalMs);
      if (next !== this.intervalMs) {
        this.log.info(`心跳间隔按 Hub 设置调整为 ${next}ms（原 ${this.intervalMs}ms）`);
        this.intervalMs = next;
      }
    }
    this.state = {
      version: 1,
      hub: this.hubUrl,
      deviceId: body.deviceId,
      deviceToken: body.deviceToken,
      // 保存当前加入码：令牌失效后可无人工介入重注册；母机轮换后心跳会刷新此值。
      joinCode: nonEmptyString(body.joinCode) ? body.joinCode : this.joinCode,
      name: this.manifest.name,
      platform: this.manifest.platform,
      kind: this.manifest.kind,
      agentVersion: AGENT_VERSION,
      agentFingerprint: this.agentFingerprint || '',
      registeredAt: new Date().toISOString(),
    };
    this.stats.registeredAt = this.state.registeredAt;
    try {
      await saveState(this.stateFile, this.state);
      this.log.info(`设备已注册：${this.manifest.name}（deviceId=${body.deviceId}，令牌保存至 ${this.stateFile}）`);
    } catch (err) {
      this.log.warn(`注册成功但保存状态文件失败（重启后需加入码）：${err.message}`);
    }
    this._onConnected();
    return this.device;
  }

  /**
   * 同步 Hub 下发的加入码（注册 / manifest / 心跳响应）。
   *
   * 母机轮换加入码后，在线设备靠这里自动更新并写回状态文件；
   * 之后设备令牌失效需要重新注册时，直接用最新码，无需人工改各工作机启动参数。
   * @param {unknown} code
   * @returns {Promise<boolean>} 是否发生了更新
   */
  async _syncJoinCode(code) {
    if (!nonEmptyString(code)) return false;
    const next = code.trim().slice(0, 100);
    if (!next || next === this.joinCode) return false;
    this.joinCode = next;
    if (this.state) {
      this.state = { ...this.state, joinCode: next };
      try {
        await saveState(this.stateFile, this.state);
        this.log.info('已同步 Hub 最新设备加入码（用于令牌失效后重新注册）');
      } catch (err) {
        this.log.warn(`保存同步的加入码失败：${err.message}`);
      }
    } else {
      this.log.info('已同步 Hub 最新设备加入码（尚未注册，仅保存在内存）');
    }
    return true;
  }

  _deviceFromManifest(device, fallbackId) {
    return {
      id: (device && device.id) || fallbackId || (this.state && this.state.deviceId) || null,
      name: (device && device.name) || this.manifest.name,
      platform: (device && device.platform) || this.manifest.platform,
      kind: (device && device.kind) || this.manifest.kind,
      capabilities: pickCapabilities(this.manifest),
      limits: this.manifest.limits,
    };
  }

  _onConnected() {
    if (this.failures > 0) this.log.info('与 Hub 的连接已恢复');
    this.failures = 0;
    // 连上后异步领取 GitHub 推送凭据（失败不影响心跳/任务）。
    this._syncGithubCredential().catch(() => {});
    // 代理重启后，磁盘里未过期的任务报备（含终态结果）需要立刻补给 Hub，
    // 否则 Hub 那边的任务会一直停在旧状态等超时。
    if (this.taskReporter) {
      const reports = this.taskReporter.snapshot();
      if (reports.length) this._scheduleTaskReportPush();
    }
  }

  /**
   * 向主电脑领取 GitHub 推送凭据并注入进程环境。
   * 凭据以 git 的 GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n 机制写入，
   * 这样该进程派生的所有 git 子进程（含 CLI 执行器里的 git push）都能直接认证；
   * 凭据只存在于内存环境变量，不落盘、不写日志。
   */
  async _syncGithubCredential() {
    if (this.githubCredentialApplied || !this.device || !this.client) return;
    let res;
    try {
      res = await this.client.request(`/api/devices/${this.device.id}/github-credential`, {
        method: 'GET',
        auth: 'device',
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        if (!this.githubCredentialMissingLogged) {
          this.githubCredentialMissingLogged = true;
          this.log.info('主电脑未配置 GitHub token（.env 的 BUTLER_GITHUB_TOKEN），本机暂不能直推仓库');
        }
        return;
      }
      // 网络/临时错误：忽略，下次连接成功后再试。
      return;
    }
    const body = (res.json && typeof res.json === 'object' && res.json) || {};
    if (!nonEmptyString(body.token)) return;
    const header = `AUTHORIZATION: basic ${Buffer.from(
      `${nonEmptyString(body.login) ? body.login : 'x-access-token'}:${body.token}`,
    ).toString('base64')}`;
    const count = Number.parseInt(process.env.GIT_CONFIG_COUNT || '0', 10) || 0;
    process.env[`GIT_CONFIG_KEY_${count}`] = 'http.extraheader';
    process.env[`GIT_CONFIG_VALUE_${count}`] = header;
    process.env.GIT_CONFIG_COUNT = String(count + 1);
    process.env.GIT_TERMINAL_PROMPT = '0';
    this.githubCredentialApplied = true;
    this.log.info('已从主电脑领取 GitHub 推送凭据（仅注入本机 git 子进程，可直推仓库）');
  }

  _onLoopSuccess() {
    if (this.failures > 0) this.log.info('与 Hub 的连接已恢复');
    this.failures = 0;
  }

  _backoffDelay() {
    const exponent = Math.max(0, this.failures - 1);
    return Math.min(DEFAULTS.backoffMaxMs, DEFAULTS.backoffBaseMs * 2 ** exponent);
  }

  _handleLoopError(label, err) {
    if (this.stopped) return;
    if (err && err.name === 'AbortError') return;

    if (err instanceof ApiError && err.isAuthError) {
      this.log.warn(`${label}鉴权失败（HTTP ${err.status} ${err.code}），清除本地令牌并尝试重新注册`);
      this.device = null;
      if (this.state) this.state = { ...this.state, deviceId: null, deviceToken: null };
    } else {
      if (isNetworkError(err)) {
        this.device = null;
        this.client = null;
        this.needsDiscovery = true;
      }
      this.log.warn(`${label}失败：${err && err.message ? err.message : err}`);
    }
    this.failures += 1;
    if (this.failures === 1 || this.failures % 5 === 0) {
      this.log.warn(`连接异常：指数退避重连（第 ${this.failures} 次，下次等待 ${this._backoffDelay()}ms，上限 ${DEFAULTS.backoffMaxMs}ms）`);
    }
  }

  async _ensureConnected() {
    if (this.device && this.client) return this.device;
    return this.connect();
  }

  // -------------------------------------------------------------------------
  // 心跳 / 长轮询
  // -------------------------------------------------------------------------

  _sampleMetrics() {
    try {
      return this.metrics();
    } catch {
      return { cpuPct: null, memPct: null, uptimeSec: Math.round((Date.now() - this.startedAt) / 1000) };
    }
  }

  async _heartbeatOnce() {
    const payload = {
      status: this.running.size > 0 ? 'busy' : 'idle',
      load: { running: this.running.size, max: this.maxConcurrent },
      metrics: this._sampleMetrics(),
      taskIds: [...this.running.keys()],
      agentVersion: AGENT_VERSION,
      agentFingerprint: this.agentFingerprint || '',
      reportingMode: 'worker',
    };
    // 任务自主报备：即使执行器完全静默，也每个心跳把任务阶段/活动/CLI 存活报给 Hub。
    const reports = this.taskReporter ? this.taskReporter.snapshot() : [];
    if (reports.length) payload.taskReports = reports;
    // 只在至少完成过一次发现后上报，避免刚启动时用空清单把 Hub 已有的自动项清掉。
    if (Array.isArray(this.webServices)) payload.webServices = this.webServices;
    const res = await this.client.heartbeat(payload);
    const body = (res.json && typeof res.json === 'object' && res.json) || {};
    this.stats.heartbeats += 1;
    // 加入码下发通道：母机轮换后这里自动同步，令牌失效时用新码重注册。
    await this._syncJoinCode(body.joinCode);
    if (Number.isFinite(body.heartbeatIntervalMs)) {
      const next = clampInt(body.heartbeatIntervalMs, 100, DEFAULTS.maxHeartbeatMs, this.intervalMs);
      if (next !== this.intervalMs) {
        this.log.info(`心跳间隔按 Hub 设置调整为 ${next}ms（原 ${this.intervalMs}ms）`);
        this.intervalMs = next;
      }
    }
    return body;
  }

  /** 任务状态变化后防抖推送报备（250ms 内多次变化合并成一次）。 */
  _scheduleTaskReportPush() {
    if (this.taskReportPushTimer) return;
    this.taskReportPushTimer = setTimeout(() => {
      this.taskReportPushTimer = null;
      this._pushTaskReportsNow().catch(() => {});
    }, 250);
    if (typeof this.taskReportPushTimer.unref === 'function') this.taskReportPushTimer.unref();
  }

  /** 立即把当前任务报备推给 Hub（worker 模式主动上报，不等下一次心跳）。 */
  async _pushTaskReportsNow() {
    if (!this.client || !this.device || typeof this.client.taskReports !== 'function') return;
    const reports = this.taskReporter ? this.taskReporter.snapshot() : [];
    if (!reports.length) return;
    try {
      await this.client.taskReports(reports);
    } catch (err) {
      // 推送失败不致命：心跳里还会带上快照，网络恢复后自然补上。
      if (err instanceof ApiError && err.isAuthError) this._handleLoopError('task-reports', err);
    }
  }

  _startHeartbeatLoop() {
    this.heartbeatLoopPromise = (async () => {
      while (!this.stopped) {
        const tickStart = Date.now();
        let failed = false;
        try {
          await this._ensureConnected();
          const body = await this._heartbeatOnce();
          this._onLoopSuccess();
          this.enqueueCommands(body.commands);
        } catch (err) {
          failed = true;
          this._handleLoopError('心跳', err);
        }
        const wait = failed ? this._backoffDelay() : Math.max(200, this.intervalMs - (Date.now() - tickStart));
        await this._sleep(wait);
      }
    })().catch((err) => {
      if (!this.stopped) this.log.error(`心跳循环异常退出：${err && err.message}`);
    });
  }

  /**
   * 网页服务自动发现循环：扫描本机监听的 HTTP 端口，把结果交给心跳上报。
   * 仅 Windows 母机启用；SUPER_BUTLER_WEB_SERVICES=0 可关闭，
   * SUPER_BUTLER_WEB_SERVICES_MS 调整间隔（默认 60s，最小 15s）。
   */
  _startWebServiceLoop() {
    if (process.platform !== 'win32') return;
    // 只有本机就是 Windows 工作机时才扫描：phone-mika 桥接代理虽然跑在 Windows 上，
    // 但它代表的是手机设备，不能把电脑上的网页服务申报成手机的。
    const devicePlatform = this.manifest && this.manifest.platform;
    if (devicePlatform && devicePlatform !== 'windows') return;
    if (String(process.env.SUPER_BUTLER_WEB_SERVICES || '').trim() === '0') return;
    const intervalMs = clampInt(
      Number(process.env.SUPER_BUTLER_WEB_SERVICES_MS),
      60000,
      15000,
      600000,
    );
    this.webServiceLoopPromise = (async () => {
      while (!this.stopped) {
        try {
          const services = await discoverWebServices();
          if (!this.stopped) {
            this.webServices = services;
            const sig = services.map((service) => `${service.port}:${service.name}`).join('|');
            if (sig !== this._webServicesSig) {
              this._webServicesSig = sig;
              if (services.length) {
                this.log.info(`本机网页服务 ${services.length} 个：${services.map((s) => `${s.name}(:${s.port})`).join('、')}`);
              }
            }
          }
        } catch (err) {
          this.log.warn(`网页服务自动发现失败：${err && err.message ? err.message : err}`);
        }
        await this._sleep(intervalMs);
      }
    })().catch((err) => {
      if (!this.stopped) this.log.error(`网页服务发现循环异常退出：${err && err.message}`);
    });
  }

  _startPollLoop() {
    this.pollLoopPromise = (async () => {
      while (!this.stopped) {
        if (!this.device || !this.client || this.queue.length > 0 || this.running.size >= this.maxConcurrent) {
          await this._sleep(DEFAULTS.idleBackoffMs);
          continue;
        }
        try {
          const limit = Math.max(1, this.maxConcurrent - this.running.size);
          const res = await this.client.pollCommands({
            waitMs: this.pollWaitMs,
            limit,
            signal: this.pollAbort.signal,
          });
          this.stats.polls += 1;
          this._onLoopSuccess();
          const commands = (res.json && res.json.commands) || [];
          if (commands.length) this.enqueueCommands(commands);
          await this._sleep(commands.length ? 50 : DEFAULTS.idleBackoffMs);
        } catch (err) {
          if (this.stopped || (err && err.name === 'AbortError')) break;
          this._handleLoopError('长轮询', err);
          await this._sleep(this._backoffDelay());
        }
      }
    })().catch((err) => {
      if (!this.stopped) this.log.error(`长轮询循环异常退出：${err && err.message}`);
    });
  }

  // -------------------------------------------------------------------------
  // 命令队列与执行
  // -------------------------------------------------------------------------

  enqueueCommands(commands) {
    for (const command of asArray(commands)) {
      if (!command || !nonEmptyString(command.id)) continue;
      if (this.seenCommandIds.has(command.id)) continue;
      const taskId = this._commandTaskId(command);
      if (command.type === 'run_task' && taskId) {
        if (this.taskIdIndex.has(taskId)) {
          // 同一 taskId 被 Hub 以新的 command id 重派：丢弃重复件，并（幂等）ack 告知已接收。
          // 不能走 _ackOnReceipt：它会调用 _announceQueued 上报「排队中（第 N 位）」，
          // 而正在执行的任务根本没在排队（2026-12-14 task_u6pvptw8 复盘）。
          this.stats.duplicateCommands += 1;
          this.log.warn(`忽略重复派发 ${command.id}（任务 ${taskId} 已在队列/执行中）`);
          if (!this.ackedTasks.has(taskId) && this.client) {
            this._ackTask(taskId)
              .then((ok) => {
                if (ok) this.ackedTasks.add(taskId);
              })
              .catch(() => {});
          }
          continue;
        }
        if (this._queuedRunCount() >= this.maxQueueSize) {
          // 不记 seen、不 ack：让 Hub 稍后重新投递，而不是把命令永久丢掉。
          this.stats.queueDropped += 1;
          this.log.warn(`命令队列已满（${this.maxQueueSize}），暂不接收任务 ${taskId}，等待 Hub 重新派发`);
          continue;
        }
        this.taskIdIndex.add(taskId);
      }
      this.seenCommandIds.add(command.id);
      this.seenCommandOrder.push(command.id);
      while (this.seenCommandOrder.length > DEFAULTS.maxSeenCommandIds) {
        this.seenCommandIds.delete(this.seenCommandOrder.shift());
      }
      this.queue.push(command);
      this.log.info(`收到命令 ${command.id}（${command.type}${taskId ? `，任务 ${taskId}` : ''}）`);
      if (command.type === 'run_task' && taskId) {
        // worker 主动报备：任务一进本机队列就记录并持久化，代理重启时能把它报成中断，
        // 避免 Hub 侧 worker 任务（无超时）永远停在执行中。
        if (this.taskReporter) {
          const payload = isPlainObject(command.payload) ? command.payload : {};
          this.taskReporter.accept({
            id: taskId,
            attempt: Number.isFinite(payload.attempt) ? Math.trunc(payload.attempt) : null,
            instruction: typeof payload.instruction === 'string' ? payload.instruction : '',
          });
        }
        // 协议 §8：收到 run_task 先 ack，再按并发上限执行。ack 幂等，排队期间也保持心跳。
        this._ackOnReceipt(taskId).catch(() => {});
      }
    }
    this._pump();
  }

  _commandTaskId(command) {
    const payload = isPlainObject(command && command.payload) ? command.payload : {};
    return (command && (command.taskId || payload.taskId)) || '';
  }

  _queuedRunCount() {
    let count = 0;
    for (const command of this.queue) {
      if (command && command.type === 'run_task') count += 1;
    }
    return count;
  }

  /** 排队位置：前面正在执行 + 队列里排在前面的 run_task 数。 */
  _queuePosition(taskId) {
    let position = this.running.size;
    for (const command of this.queue) {
      if (!command || command.type !== 'run_task') continue;
      position += 1;
      if (this._commandTaskId(command) === taskId) return position;
    }
    return position + 1;
  }

  /**
   * 从队列移除某任务的 run_task（ack 被拒/取消/结果被忽略时使用）。
   * attempt 给定时只移除「attempt ≤ 该值」的旧派发：Hub 超时自动重试会先发取消旧 attempt、
   * 再派发新 attempt，两条命令同队到达时新派发必须留下（否则新 attempt 永远跑不起来）。
   */
  _dropQueuedTask(taskId, attempt = null) {
    if (!taskId) return false;
    const capAttempt = Number.isFinite(attempt) ? attempt : null;
    let dropped = false;
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const command = this.queue[i];
      if (!command || command.type !== 'run_task' || this._commandTaskId(command) !== taskId) continue;
      if (capAttempt != null) {
        const queuedAttempt = Number.isFinite(command.payload && command.payload.attempt)
          ? command.payload.attempt
          : null;
        // 队列里是更新的一次派发（attempt 更大）：保留，别让迟到的取消把它清掉。
        if (queuedAttempt != null && queuedAttempt > capAttempt) continue;
      }
      this.queue.splice(i, 1);
      dropped = true;
    }
    this.taskIdIndex.delete(taskId);
    if (!this.running.has(taskId)) this.ackedTasks.delete(taskId);
    return dropped;
  }

  _announceQueued(taskId) {
    if (!this.client || this.stopped) return;
    const position = this._queuePosition(taskId);
    if (position <= 1) return;
    this.client.progress(taskId, { message: `排队中（第 ${position} 位）`, percent: 1 }).catch(() => {});
  }

  /** 收到即 ack：成功则记录并广播排队位置；失败则丢弃命令（Hub 会重新派发）。 */
  _ackOnReceipt(taskId) {
    return this._ackTask(taskId).then((ok) => {
      if (!ok) {
        // ack 失败（任务已被 Hub 重新派发/取消）：除非已经开始执行，否则丢弃队列中的命令。
        if (!this.running.has(taskId)) this._dropQueuedTask(taskId);
        return false;
      }
      this.ackedTasks.add(taskId);
      this._announceQueued(taskId);
      return true;
    });
  }

  /** 排队期间定期 keepalive，避免 Hub 把“已 ack 但还没轮到执行”的任务判为超时。 */
  _startQueueKeepalive() {
    if (this.queueKeepaliveTimer) return;
    this.queueKeepaliveTimer = setInterval(() => {
      if (this.stopped || !this.client || !this.ackedTasks.size) return;
      for (const taskId of this.ackedTasks) {
        if (this.running.has(taskId)) continue;
        this.client.progress(taskId, { keepalive: true }).catch(() => {});
      }
    }, Math.max(1000, this.taskKeepaliveMs));
    if (this.queueKeepaliveTimer.unref) this.queueKeepaliveTimer.unref();
  }

  _pump() {
    if (this.stopped) return;
    // 重启指令优先处理，不受并发槽位限制（设备满载时也能及时响应系统自重启）。
    const restartIndex = this.queue.findIndex(
      (cmd) => cmd && (cmd.type === 'restart_agent' || cmd.type === 'restart'),
    );
    if (restartIndex >= 0) {
      const [command] = this.queue.splice(restartIndex, 1);
      const payload = isPlainObject(command.payload) ? command.payload : {};
      this._relaunchSelf(payload.reason || 'hub-request');
      if (this.stopped) return;
    }
    // 取消 / 回答指令也不受并发槽位限制：设备满载时中止要立刻生效，否则会一直等到有空位。
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const command = this.queue[i];
      if (
        command &&
        (command.type === 'cancel_task' || command.type === 'cancel' || command.type === 'answer_task')
      ) {
        this.queue.splice(i, 1);
        this._launchCommand(command);
      }
    }
    while (this.queue.length > 0 && this.running.size < this.maxConcurrent) {
      this._launchCommand(this.queue.shift());
    }
  }

  _launchCommand(command) {
    const promise = this._runCommand(command)
      .catch((err) => {
        this.log.error(`命令处理异常：${err && err.message ? err.message : err}${err && err.stack ? `\n${String(err.stack).split('\n').slice(1, 6).join('\n')}` : ''}`);
      })
      .finally(() => {
        this.executions.delete(promise);
      });
    this.executions.add(promise);
    return promise;
  }

  /**
   * 系统自重启：拉起一个脱离当前进程的新代理，然后优雅退出当前进程。
   * 用于 Hub 下发 restart_agent 后让整套设备代理也加载新代码。
   * @param {string} [reason]
   */
  _relaunchSelf(reason = 'restart') {
    if (this._restartRequested) return;
    this._restartRequested = true;
    this.log.info(`收到系统重启指令（${reason}），正在重启设备代理…`);
    try {
      const relaunch = typeof this.options.relaunch === 'function' ? this.options.relaunch : null;
      if (relaunch) {
        relaunch(reason);
      } else {
        const child = spawn(process.execPath, process.argv.slice(1), {
          cwd: process.cwd(),
          env: { ...process.env, BUTLER_AUTO_RESTARTED: '1' },
          detached: true,
          stdio: ['ignore', 'inherit', 'inherit'],
          windowsHide: true,
        });
        child.on('error', (err) => this.log.warn(`重启子进程启动失败：${err && err.message ? err.message : err}`));
        if (child.unref) child.unref();
      }
    } catch (err) {
      this._restartRequested = false;
      this.log.error(`重启失败，继续使用当前进程：${err && err.message ? err.message : err}`);
      return;
    }
    this.stop({ unregister: false, reason: 'restart' }).catch((err) => {
      this.log.error(`重启退出失败：${err && err.message ? err.message : err}`);
    });
  }

  /**
   * 在设备上用「可见浏览器」打开网址（扫码/登录用）：Windows 走 url.dll 协议处理器，
   * macOS 用 open，Linux 用 xdg-open；子进程分离，不阻塞代理。
   * @param {string} url 已校验的 http/https 网址
   */
  _openVisibleUrl(url) {
    const options = { detached: true, stdio: 'ignore', windowsHide: false };
    let child;
    try {
      if (process.platform === 'win32') child = spawn('rundll32', ['url.dll,FileProtocolHandler', url], options);
      else if (process.platform === 'darwin') child = spawn('open', [url], options);
      else child = spawn('xdg-open', [url], options);
    } catch (err) {
      this.log.warn(`打开浏览器失败：${err && err.message ? err.message : err}`);
      return;
    }
    child.on('error', (err) => this.log.warn(`打开浏览器失败：${err && err.message ? err.message : err}`));
    if (child.unref) child.unref();
    this.log.info(`已在可见浏览器中打开：${url}`);
  }

  _materializeAttachments(task) {
    if (!Array.isArray(task.attachments) || !task.attachments.length) return;
    const dir = path.join(this.stateDir, 'attachments', task.id);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const paths = [];
      task.attachments.forEach((file, index) => {
        if (!file || !file.data) return;
        const safe = String(file.name || `file-${index + 1}`).replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
        const target = path.join(dir, `${index + 1}-${safe}`);
        fs.writeFileSync(target, Buffer.from(String(file.data), 'base64'));
        paths.push(target);
      });
      if (paths.length) {
        task.attachmentPaths = paths;
        task.instruction = `【任务附件】\n以下是用户随任务上传的文件，请直接读取：\n${paths.map((p) => `- ${p}`).join('\n')}\n\n${task.instruction}`;
      }
    } catch (err) {
      this.log.warn(`附件写入失败：${err && err.message ? err.message : err}`);
    }
  }

  /**
   * GitHub 流水线：把 Hub 下发的仓库信息落成本机私钥文件，并把可直接复制的 git 命令
   * 预处理进指令（设备侧不依赖任何全局 git 凭据）。
   */
  _materializeGit(task) {
    const git = isPlainObject(task.git) ? task.git : null;
    if (!git || !git.url) return;
    const cli = (this.config && this.config.executor && this.config.executor.cli) || {};
    const base = (nonEmptyString(cli.workdir) ? cli.workdir : '')
      || this.config.cwd
      || process.cwd();
    const repoName = String(git.repoName || (git.fullName || '').split('/').pop() || 'repo')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 80);
    const repoDir = path.join(base, 'repos', repoName);
    if (git.auth === 'token' && git.token) {
      this._materializeGitToken(task, git, { repoDir, base });
      return;
    }
    const lines = [
      '【Git 仓库】',
      `仓库：${git.webUrl || git.url}（工作分支 ${git.branch}，基线 ${git.baseBranch || 'main'}）`,
      `仓库目录：${repoDir}`,
    ];
    if (git.key) {
      const keyDir = path.join(this.stateDir, 'git-keys');
      try {
        fs.mkdirSync(keyDir, { recursive: true });
        const keyPath = path.join(keyDir, `${String(task.id).replace(/[^A-Za-z0-9_-]/g, '_')}.ed25519`);
        // Windows 的 ssh 也能读 LF；统一成 LF 避免 "invalid format"。
        fs.writeFileSync(keyPath, String(git.key).replace(/\r\n/g, '\n'), { mode: 0o600 });
        task.gitKeyPath = keyPath;
        const sshCmd = `ssh -i "${keyPath}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=no`;
        const gitOpts = `-c core.sshCommand="${sshCmd}" -c user.name="${git.userName || 'BattleStar Agent'}" -c user.email="${git.userEmail || 'agent@battlestar.local'}"`;
        lines.push(
          `私钥：${keyPath}（本任务专用，禁止把私钥内容写进文件/日志/提交；任务结束后 Hub 会撤销）`,
          `git 选项（每条 git 命令都要带）：${gitOpts}`,
          '首次进入仓库：',
          `  git ${gitOpts} clone "${git.url}" "${repoDir}"`,
          `  若分支不存在：cd "${repoDir}" && git ${gitOpts} checkout -b ${git.branch}`,
          `  若分支已存在：cd "${repoDir}" && git ${gitOpts} fetch origin && git ${gitOpts} checkout ${git.branch} && git ${gitOpts} pull --ff-only origin ${git.branch}`,
          `之后在 "${repoDir}" 里改代码：git ${gitOpts} add -A && git ${gitOpts} commit -m "<说明>" && git ${gitOpts} push -u origin ${git.branch}`,
          `不要 push 到 ${git.baseBranch || 'main'}（基线由验收步合并）。`,
        );
      } catch (err) {
        lines.push(`私钥落盘失败：${err && err.message ? err.message : err}（git 操作可能无法推送，请在输出里说明）`);
      }
    } else {
      lines.push('本任务没有附带仓库私钥（只读查看或仓库由验收步处理）。');
    }
    task.gitInfo = {
      repoDir,
      branch: git.branch,
      baseBranch: git.baseBranch || 'main',
      webUrl: git.webUrl || '',
    };
    task.instruction = `${lines.join('\n')}\n\n${task.instruction}`;
  }

  /**
   * token 认证（默认）：设备用母机下发的 GitHub token 走 HTTPS 操作仓库。
   * 设备代理负责克隆 + 配置仓库本地 credential store，模型只做 add/commit/push，
   * 不需要任何 GitHub 账号；token 文件在任务结束时删除（相当于一次性凭据）。
   */
  _materializeGitToken(task, git, { repoDir, base }) {
    const credDir = path.join(this.stateDir, 'git-keys');
    const tokenFile = path.join(credDir, `${String(task.id).replace(/[^A-Za-z0-9_-]/g, '_')}.token`);
    const cleanUrl = git.httpsUrl || git.url;
    const branch = String(git.branch || 'dev');
    let baseBranch = String(git.baseBranch || 'main');
    const lines = [
      '【Git 仓库】',
      `仓库：${git.webUrl || cleanUrl}（工作分支 ${branch}，基线 ${baseBranch}）`,
      `仓库目录：${repoDir}`,
    ];
    try {
      fs.mkdirSync(credDir, { recursive: true });
      fs.writeFileSync(tokenFile, `https://x-access-token:${git.token}@github.com\n`, { mode: 0o600 });
      task.gitTokenPath = tokenFile;
      if (!fs.existsSync(repoDir)) {
        const urlWithToken = String(cleanUrl).replace(/^https:\/\//, `https://x-access-token:${git.token}@`);
        // 显式清空 credential.helper：避免本机 Git Credential Manager 弹窗/等待（token 已在 URL 里）。
        const clone = this._gitSync(['-c', 'credential.helper=', 'clone', '--quiet', urlWithToken, repoDir], { cwd: base });
        if (!clone.ok) throw new Error(`git clone 失败：${(clone.stderr || clone.error || '').toString().slice(0, 300)}`);
        // 克隆完立刻把 origin 改回干净地址，避免 token 留在 .git/config 里。
        this._gitSync(['remote', 'set-url', 'origin', cleanUrl], { cwd: repoDir });
      }
      const fetched = this._gitSync(['fetch', '--quiet', 'origin', '--prune'], { cwd: repoDir });
      if (!fetched.ok) throw new Error(`git fetch 失败：${(fetched.stderr || fetched.error || '').toString().slice(0, 300)}`);
      const remoteBranch = this._gitSync(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd: repoDir });
      // 基线分支容错：Hub 给的 baseBranch 不存在时按 master/main 兜底（老仓库默认分支可能不是 main）。
      let baseRef = null;
      for (const candidate of [...new Set([baseBranch, 'master', 'main'])]) {
        const exists = this._gitSync(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${candidate}`], { cwd: repoDir });
        if (exists.ok) {
          baseRef = candidate;
          break;
        }
      }
      if (baseRef) baseBranch = baseRef;
      const startPoint = remoteBranch.ok ? `origin/${branch}` : (baseRef ? `origin/${baseRef}` : null);
      const checkoutArgs = startPoint
        ? ['checkout', '--quiet', '-B', branch, startPoint]
        : ['checkout', '--quiet', '--orphan', branch];
      const checkout = this._gitSync(checkoutArgs, { cwd: repoDir });
      if (!checkout.ok) throw new Error(`git checkout ${branch} 失败：${(checkout.stderr || checkout.error || '').toString().slice(0, 300)}`);
      const credOk = this._gitSync(['config', 'credential.helper', `store --file="${tokenFile.replace(/\\/g, '/')}"`], { cwd: repoDir });
      if (!credOk.ok) throw new Error(`配置 git 凭据失败：${(credOk.stderr || credOk.error || '').toString().slice(0, 300)}`);
      this._gitSync(['config', 'user.name', git.userName || 'BattleStar Agent'], { cwd: repoDir });
      this._gitSync(['config', 'user.email', git.userEmail || 'agent@battlestar.local'], { cwd: repoDir });
      lines.push(
        '仓库已由设备代理克隆并切好分支，凭据已配置在本仓库（任务结束自动删除；禁止把 token/凭据写进代码、README、提交或日志）。',
        '后续步骤：',
        `  cd "${repoDir}"`,
        `  git add -A && git commit -m "<说明>" && git push origin ${branch}`,
        `不要 push 到 ${baseBranch}（基线由验收步合并）。`,
      );
    } catch (err) {
      lines.push(`仓库准备失败：${err && err.message ? err.message : err}（请在输出里说明，不要尝试其它推送方式）`);
    }
    task.gitInfo = {
      repoDir,
      branch,
      baseBranch,
      webUrl: git.webUrl || '',
    };
    task.instruction = `${lines.join('\n')}\n\n${task.instruction}`;
  }

  /** 同步跑一条 git 命令（设备侧 git 已在本机，不依赖全局凭据）。 */
  _gitSync(args, { cwd } = {}) {
    try {
      const result = spawnSync(this.config.gitCommand || 'git', args, {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
        encoding: 'utf8',
        timeout: 180000,
        windowsHide: true,
      });
      const ok = result.status === 0;
      if (!ok) {
        this.log.warn(`git ${args[0]} 失败：${String(result.stderr || (result.error && result.error.message) || '').slice(0, 300)}`);
      }
      return {
        ok,
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        error: result.error ? result.error.message : null,
      };
    } catch (err) {
      return { ok: false, stdout: '', stderr: '', error: err && err.message ? err.message : String(err) };
    }
  }

  /** 任务结束后删掉本任务凭据（部署私钥 / token 文件，远程密钥由 Hub 在流水线结束时撤销）。 */
  _cleanupGitKey(task) {
    if (!task) return;
    if (task.gitKeyPath) {
      try {
        if (fs.existsSync(task.gitKeyPath)) fs.unlinkSync(task.gitKeyPath);
      } catch (err) {
        this.log.warn(`删除 git 私钥失败：${err && err.message ? err.message : err}`);
      }
    }
    if (task.gitTokenPath) {
      const repoDir = task.gitInfo && task.gitInfo.repoDir;
      try {
        if (repoDir && fs.existsSync(repoDir)) {
          this._gitSync(['config', '--unset', 'credential.helper'], { cwd: repoDir });
        }
      } catch (err) {
        this.log.warn(`清除 git 凭据配置失败：${err && err.message ? err.message : err}`);
      }
      try {
        if (fs.existsSync(task.gitTokenPath)) fs.unlinkSync(task.gitTokenPath);
      } catch (err) {
        this.log.warn(`删除 git token 文件失败：${err && err.message ? err.message : err}`);
      }
    }
  }

  _taskFromCommand(command) {
    const payload = isPlainObject(command.payload) ? command.payload : {};
    const context = isPlainObject(payload.context) ? payload.context : {};
    const parentTaskId = typeof payload.parentTaskId === 'string' && payload.parentTaskId
      ? payload.parentTaskId
      : (typeof context.parentTaskId === 'string' && context.parentTaskId ? context.parentTaskId : null);
    return {
      id: command.taskId || payload.taskId || command.id,
      commandId: command.id,
      instruction: typeof payload.instruction === 'string' ? payload.instruction : '',
      requirements: isPlainObject(payload.requirements) ? payload.requirements : {},
      priority: Number.isFinite(payload.priority) ? payload.priority : 5,
      timeoutSec: Number.isFinite(payload.timeoutSec) ? payload.timeoutSec : 300,
      // 时长档位：maxRunSec 是单次执行墙钟上限（Hub 会按档位下发；旧 Hub 不带时缺省 null）。
      durationClass: typeof payload.durationClass === 'string' ? payload.durationClass : null,
      maxRunSec: Number.isFinite(payload.maxRunSec) ? payload.maxRunSec : null,
      // 结果归因：原样回传 Hub 派发时携带的 attempt。
      attempt: Number.isFinite(payload.attempt) ? payload.attempt : null,
      context,
      parentTaskId,
      // GitHub 流水线：仓库信息 + 本任务部署私钥（由 _materializeGit 落盘并写进指令）。
      git: isPlainObject(payload.git) ? payload.git : null,
      attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
      threadId: typeof payload.threadId === 'string' ? payload.threadId : '',
      replyToTaskId: typeof payload.replyToTaskId === 'string' ? payload.replyToTaskId : null,
      threadStep: Number.isFinite(payload.threadStep) ? payload.threadStep : 1,
      createdAt: command.createdAt || null,
    };
  }

  _taskTimeoutMs(task) {
    // 时长档位（docs/LONG-TASK-PROPOSAL.md §A）：优先用任务自己的 maxRunSec 作为单次执行墙钟上限，
    // 缺省（旧任务/旧 Hub）时退回 timeoutSec。CLI 执行器的 runTimeoutMs 也按同一上限夹紧。
    const maxRunSec = Number(task && task.maxRunSec);
    const timeoutSec = Number.isFinite(maxRunSec) && maxRunSec > 0
      ? maxRunSec
      : clampInt(task && task.timeoutSec, 1, 3600, 300);
    return clampInt(timeoutSec, 1, 28800, 300) * 1000 + 500;
  }

  _currentDeviceId() {
    return (this.device && this.device.id) || (this.client && this.client.deviceId) || null;
  }

  _answerTask(taskId, text) {
    if (!taskId) return;
    const record = this.running.get(taskId);
    if (!record) {
      this.log.warn(`回答命令：任务 ${taskId} 当前未在执行`);
      return;
    }
    if (record.answerResolve) record.answerResolve(text);
    else record.pendingAnswer = String(text || '');
  }

  _cancelTask(taskId, reason = 'cancelled') {
    if (!taskId) return;
    const record = this.running.get(taskId);
    if (!record) {
      this.log.warn(`取消命令：任务 ${taskId} 当前未在执行`);
      return;
    }
    this.log.info(`收到取消指令，正在中止任务 ${taskId}`);
    record.cancelled = true;
    if (record.answerReject) record.answerReject(new Error('任务已取消'));
    record.controller.abort(reason);
  }

  async _runCommand(command) {
    const type = command.type;
    const payload = isPlainObject(command.payload) ? command.payload : {};
    const taskId = command.taskId || payload.taskId || null;

    if (type === 'cancel_task' || type === 'cancel') {
      const cancelAttempt = Number.isFinite(payload.attempt) ? payload.attempt : null;
      const current = this.running.get(taskId);
      const runningAttempt = current && current.task && Number.isFinite(current.task.attempt)
        ? current.task.attempt
        : null;
      // 迟到的取消：Hub 已按新 attempt 重派，这条 cancel 针对的是旧 attempt，忽略。
      if (cancelAttempt != null && runningAttempt != null && runningAttempt > cancelAttempt) {
        this.log.warn(`忽略过期取消：任务 ${taskId} 已进入 attempt ${runningAttempt}（取消针对 attempt ${cancelAttempt}）`);
        return;
      }
      this._dropQueuedTask(taskId, cancelAttempt);
      this._cancelTask(taskId, 'cancelled');
      return;
    }
    if (type === 'restart_agent' || type === 'restart') {
      this._relaunchSelf((isPlainObject(command.payload) && command.payload.reason) || 'hub-request');
      return;
    }
    if (type === 'open_url') {
      const target = openUrlTarget(command);
      if (!target) {
        this.log.warn('open_url 命令缺少合法网址（只支持 http/https），已忽略');
        return;
      }
      this._openVisibleUrl(target);
      return;
    }
    if (type === 'answer_task') {
      this._answerTask(taskId, payload.text);
      return;
    }
    if (type !== 'run_task') {
      this.log.warn(`忽略未知命令类型：${type}`);
      return;
    }
    if (!taskId) {
      this.log.warn('run_task 命令缺少 taskId，已忽略');
      return;
    }
    if (this.running.has(taskId)) {
      const record = this.running.get(taskId);
      const incomingAttempt = Number.isFinite(payload.attempt) ? payload.attempt : null;
      const runningAttempt = record && record.task && Number.isFinite(record.task.attempt)
        ? record.task.attempt
        : null;
      const isNewAttempt = incomingAttempt != null && runningAttempt != null && incomingAttempt > runningAttempt;
      if (!isNewAttempt) {
        // Hub 重派/重复下发时，任务其实还在本机执行：重新 ack 并报一次进度，
        // 避免 Hub 等 30s 后把“仍在跑”的任务判成 ack timeout。
        this._ackTask(taskId)
          .then(() => this.client.progress(taskId, { message: '任务仍在执行，重复派发已确认', percent: undefined }))
          .catch((err) => this.log.warn(`重复任务 ${taskId} 重新确认失败：${err && err.message ? err.message : err}`));
        return;
      }
      // 防撞车（docs/LONG-TASK-PROPOSAL.md §D）：Hub 把这次派发当作新 attempt（例如上一轮超时重试），
      // 先终止旧执行并等它收尾（最多 10 秒），再在同一台设备上开始新执行，
      // 避免两个 CLI 同时改同一份产出、旧结果覆盖新结果。
      this.log.warn(`任务 ${taskId} 收到新 attempt ${incomingAttempt}（旧 ${runningAttempt}），先终止旧执行`);
      this._cancelTask(taskId, 'retry');
      const deadline = Date.now() + 10000;
      while (this.running.has(taskId) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (this.running.has(taskId)) {
        this.log.warn(`任务 ${taskId} 旧执行 10 秒内未收尾，仍继续新 attempt`);
      }
    }

    const task = this._taskFromCommand(command);
    this._materializeAttachments(task);
    // GitHub 流水线：把仓库/私钥写成可直接执行的 git 命令块（放在附件说明之后、任务正文之前）。
    this._materializeGit(task);
    const context = isPlainObject(task.context) ? task.context : {};
    const contextParts = [];
    // 计划子任务：还原主任务目标与自己在计划中的位置，避免被设备级 promptPrefix 带偏。
    if (context.parentTaskId || context.parentInstruction || task.parentTaskId) {
      contextParts.push('【BattleStar 主任务背景】');
      const parentTaskId = context.parentTaskId || task.parentTaskId;
      if (parentTaskId) contextParts.push(`主任务 id：${parentTaskId}`);
      if (context.parentInstruction) {
        contextParts.push(`主任务目标：\n${String(context.parentInstruction).slice(0, 4000)}`);
      }
      if (Number.isFinite(context.planStep)) {
        contextParts.push(
          Number.isFinite(context.planTotal) && context.planTotal > 0
            ? `当前是主任务拆分出的第 ${context.planStep}/${context.planTotal} 个子任务。`
            : `当前是主任务拆分出的第 ${context.planStep} 个子任务。`,
        );
      }
      if (Array.isArray(context.planSiblings) && context.planSiblings.length) {
        const siblingLines = context.planSiblings
          .slice(0, 12)
          .map((item) => {
            if (!item || typeof item !== 'object') return '';
            const step = Number.isFinite(item.step) ? `${item.step}. ` : '';
            const current = item.id === task.id ? '（当前任务）' : '';
            const status = item.status ? ` [${item.status}]` : '';
            return `${step}${String(item.instruction || '')}${current}${status}`;
          })
          .filter(Boolean)
          .join('\n');
        if (siblingLines) contextParts.push(`主任务的其他子任务：\n${siblingLines.slice(0, 3000)}`);
      }
      contextParts.push(
        '注意：当前任务只是主任务的一部分。请结合主任务目标执行，只完成当前子任务的职责；'
        + '如果当前任务不涉及图片/视频生成，不要调用 ComfyUI；'
        + '输出中说明本子任务产出了什么（文件路径/结论），供后续步骤使用。',
      );
    }
    // 线程跟进：把上一步的指令/输出/错误合并进 prompt（原有行为）。
    if (context.previousInstruction || context.previousOutput || context.previousError) {
      contextParts.push('【BattleStar 任务线程上下文】');
      if (Number.isFinite(context.step)) contextParts.push(`当前是第 ${context.step} 步。`);
      if (context.previousInstruction) contextParts.push(`上一步任务：\n${String(context.previousInstruction).slice(0, 6000)}`);
      if (context.previousOutput) contextParts.push(`上一步输出：\n${String(context.previousOutput).slice(0, 8000)}`);
      if (context.previousError) contextParts.push(`上一步错误：\n${String(context.previousError).slice(0, 2000)}`);
      if (context.historySummary) contextParts.push(`更早的步骤：\n${String(context.historySummary).slice(0, 4000)}`);
    }
    if (contextParts.length) {
      task.instruction = `${contextParts.join('\n\n')}\n\n【当前任务】\n${task.instruction}`;
    }
    const controller = new AbortController();
    const record = {
      taskId,
      commandId: command.id,
      attempt: Number.isFinite(task.attempt) ? task.attempt : null,
      task,
      controller,
      startedAt: Date.now(),
      timeoutTimer: null,
      timedOut: false,
      cancelled: false,
      finished: false,
      waiting: false,
      pendingAnswer: null,
      answerResolve: null,
      answerReject: null,
    };
    const requestAnswer = (question, mikaTaskId) => new Promise((resolve, reject) => {
      const deliver = (text) => {
        record.waiting = false;
        record.answerResolve = null;
        record.answerReject = null;
        record.pendingAnswer = null;
        if (record.timeoutTimer) record.timeoutTimer.refresh();
        if (this.taskReporter) this.taskReporter.phase(taskId, PHASES.WORKING, '收到回答，继续执行');
        this.client.progress(taskId, { message: '收到回答，继续执行…', waiting: false }).catch(() => {});
        resolve(String(text || ''));
      };
      if (record.pendingAnswer !== null && record.pendingAnswer !== undefined) {
        deliver(record.pendingAnswer);
        return;
      }
      record.waiting = true;
      record.answerResolve = deliver;
      record.answerReject = (err) => {
        record.answerResolve = null;
        record.answerReject = null;
        record.waiting = false;
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      if (this.taskReporter) this.taskReporter.phase(taskId, PHASES.WAITING_INPUT, '等待主人回答');
      const onAbort = () => {
        if (record.answerReject) record.answerReject(new Error('任务已中止'));
      };
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener('abort', onAbort, { once: true });
      this.client.progress(taskId, {
        message: '等待回答',
        waiting: true,
        question: String(question || ''),
        mikaTaskId: String(mikaTaskId || ''),
        percent: undefined,
      }).catch(() => {});
    });
    this.running.set(taskId, record);
    this.stats.commands += 1;
    if (this.taskReporter) {
      this.taskReporter.begin({ id: taskId, attempt: record.attempt, instruction: task.instruction });
    }
    this.log.info(`开始执行任务 ${taskId}：${shorten(task.instruction, 40)}`);

    const progress = makeProgressThrottle(async (message, percent, opts) => {
      if (record.finished) return;
      // 真实进度才算「活动」；静默心跳（CLI 长时间无输出）不计入，避免自报永远显示"刚刚有活动"。
      if (this.taskReporter) this.taskReporter.activity(taskId, message, opts);
      const body = { message: String(message).slice(0, 200) };
      if (Number.isFinite(percent)) body.percent = Math.max(0, Math.min(100, Math.round(percent)));
      // 静默心跳（CLI 长时间无输出）带 keepalive 标记：Hub 只静默刷新进度文案并续期计时器，
      // 不写任务事件；长任务因此不会被 Hub 静默超时，也不会把事件流刷爆。
      if (opts && opts.silent) body.keepalive = true;
      await this.client.progress(taskId, body);
    });

    record.timeoutTimer = setTimeout(() => {
      record.timedOut = true;
      controller.abort('timeout');
    }, this._taskTimeoutMs(task));
    if (record.timeoutTimer.unref) record.timeoutTimer.unref();

    let keepaliveTimer = null;
    try {
      // 入队时已 ack 过（正常路径）；这里作为旧命令/重投的兜底，避免漏 ack。
      const acked = this.ackedTasks.has(taskId) ? true : await this._ackTask(taskId);
      if (!acked) {
        this.taskIdIndex.delete(taskId);
        this.ackedTasks.delete(taskId);
        return;
      }
      this.ackedTasks.add(taskId);
      keepaliveTimer = setInterval(() => {
        if (record.finished) return;
        // 同时续期本机看门狗与 Hub 侧计时器，避免任务被执行到一半被固定超时中止。
        if (record.timeoutTimer) record.timeoutTimer.refresh();
        if (!this.client) return;
        this.client.progress(taskId, { keepalive: true }).catch(() => {});
      }, this.taskKeepaliveMs);
      if (keepaliveTimer.unref) keepaliveTimer.unref();
      await progress('已接收任务，开始执行…', 2);
      const outcome = await this.executor.run({
        task,
        command,
        device: {
          id: this._currentDeviceId(),
          name: this.manifest && this.manifest.name,
          platform: this.manifest && this.manifest.platform,
          capabilities: this.deviceCapabilities,
        },
        signal: controller.signal,
        progress,
        requestAnswer,
        onProcessSpawn: (pid) => {
          if (this.taskReporter) this.taskReporter.childPid(taskId, pid);
        },
        onProcessExit: (code) => {
          if (this.taskReporter) this.taskReporter.childExit(taskId, code);
        },
        log: this.log,
      });
      if (record.finished) return;
      const ok = !(outcome && outcome.error);
      if (this.taskReporter) {
        this.taskReporter.end(
          taskId,
          ok ? PHASES.COMPLETED : PHASES.FAILED,
          ok ? '任务完成' : (outcome && outcome.error),
          ok
            ? { output: outcome && outcome.output }
            : { output: outcome && outcome.output, error: outcome && outcome.error },
        );
      }
      await this._reportResult(record, {
        ok,
        output: outcome && outcome.output,
        error: outcome && outcome.error,
        durationMs: Date.now() - record.startedAt,
      });
      if (ok) this.stats.tasksCompleted += 1;
      else this.stats.tasksFailed += 1;
      this.log.info(`任务 ${taskId} ${ok ? '完成' : `失败（${outcome.error}）`}，用时 ${Date.now() - record.startedAt}ms`);
    } catch (err) {
      if (record.finished) return;
      const durationMs = Date.now() - record.startedAt;
      if (err && err.name === 'AbortError') {
        if (record.timedOut) {
          this.stats.tasksFailed += 1;
          this.log.warn(`任务 ${taskId} 执行超时（${Math.round(durationMs / 1000)}s），已中止`);
          if (this.taskReporter) {
            this.taskReporter.end(taskId, PHASES.FAILED, '执行超时，已中止', { error: 'timeout' });
          }
          await this._reportResult(record, { ok: false, error: 'timeout', durationMs });
        } else {
          this.stats.tasksCancelled += 1;
          this.log.warn(`任务 ${taskId} 已取消，用时 ${durationMs}ms`);
          if (this.taskReporter) {
            this.taskReporter.end(taskId, PHASES.CANCELLED, '任务已取消', { error: 'cancelled' });
          }
          await this._reportResult(record, { ok: false, error: 'cancelled', durationMs });
        }
      } else {
        this.stats.tasksFailed += 1;
        const message = String(err && err.message ? err.message : err).slice(0, 500);
        this.log.error(`任务 ${taskId} 执行失败：${message}`);
        if (this.taskReporter) this.taskReporter.end(taskId, PHASES.FAILED, message, { error: message });
        await this._reportResult(record, { ok: false, error: message, durationMs });
      }
    } finally {
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (record.timeoutTimer) clearTimeout(record.timeoutTimer);
      this._cleanupGitKey(record.task);
      this.running.delete(taskId);
      this.taskIdIndex.delete(taskId);
      this.ackedTasks.delete(taskId);
      this._pump();
    }
  }

  async _ackTask(taskId) {
    try {
      await this.client.ack(taskId);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.isAuthError) {
        this._handleLoopError('ack', err);
        return false;
      }
      if (err instanceof ApiError && !err.isNetworkError) {
        this.log.warn(`任务 ${taskId} ack 被拒绝（HTTP ${err.status} ${err.code}），跳过执行`);
        return false;
      }
      this.log.warn(`任务 ${taskId} ack 网络失败（${err.message}），本次不执行，等待 Hub 重派`);
      return false;
    }
  }

  async _reportResult(record, payload) {
    record.finished = true;
    if (!this.client || !this._currentDeviceId()) {
      this.log.warn(`任务 ${record.taskId} 结果未上报：设备尚未注册`);
      return;
    }
    const body = {
      ok: Boolean(payload.ok),
      durationMs: Number.isFinite(payload.durationMs) ? payload.durationMs : Date.now() - record.startedAt,
    };
    // 把派发 attempt 回传给 Hub；Hub 据此拒绝“旧尝试的迟到结果”。
    if (Number.isFinite(record.attempt)) body.attempt = record.attempt;
    if (payload.output !== undefined) body.output = payload.output;
    if (!payload.ok) body.error = String(payload.error || 'unknown').slice(0, 500);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const res = await this.client.result(record.taskId, body);
        const responseBody = res && res.json && typeof res.json === 'object' ? res.json : null;
        if (responseBody && responseBody.ignored === true) {
          // Hub 结果收敛：任务已结束/已被重新派发。不是错误，也不需要继续重试。
          this.stats.resultsIgnored += 1;
          this.log.warn(`结果被 Hub 忽略（${responseBody.reason || '任务已结束或被重派'}）：${record.taskId}`);
        }
        return;
      } catch (err) {
        if (err instanceof ApiError && (err.status === 404 || err.status === 409 || err.status === 400)) {
          this.stats.resultsIgnored += 1;
          this.log.warn(`结果上报被 Hub 忽略（HTTP ${err.status} ${err.code}），任务可能已被取消/重派`);
          return;
        }
        if (attempt === 3) {
          this.log.error(`任务 ${record.taskId} 结果上报失败（已重试 3 次）：${err.message}`);
          return;
        }
        this.log.warn(`结果上报失败，${300 * attempt}ms 后重试：${err.message}`);
        await this._wait(300 * attempt);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 启动 / 停止
  // -------------------------------------------------------------------------

  async start() {
    await this.init();
    try {
      await this.connect();
    } catch (err) {
      if (isNetworkError(err) && this.autoDiscover && (await this._discoverHub())) {
        await this.connect();
      } else {
        throw err;
      }
    }
    this._startHeartbeatLoop();
    this._startWebServiceLoop();
    this._startPollLoop();
    this._startQueueKeepalive();
    this.log.info(
      `已连接 Hub ${this.hubUrl}｜心跳 ${this.intervalMs}ms｜长轮询 ${this.pollWaitMs}ms｜并发上限 ${this.maxConcurrent}`,
    );
    return this.device;
  }

  /** 单次运行：注册→一次心跳→领一次命令→执行→退出（调试/CI 用）。 */
  async runOnce(options = {}) {
    await this.init();
    await this.connect();
    const heartbeat = await this._heartbeatOnce();
    this.enqueueCommands(heartbeat.commands);
    const waitMs = clampInt(options.waitMs, 0, 30000, 1000);
    if ((!heartbeat.commands || heartbeat.commands.length === 0) && waitMs > 0) {
      try {
        const res = await this.client.pollCommands({ waitMs, limit: this.maxConcurrent });
        this.enqueueCommands((res.json && res.json.commands) || []);
      } catch (err) {
        this.log.warn(`一次性模式长轮询失败：${err.message}`);
      }
    }
    const deadline = Date.now() + clampInt(options.maxWaitMs, 1000, 300000, 60000);
    while ((this.queue.length > 0 || this.running.size > 0) && Date.now() < deadline) {
      await this._wait(100);
    }
    await this._heartbeatOnce().catch(() => {});
    await this.stop({ unregister: false });
    return this.stats;
  }

  /**
   * 优雅停止：唤醒睡眠、中止长轮询、取消执行中任务、注销设备。
   * @param {{unregister?:boolean, reason?:string}} [options]
   */
  async stop(options = {}) {
    if (this.stopped) return this._stopPromise;
    this.stopped = true;
    if (this.queueKeepaliveTimer) {
      clearInterval(this.queueKeepaliveTimer);
      this.queueKeepaliveTimer = null;
    }
    const unregister = options.unregister !== false;
    this.log.info(`正在停止设备代理${options.reason ? `（${options.reason}）` : ''}…`);

    // 唤醒所有 sleep
    for (const entry of this.sleepers) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this.sleepers.clear();
    try {
      this.pollAbort.abort('stop');
    } catch {
      /* ignore */
    }
    // 取消执行中的任务（让执行器尽快退出并上报 cancelled）
    for (const record of [...this.running.values()]) {
      record.cancelled = true;
      record.controller.abort('cancelled');
    }

    const waiters = [this.heartbeatLoopPromise, this.webServiceLoopPromise, this.pollLoopPromise, ...[...this.executions]].filter(Boolean);
    await Promise.race([Promise.allSettled(waiters), this._wait(Math.max(50, this.stopTimeoutMs))]);

    if (unregister && this.client && this._currentDeviceId()) {
      try {
        await this.client.unregister();
        this.log.info('已向 Hub 注销设备');
      } catch (err) {
        this.log.warn(`注销失败（忽略）：${err.message}`);
      }
    }
    this.log.info(
      `设备代理已退出｜心跳 ${this.stats.heartbeats}｜命令 ${this.stats.commands}｜` +
        `完成 ${this.stats.tasksCompleted}｜失败 ${this.stats.tasksFailed}｜取消 ${this.stats.tasksCancelled}`,
    );
    this._resolveStop(this.stats);
    return this._stopPromise;
  }

  waitUntilStopped() {
    return this._stopPromise;
  }

  // -------------------------------------------------------------------------
  // 内部 sleep（记录在册，stop 时统一唤醒）
  // -------------------------------------------------------------------------

  _sleep(ms) {
    if (this.stopped || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const entry = { timer: null, resolve };
      entry.timer = setTimeout(() => {
        this.sleepers.delete(entry);
        resolve();
      }, Math.max(0, ms));
      // 注意：这里不能 unref，否则设备空闲时进程可能因没有活跃句柄而提前退出
      this.sleepers.add(entry);
    });
  }

  _wait(ms) {
    return new Promise((resolve) => {
      setTimeout(resolve, Math.max(0, ms));
    });
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const VALUE_FLAGS = {
  '--hub': 'hub',
  '--join-code': 'joinCode',
  '--name': 'name',
  '--config': 'config',
  '--state-dir': 'stateDir',
  '--state-file': 'stateFile',
  '--interval': 'intervalMs',
  '--poll-wait': 'pollWaitMs',
  '--executor': 'executorType',
  '--once-wait': 'onceWaitMs',
  '--log-level': 'logLevel',
  '--kind': 'kind',
  '--platform': 'platform',
  '--endpoint': 'endpoint',
  '--dsh-home': 'dshHome',
  '--ollama-host': 'ollamaHost',
  '--tag': 'tags',
  '--stop-timeout': 'stopTimeoutMs',
};

const BOOLEAN_FLAGS = {
  '--once': 'once',
  '--no-dsh': 'noDsh',
  '--no-ollama': 'noOllama',
  '--help': 'help',
  '-h': 'help',
  '--version': 'version',
  '-v': 'version',
};

const NUMERIC_KEYS = new Set(['intervalMs', 'pollWaitMs', 'onceWaitMs', 'stopTimeoutMs']);

function parseArgs(argv = []) {
  const result = { tags: [] };
  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    let inlineValue = null;
    if (typeof arg !== 'string') continue;
    if (arg.startsWith('--') && arg.includes('=')) {
      const index = arg.indexOf('=');
      inlineValue = arg.slice(index + 1);
      arg = arg.slice(0, index);
    }
    if (Object.prototype.hasOwnProperty.call(BOOLEAN_FLAGS, arg)) {
      if (inlineValue !== null) throw new Error(`${arg} 不接受取值`);
      result[BOOLEAN_FLAGS[arg]] = true;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, arg)) {
      const key = VALUE_FLAGS[arg];
      let value = inlineValue;
      if (value === null) {
        i += 1;
        value = argv[i];
      }
      if (value === undefined || value === '') throw new Error(`${arg} 缺少取值`);
      if (key === 'tags') result.tags.push(value);
      else if (NUMERIC_KEYS.has(key)) {
        const num = Number(value);
        if (!Number.isFinite(num)) throw new Error(`${arg} 需要数字，收到：${value}`);
        result[key] = Math.trunc(num);
      } else result[key] = value;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`);
    throw new Error(`多余的参数：${arg}（本 CLI 不接受位置参数）`);
  }
  return result;
}

function printHelp(stream = process.stdout) {
  const lines = [
    'BattleStar 设备代理 v' + AGENT_VERSION,
    '',
    '用法：node device-agent/agent.js [选项]',
    '',
    '选项：',
    '  --hub <url>            Hub 地址，默认 http://127.0.0.1:7317',
    '  --join-code <code>     首次注册加入码（也可用环境变量 BUTLER_JOIN_CODE）',
    '  --name <name>          设备名，默认主机名；建议中文如“书房工作站”',
    '  --config <file>        JSON 配置文件（能力覆盖 / 执行器 / 发现开关）',
    '  --state-dir <dir>      状态目录，默认 ~/.super-butler',
    '  --state-file <file>    状态文件（优先于 --state-dir）',
    '  --interval <ms>        心跳间隔，默认 10000',
    '  --poll-wait <ms>       空闲长轮询等待，默认 25000（上限 30000）',
    '  --once                 单次运行：注册→心跳→领命令→执行→退出',
    '  --once-wait <ms>       单次模式长轮询等待，默认 1000',
    '  --executor <type>      simulate | dsh-cli | shell | http | ollama',
    '  --kind <kind>          dsh | ollama | openai-gateway | custom',
    '  --platform <name>      windows | macos | linux | android | other',
    '  --tag <tag>            追加标签，可重复',
    '  --no-dsh               跳过 DSH 目录探测',
    '  --no-ollama            跳过 Ollama 探测',
    '  --dsh-home <dir>       覆盖 DSH_HOME',
    '  --ollama-host <url>    覆盖 OLLAMA_HOST',
    '  --log-level <level>    debug | info | warn | error | silent',
    '  -h, --help             显示帮助',
    '  -v, --version          显示版本',
    '',
    '示例：',
    '  node device-agent/agent.js --hub http://127.0.0.1:7317 --join-code ABCD \\',
    '    --name 书房工作站 --config device-agent/config.example.json',
  ];
  stream.write(`${lines.join('\n')}\n`);
}

function printStats(stats) {
  const lines = [
    '—— 单次运行结束 ——',
    `心跳 ${stats.heartbeats} 次｜命令 ${stats.commands} 个｜完成 ${stats.tasksCompleted}｜失败 ${stats.tasksFailed}｜取消 ${stats.tasksCancelled}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`参数错误：${err.message}\n\n`);
    printHelp(process.stderr);
    return 2;
  }
  if (args.help) {
    printHelp(process.stdout);
    return 0;
  }
  if (args.version) {
    process.stdout.write(`super-butler-device-agent ${AGENT_VERSION}\n`);
    return 0;
  }

  const logger = createLogger({
    level: args.logLevel || process.env.BUTLER_LOG_LEVEL || 'info',
    prefix: args.name || 'agent',
  });

  let fileConfig = {};
  if (args.config) {
    try {
      fileConfig = await loadConfig(args.config);
    } catch (err) {
      logger.error(err.message);
      return 2;
    }
  }

  const agent = new Agent({
    hub: args.hub,
    joinCode: args.joinCode,
    name: args.name,
    config: fileConfig,
    stateDir: args.stateDir,
    stateFile: args.stateFile,
    intervalMs: args.intervalMs,
    pollWaitMs: args.pollWaitMs,
    executorType: args.executorType,
    tags: args.tags,
    kind: args.kind,
    platform: args.platform,
    endpoint: args.endpoint,
    dshHome: args.dshHome,
    ollamaHost: args.ollamaHost,
    stopTimeoutMs: args.stopTimeoutMs,
    noDsh: args.noDsh,
    noOllama: args.noOllama,
    logger,
    env: process.env,
    cwd: process.cwd(),
  });

  let shuttingDown = false;
  const handleSignal = (signal) => {
    if (shuttingDown) {
      logger.warn(`再次收到 ${signal}，强制退出`);
      process.exit(130);
    }
    shuttingDown = true;
    logger.info(`收到 ${signal}，正在优雅退出（再按一次可强制退出）…`);
    agent
      .stop({ unregister: true, reason: signal })
      .then(() => process.exit(0))
      .catch((err) => {
        logger.error(`退出时发生错误：${err.message}`);
        process.exit(1);
      });
  };
  const onSigint = () => handleSignal('SIGINT');
  const onSigterm = () => handleSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    logger.info(`BattleStar 设备代理 v${AGENT_VERSION}｜Hub=${agent.hubUrl}`);
    if (args.once) {
      const stats = await agent.runOnce({ waitMs: args.onceWaitMs });
      printStats(stats);
      return 0;
    }
    await agent.start();
    await agent.waitUntilStopped();
    return 0;
  } catch (err) {
    if (err instanceof FatalSetupError) {
      logger.error(err.message);
      return 2;
    }
    logger.error(`启动失败：${err && err.message ? err.message : err}`);
    return 1;
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}

if (require.main === module) {
  main()
    .then((code) => {
      if (code) process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`未捕获错误：${err && err.stack ? err.stack : err}\n`);
      process.exitCode = 1;
    });
}

module.exports = {
  DEFAULTS,
  Agent,
  FatalSetupError,
  parseArgs,
  printHelp,
  main,
  openUrlTarget,
};
