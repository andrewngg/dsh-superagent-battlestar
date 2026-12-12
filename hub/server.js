#!/usr/bin/env node
'use strict';

/**
 * BattleStar Hub 启动入口（零依赖）。
 *
 * 用法：
 *   node hub/server.js [--port 7317] [--host 0.0.0.0] [--data-dir hub/data]
 *
 * 环境变量：
 *   BUTLER_ADMIN_TOKEN  固定管理员令牌（缺省自动生成并持久化）
 *   BUTLER_JOIN_CODE    固定设备加入码（缺省自动生成并持久化）
 *   BUTLER_HOST / BUTLER_PORT / BUTLER_DATA_DIR / BUTLER_TTL_MS 同命令行参数（命令行优先）
 *   BUTLER_QUEUED_TTL_MS     排队超时时间（毫秒，默认 6h，0=关闭自动失效）
 *   BUTLER_REDISPATCH_BUDGET 设备上线/腾槽时单次最多补派的排队任务数（默认 2）
 *   BUTLER_SCREENSHOT_SWEEP_MS       无头截屏孤儿巡检周期（默认 600000=10 分钟，0=关闭）
 *   BUTLER_SCREENSHOT_ORPHAN_MIN_AGE_MS 认定孤儿的最小存活时间（默认 300000=5 分钟）
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createHub, startHub, Hub } = require('./lib/hub');
const { acquireHubLock, releaseHubLock } = require('./lib/hub-lock');
const { loadEnvFiles } = require('./lib/env-file');
const { startScreenshotSweeper } = require('./lib/screenshot');

/** 无头截屏孤儿巡检默认周期（10 分钟）。 */
const SCREENSHOT_SWEEP_DEFAULT_MS = 10 * 60 * 1000;

// 可选：加载仓库根目录 / hub/ 下的 .env（已存在的环境变量优先，不覆盖系统环境）。
// 用于把 DEEPSEEK_API_KEY、BRAINSTORM_MODEL 等模型配置放在本地文件中；.env 已被 .gitignore 忽略。
const envLoad = loadEnvFiles([
  path.join(__dirname, '..', '.env'),
  path.join(__dirname, '.env'),
]);
if (require.main === module) {
  const loadedEnvKeys = envLoad.flatMap((item) => item.applied);
  if (loadedEnvKeys.length) {
    // 只打印键名，避免密钥进入终端/日志。
    console.log(`[hub] 已从 .env 加载配置：${loadedEnvKeys.join(', ')}（值不打印）`);
  }
}

function readPackageVersion() {
  try {
    // eslint-disable-next-line global-require
    const pkg = require('../package.json');
    return typeof pkg.version === 'string' ? pkg.version : '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(0, eq) : arg;
    const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const takeValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      i += 1;
      return i < argv.length ? String(argv[i]) : undefined;
    };
    switch (key) {
      case '--port':
      case '-p':
        options.port = Number(takeValue());
        break;
      case '--host':
        options.host = takeValue();
        break;
      case '--data-dir':
        options.dataDir = takeValue();
        break;
      case '--web-dir':
        options.webDir = takeValue();
        break;
      case '--admin-token':
        options.adminToken = takeValue();
        break;
      case '--join-code':
        options.joinCode = takeValue();
        break;
      case '--ttl-ms':
        options.ttlMs = Number(takeValue());
        break;
      case '--heartbeat-interval-ms':
        options.heartbeatIntervalMs = Number(takeValue());
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--version':
      case '-v':
        options.showVersion = true;
        break;
      default:
        if (key.startsWith('-')) options.unknown = key;
        break;
    }
  }
  return options;
}

function printHelp(version) {
  const lines = [
    `BattleStar Hub v${version}`,
    '',
    '用法：node hub/server.js [选项]',
    '',
    '  --port <端口>        监听端口，默认 7317（0 表示随机端口）',
    '  --host <地址>        监听地址，默认 0.0.0.0',
    '  --data-dir <目录>    状态目录，默认 hub/data（state.json）',
    '  --web-dir <目录>     静态前端目录，默认 hub/web',
    '  --admin-token <值>   固定管理员令牌（也可用 BUTLER_ADMIN_TOKEN）',
    '  --join-code <值>     固定设备加入码（也可用 BUTLER_JOIN_CODE）',
    '  --ttl-ms <毫秒>      设备离线判定 TTL，默认 30000（也可用 BUTLER_TTL_MS）',
    '  --heartbeat-interval-ms <毫秒>  设备心跳间隔，默认取系统设置（30 秒），可强制覆盖',
    '  -h, --help           显示帮助',
    '  -v, --version        显示版本',
  ];
  console.log(lines.join('\n'));
}

