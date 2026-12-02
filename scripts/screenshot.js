#!/usr/bin/env node
'use strict';

/**
 * 有界无头截屏 CLI（方案 A：CDP 控制 Chrome）。
 *
 * 用法示例：
 *   node scripts/screenshot.js --url "http://127.0.0.1:7317/?token=xxx#review" --out tmp/review.png
 *   node scripts/screenshot.js --url file:///C:/tmp/page.html --out tmp/page.png --timeout 20000 --json
 *   node scripts/screenshot.js --sweep                 # 立即执行一次孤儿巡检（10 分钟周期由 hub 负责）
 *   node scripts/screenshot.js --watch --interval 3000 --min-age 2000   # 验收用：缩短阈值持续巡检
 *
 * 退出码：0 成功 / 2 超时 / 3 产物不合格 / 4 同名任务忙碌 / 5 启动或导航失败 /
 *        6 未找到 Chrome / 7 拒绝使用 Edge / 8 清理失败 / 1 其他错误。
 */

const path = require('node:path');

const {
  captureScreenshot,
  sweepOrphans,
  startScreenshotSweeper,
  abortActiveCaptures,
  ERROR_CODES,
  EXIT_CODES,
  exitCodeForErrorCode,
} = require('../hub/lib/screenshot');

const HELP = `有界无头截屏（Chrome / CDP，零依赖）

用法:
  node scripts/screenshot.js --url <地址> --out <png 路径> [选项]
  node scripts/screenshot.js --sweep [--dry-run]                 # 孤儿巡检一次
  node scripts/screenshot.js --watch [--interval 毫秒] [--min-age 毫秒]  # 持续巡检

截屏选项:
  --url <地址>           要截图的页面（必填）
  --out <路径>           输出 PNG（必填，默认相对当前目录）
  --width <像素>         视口宽，默认 1440
  --height <像素>        视口高，默认 1100
  --timeout <毫秒>       整体硬上限，默认 20000（允许 5000–120000，含进程清理时间）
  --settle <毫秒>        loadEvent 之后固定等待，默认 1500（不等"网络空闲"，常开 SSE 也不影响）
  --task-name <名字>     单实例锁名，默认取输出路径的绝对路径
  --chrome <路径>        显式指定 Chrome（Edge 会被拒绝）
  --sweep-first          截图前先做一次孤儿巡检
  --keep-profile         调试用：保留临时 profile 目录
  --json                 向 stdout 输出结构化结果
  --quiet                不向 stderr 打印过程日志

巡检选项:
  --sweep                执行一次孤儿巡检后退出
  --watch                周期巡检（默认每 10 分钟，--interval 可调）；Ctrl+C 结束
  --interval <毫秒>      巡检周期，默认 600000
  --min-age <毫秒>       认定孤儿的最小存活时间，默认 300000
  --dry-run              只报告不终止

退出码: 0 成功 2 超时 3 产物不合格 4 忙碌 5 启动/导航失败 6 无 Chrome 7 拒绝 Edge 8 清理失败 1 其他
`;