function printStartup(hub, version) {
  const token = encodeURIComponent(hub.adminToken);
  const lan = hub.lanUrl;
  const lines = [
    '',
    `  BattleStar Hub v${version}`,
    `  监听地址    ${hub.host}:${hub.port}`,
    `  管理员令牌  ${hub.adminToken}`,
    `  加入码      ${hub.joinCode}`,
    `  手机控制台  ${lan}/m?token=${token}`,
    `  本机控制台  http://127.0.0.1:${hub.port}/?token=${token}`,
    `  数据目录    ${hub.dataDir}`,
    `  任务记录    ${hub.recordDir}（index.md + <日期>/<taskId>.md）`,
    `  长期目标    ${hub.goals.size} 个（每 ${Math.round(hub.goalTickMs / 1000)}s 扫描，POST /api/goals）`,
    `  自重启      ${typeof hub.restartHandler === 'function' ? '已启用（POST /api/system/restart）' : '未启用'}`,
  ];
  if (process.env.BUTLER_RESTART === '1') {
    lines.push(`  重启来源    ${process.env.BUTLER_RESTART_REASON || 'self-restart'}（已按自重启语义恢复任务）`);
  }
  if (!fs.existsSync(path.join(hub.webDir, 'index.html'))) {
    lines.push('  提示        hub/web 静态前端尚未就绪，/ 与 /m 暂返回 404（API 不受影响）');
  }
  lines.push('  按 Ctrl+C 停止', '');
  console.log(lines.join('\n'));
}

/** 自重启时旧进程可能还没释放端口：带重试地监听，避免 successor 刚启动就 EADDRINUSE。 */
async function startHubWithRetry(options, { attempts = 40, delayMs = 500 } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await startHub(options);
    } catch (err) {
      lastError = err;
      if (!err || err.code !== 'EADDRINUSE') throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

/**
 * 自重启：拉起一个脱离当前进程的新 Hub，然后优雅关闭当前进程。
 * 新进程带 BUTLER_RESTART=1，Hub 初始化时会把“运行中”的任务自动重新排队。
 */
function relaunchHub(hub, reason) {
  const args = process.argv.slice(1);
  const env = {
    ...process.env,
    BUTLER_RESTART: '1',
    BUTLER_RESTART_REASON: String(reason || 'manual').slice(0, 120),
  };
  console.log(`[hub] 自重启（${reason || 'manual'}）：正在拉起新进程…`);
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env,
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  child.on('error', (err) => console.error('[hub] 自重启子进程错误：', err));
  if (child.unref) child.unref();
  return hub.close().then(() => process.exit(0));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const version = readPackageVersion();

  if (options.help) {
    printHelp(version);
    return;
  }
  if (options.showVersion) {
    console.log(version);
    return;
  }
  if (options.unknown) {
    console.error(`[hub] 未知参数：${options.unknown}（用 --help 查看用法）`);
    process.exitCode = 1;
    return;
  }

  const port = Number.isFinite(options.port)
    ? options.port
    : Number(process.env.BUTLER_PORT || process.env.PORT || 7317);
  const host = options.host || process.env.BUTLER_HOST || '0.0.0.0';
  const dataDir = options.dataDir || process.env.BUTLER_DATA_DIR || path.join(__dirname, 'data');
  const webDir = options.webDir || path.join(__dirname, 'web');

  const isSelfRestart = process.env.BUTLER_RESTART === '1';

  // 数据目录单实例锁：禁止两个 Hub 同时写同一个 state.json（状态互覆会让任务看起来“卡住”）。
  // 自重启允许接管锁：旧进程正在退出，新进程需要无缝接替。
  const lockDataDir = dataDir;
  try {
    acquireHubLock(
      lockDataDir,
      { port, host, version, cwd: process.cwd(), restart: isSelfRestart },
      { force: isSelfRestart }
    );
  } catch (err) {
    if (err && err.code === 'HUB_LOCK_HELD') {
      console.error(`[hub] ${err.message}`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
  process.on('exit', () => releaseHubLock(lockDataDir));

  const envInt = (name) => {
    if (process.env[name] === undefined || process.env[name] === '') return undefined;
    const value = Number(process.env[name]);
    return Number.isFinite(value) ? value : undefined;
  };
  let hub;
  const hubOptions = {
    port,
    host,
    dataDir,
    webDir,
    version,
    adminToken: options.adminToken || process.env.BUTLER_ADMIN_TOKEN,
    joinCode: options.joinCode || process.env.BUTLER_JOIN_CODE,
    ttlMs: options.ttlMs || Number(process.env.BUTLER_TTL_MS) || undefined,
    // 设备心跳间隔：默认跟随系统设置（settings.json 的 heartbeatIntervalMs，默认 30000）。
    heartbeatIntervalMs: options.heartbeatIntervalMs || envInt('BUTLER_HEARTBEAT_INTERVAL_MS'),
    restartDelayMs: Number(process.env.BUTLER_RESTART_DELAY_MS) || undefined,
    // 长期目标调度扫描间隔（默认 30s；测试/调试可用 BUTLER_GOAL_TICK_MS 覆盖）。
    goalTickMs: Number(process.env.BUTLER_GOAL_TICK_MS) || undefined,
    // 队列治理：排队超过 queuedTtlMs 仍无设备可派 → 自动 failed（0=关闭）；设备上线/腾槽时每次最多补派 redispatchBudget 条。
    queuedTtlMs: envInt('BUTLER_QUEUED_TTL_MS'),
    redispatchBudget: envInt('BUTLER_REDISPATCH_BUDGET'),
    // 僵尸任务对账：设备自报空闲超过该宽限期仍无进度 → 判定执行丢失并重排（默认 90s）。
    taskLostGraceMs: envInt('BUTLER_TASK_LOST_GRACE_MS'),
    gracefulRestart: isSelfRestart,
    restartHandler: (reason) => relaunchHub(hub, reason),
    recordDir: process.env.BUTLER_RECORD_DIR || path.join(__dirname, '..', 'task-records'),
    // 规则文件不存在时启用内置编码流水线（BUTLER_ROUTING_DEFAULTS=0 关闭）。
    defaultRoutingRules: process.env.BUTLER_ROUTING_DEFAULTS !== '0',
  };
  try {
    hub = isSelfRestart ? await startHubWithRetry(hubOptions) : await startHub(hubOptions);
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`[hub] 端口 ${port} 已被占用，请换一个端口（--port）或停止占用进程。`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  printStartup(hub, version);

  // R6 孤儿巡检：服务启动时立即扫一次，之后每 10 分钟一次。
  // 只清理「本工具创建」的无头 Chrome（--headless + --user-data-dir 前缀 sb-shot- 且启动超过 5 分钟），
  // 绝不按进程名全局杀。BUTLER_SCREENSHOT_SWEEP_MS=0 可关闭（测试环境用）。
  const screenshotSweepMs = envInt('BUTLER_SCREENSHOT_SWEEP_MS');
  let screenshotSweeper = null;
  if (screenshotSweepMs !== 0) {
    screenshotSweeper = startScreenshotSweeper({
      intervalMs: screenshotSweepMs === undefined ? SCREENSHOT_SWEEP_DEFAULT_MS : screenshotSweepMs,
      minAgeMs: envInt('BUTLER_SCREENSHOT_ORPHAN_MIN_AGE_MS'),
      logDir: path.join(__dirname, '..', 'tmp', 'screenshot'),
      mirror: (level, message) => hub.log(level === 'debug' ? 'info' : level, `截图巡检：${message}`),
    });
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[hub] 收到 ${signal}，正在优雅关闭…`);
    if (screenshotSweeper) {
      screenshotSweeper.stop();
      screenshotSweeper = null;
    }
    try {
      await hub.close();
      console.log('[hub] 已停止。');
      releaseHubLock(lockDataDir);
      process.exit(0);
    } catch (err) {
      console.error('[hub] 关闭时出错：', err);
      releaseHubLock(lockDataDir);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    console.error('[hub] 未处理的 Promise 拒绝：', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('[hub] 未捕获异常：', err);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[hub] 启动失败：', err);
    process.exit(1);
  });
}

module.exports = { createHub, startHub, Hub, readPackageVersion, parseArgs };