function parseArgs(argv) {
  const options = { json: false, quiet: false, sweep: false, watch: false, dryRun: false, sweepFirst: false, keepProfile: false };
  const parts = argv.slice(2);
  for (let i = 0; i < parts.length; i += 1) {
    const arg = parts[i];
    const takeValue = () => {
      const next = parts[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return next;
    };
    switch (arg) {
      case '--url':
        options.url = takeValue();
        break;
      case '--out':
        options.out = takeValue();
        break;
      case '--width':
        options.width = Number(takeValue());
        break;
      case '--height':
        options.height = Number(takeValue());
        break;
      case '--timeout':
        options.timeoutMs = Number(takeValue());
        break;
      case '--settle':
        options.settleMs = Number(takeValue());
        break;
      case '--task-name':
        options.taskName = takeValue();
        break;
      case '--chrome':
        options.chromePath = takeValue();
        break;
      case '--interval':
        options.intervalMs = Number(takeValue());
        break;
      case '--min-age':
        options.minAgeMs = Number(takeValue());
        break;
      case '--log-dir':
        options.logDir = takeValue();
        break;
      case '--sweep':
        options.sweep = true;
        break;
      case '--watch':
        options.watch = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--sweep-first':
        options.sweepFirst = true;
        break;
      case '--keep-profile':
        options.keepProfile = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--quiet':
        options.quiet = true;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      default:
        if (arg.startsWith('--')) throw new Error(`未知参数：${arg}`);
        break;
    }
  }
  return options;
}

function printHuman(result) {
  const lines = [];
  lines.push(
    result.ok
      ? `✔ 截屏成功：${result.out}（${result.bytes} 字节，耗时 ${result.durationMs}ms）`
      : `✖ 截屏失败：${result.errorCode} ${result.error}（耗时 ${result.durationMs}ms）`,
  );
  lines.push(`  url: ${result.url}`);
  lines.push(`  chrome: ${result.chrome || '-'}  browserPid: ${result.browserPid || '-'}  nodePid: ${result.nodePid}`);
  lines.push(`  校验: ${result.validation ? (result.validation.ok ? '通过' : `失败 ${result.validation.reason}`) : '未执行'}`);
  if (result.cleanup) {
    lines.push(
      `  清理: 浏览器已退出=${result.cleanup.browserExited} 残留 pid=${(result.cleanup.residualPids || []).join(',') || '无'} profile 已删除=${result.cleanup.profileDirRemoved}`,
    );
  }
  lines.push(`  日志: ${result.logPath}`);
  return lines.join('\n');
}

function printSweep(result) {
  const lines = [];
  lines.push(
    `孤儿巡检：扫描 ${result.scanned} 个 chrome 进程，命中 ${result.matched.length}，终止 ${result.killed.length}，` +
      `残留 ${result.remaining.length}，删除 profile ${result.profilesRemoved}，清理陈旧锁 ${result.locksRemoved}`,
  );
  for (const item of result.matched) lines.push(`  - pid ${item.pid}（启动于 ${item.created}）profile=${item.profile}`);
  for (const err of result.errors) lines.push(`  ! ${err}`);
  return lines.join('\n');
}

async function main() {
  const options = parseArgs(process.argv);
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }

  if (options.watch) {
    const sweeper = startScreenshotSweeper({
      intervalMs: options.intervalMs,
      minAgeMs: options.minAgeMs,
      logDir: options.logDir,
      dryRun: options.dryRun,
      mirror: (level, message) => {
        if (!options.quiet) process.stderr.write(`[${level}] ${message}\n`);
      },
    });
    // startScreenshotSweeper 的定时器是 unref 的（hub 内不阻塞退出），CLI 单独运行时需要自己保活。
    const keepAlive = setInterval(() => {}, 60 * 1000);
    await new Promise((resolve) => {
      process.on('SIGINT', resolve);
      process.on('SIGTERM', resolve);
    });
    clearInterval(keepAlive);
    sweeper.stop();
    return 0;
  }

  if (options.sweep) {
    const result = await sweepOrphans({ minAgeMs: options.minAgeMs, dryRun: options.dryRun, logDir: options.logDir });
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(`${printSweep(result)}\n`);
    return result.ok ? 0 : 1;
  }

  if (!options.url || !options.out) {
    process.stderr.write(HELP);
    return 1;
  }

  // 相对输出路径按当前工作目录解析，避免误写到模块目录。
  const out = path.isAbsolute(options.out) ? options.out : path.resolve(process.cwd(), options.out);
  // R1 进程外看门狗：模块内部已有硬超时；这里再做一层兜底，
  // 防止 finally 里清理本身（PowerShell/taskkill）耗时过长导致调用方几十秒拿不到返回。
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;
  const watchdog = setTimeout(() => {
    const handled = abortActiveCaptures();
    process.stderr.write(
      `截屏外层看门狗：${timeoutMs + 3000}ms 内未完成，已强制清理 ${handled.length} 个浏览器进程并退出\n`,
    );
    process.exit(EXIT_CODES.TIMEOUT);
  }, timeoutMs + 3000);
  let result;
  try {
    result = await captureScreenshot({
      url: options.url,
      out,
      width: options.width,
      height: options.height,
      timeoutMs,
      settleMs: options.settleMs,
      taskName: options.taskName,
      chromePath: options.chromePath,
      sweepFirst: options.sweepFirst,
      keepProfile: options.keepProfile,
      logDir: options.logDir,
      mirror: options.quiet
        ? undefined
        : (level, message, extra) => {
            const suffix = extra ? ` ${JSON.stringify(extra)}` : '';
            process.stderr.write(`[${level}] ${message}${suffix}\n`);
          },
    });
  } finally {
    clearTimeout(watchdog);
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stderr.write(`${printHuman(result)}\n`);
  }
  return result.ok ? 0 : exitCodeForErrorCode(result.errorCode);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`截屏 CLI 异常：${err && err.stack ? err.stack : err}\n`);
    process.exitCode = err && err.code ? exitCodeForErrorCode(err.code) : exitCodeForErrorCode(ERROR_CODES.INTERNAL);
  });
