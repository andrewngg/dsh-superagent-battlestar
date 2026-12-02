#!/usr/bin/env node
'use strict';

/**
 * 无头截屏有界化验收（T1–T5，记录执行证据）。
 *
 * 用法：
 *   node scripts/screenshot-acceptance.js                       # 全部跑（T1–T5）
 *   node scripts/screenshot-acceptance.js --hub http://127.0.0.1:7317
 *   node scripts/screenshot-acceptance.js --only T1,T2          # 只跑指定项
 *   node scripts/screenshot-acceptance.js --no-record            # 不写 task-records
 *
 * 证据：tmp/screenshot/acceptance-<时间戳>/（每次截屏输出、stdout/stderr 日志、results.json）
 *       task-records/<日期>/screenshot-bounded-acceptance.md（人读记录，默认写入）
 *
 * 说明：T4 为验证「一个巡检周期内清孤儿」，把巡检阈值压缩为 --interval 3000 --min-age 2000；
 *       生产环境默认是 10 分钟周期 / 5 分钟最小存活（hub/server.js 启动巡检，可用环境变量覆盖）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { spawn, spawnSync } = require('node:child_process');

const {
  PROFILE_PREFIX,
  LOCK_PREFIX,
  EXIT_CODES,
  listChromeProcesses,
  resolveChromePath,
  validateArtifact,
} = require('../hub/lib/screenshot');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI = path.join(REPO_ROOT, 'scripts', 'screenshot.js');
const HUB_STATE = path.join(REPO_ROOT, 'hub', 'data', 'state.json');

function parseArgs(argv) {
  const options = { hub: 'http://127.0.0.1:7317', record: true };
  const parts = argv.slice(2);
  for (let i = 0; i < parts.length; i += 1) {
    const arg = parts[i];
    const next = () => {
      i += 1;
      if (parts[i] === undefined) throw new Error(`${arg} 缺少取值`);
      return parts[i];
    };
    switch (arg) {
      case '--hub':
        options.hub = next();
        break;
      case '--token':
        options.token = next();
        break;
      case '--out-dir':
        options.outDir = next();
        break;
      case '--record-dir':
        options.recordDir = next();
        break;
      case '--only':
        options.only = next().split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
        break;
      case '--no-record':
        options.record = false;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`);
        break;
    }
  }
  return options;
}

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(
    d.getSeconds(),
  )}`;
}

function todayDir() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function readHubToken(explicit) {
  if (explicit) return explicit;
  try {
    const state = JSON.parse(fs.readFileSync(HUB_STATE, 'utf8'));
    if (typeof state.adminToken === 'string' && state.adminToken) return state.adminToken;
  } catch {
    /* ignore */
  }
  return null;
}

/** 枚举「本工具创建的」无头 Chrome（不设最小年龄，用于事后残留检查）。 */
function countOwnHeadlessChrome() {
  const listing = listChromeProcesses();
  if (!listing.ok) return { ok: false, count: -1, processes: [], error: listing.error };
  const processes = listing.processes.filter((proc) => {
    const cmd = String(proc.commandLine || '');
    if (!/--headless/i.test(cmd)) return false;
    return cmd.includes(`\\${PROFILE_PREFIX}`) || cmd.includes(`/${PROFILE_PREFIX}`);
  });
  return { ok: true, count: processes.length, processes };
}

function countOwnHeadlessByProfile(profileFragment) {
  const listing = listChromeProcesses();
  if (!listing.ok) return -1;
  const needle = String(profileFragment).toLowerCase();
  return listing.processes.filter((proc) => String(proc.commandLine || '').toLowerCase().includes(needle)).length;
}

function tempDirs(prefix) {
  try {
    return fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith(prefix))
      .filter((name) => {
        try {
          return fs.statSync(path.join(os.tmpdir(), name)).isDirectory();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

function tempLockFiles() {
  try {
    return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(LOCK_PREFIX));
  } catch {
    return [];
  }
}

function runCli(args, { timeoutMs = 60000 } = {}) {
  const startedAt = Date.now();
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    cwd: REPO_ROOT,
  });
  const elapsedMs = Date.now() - startedAt;
  return {
    startup_ms: elapsedMs,
    exit: res.status,
    timedOut: res.error && res.error.code === 'ETIMEDOUT' ? true : false,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    error: res.error ? res.error.message : null,
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makeStaticPage(dir) {
  const file = path.join(dir, 'static-page.html');
  fs.writeFileSync(
    file,
    `<!doctype html><html><head><meta charset="utf-8"><title>有界截屏验收 T1</title>
<style>body{font:16px/1.6 sans-serif;background:#0b1220;color:#dbeafe;padding:48px}
h1{color:#38bdf8}code{background:#1e293b;padding:2px 6px;border-radius:4px}</style></head>
<body><h1>静态页截屏验收（T1）</h1>
<p>无 SSE、无轮询、无动画；验证 CDP 截图 + 产物校验 + 进程清理。</p>
<p>生成时间戳：<code>${new Date().toISOString()}</code></p></body></html>\n`,
    'utf8',
  );
  return pathToFileURL(file).href;
}

function validateResult(run, outPath, startedAtMs) {
  const artifact = validateArtifact(outPath, startedAtMs);
  return {
    exit: run.exit,
    elapsedMs: run.startup_ms,
    artifact,
    residual: countOwnHeadlessChrome(),
  };
}

// ---------------------------------------------------------------- 各验收项

async function runT1(ctx) {
  const out = path.join(ctx.outDir, 't1-static.png');
  const url = makeStaticPage(ctx.outDir);
  const startedAtMs = Date.now();
  const run = runCli(['--url', url, '--out', out, '--timeout', '20000', '--json']);
  const check = validateResult(run, out, startedAtMs);
  fs.writeFileSync(path.join(ctx.outDir, 't1.stderr.log'), run.stderr, 'utf8');
  writeJson(path.join(ctx.outDir, 't1.result.json'), { run: { ...run, stdout: run.stdout }, check });
  const pass = check.exit === 0 && check.artifact.ok && check.residual.count === 0 && check.elapsedMs <= 20000;
  return {
    id: 'T1',
    title: '正常静态页截屏',
    pass,
    detail: `exit=${check.exit} 耗时=${check.elapsedMs}ms 产物=${check.artifact.bytes || 0} 字节 残留=${check.residual.count}`,
    evidence: 't1.result.json / t1-static.png / t1.stderr.log',
  };
}

async function runT2(ctx) {
  const token = readHubToken(ctx.token);
  if (!token) {
    return { id: 'T2', title: '常开 SSE 页截屏', pass: false, detail: 'hub/data/state.json 中找不到 adminToken', evidence: '-' };
  }
  const url = `${ctx.hub}/?token=${token}#review`;
  const out = path.join(ctx.outDir, 't2-review-sse.png');
  const startedAtMs = Date.now();
  const run = runCli(['--url', url, '--out', out, '--timeout', '20000', '--json']);
  const check = validateResult(run, out, startedAtMs);
  fs.writeFileSync(path.join(ctx.outDir, 't2.stderr.log'), run.stderr, 'utf8');
  // stderr 里有 token，落盘前脱敏。
  fs.writeFileSync(path.join(ctx.outDir, 't2.stderr.log'), run.stderr.replaceAll(token, '***'), 'utf8');
  writeJson(path.join(ctx.outDir, 't2.result.json'), {
    run: { ...run, stdout: run.stdout.replaceAll(token, '***'), stderr: run.stderr.replaceAll(token, '***') },
    check,
  });
  const pass = check.exit === 0 && check.artifact.ok && check.residual.count === 0 && check.elapsedMs <= 20000;
  return {
    id: 'T2',
    title: '常开 SSE 页截屏（真实触发器：每日复盘 #review）',
    pass,
    detail: `exit=${check.exit} 耗时=${check.elapsedMs}ms（上限 20000ms）产物=${check.artifact.bytes || 0} 字节 残留=${check.residual.count}`,
    evidence: 't2.result.json / t2-review-sse.png',
  };
}

async function runT3(ctx) {
  const runs = [];
  let peak = 0;
  const concurrencyOut = path.join(ctx.outDir, 't3-concurrent.png');
  const launch = (out, taskName) =>
    new Promise((resolve) => {
      const startedAt = Date.now();
      const child = spawn(process.execPath, [CLI, '--url', ctx.t1Url, '--out', out, '--json', '--timeout', '20000', ...(taskName ? ['--task-name', taskName] : [])], {
        cwd: REPO_ROOT,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('close', (code) => {
        resolve({ exit: code, elapsedMs: Date.now() - startedAt, stdout, stderr });
      });
    });

  // 4 次串行（各自独立输出）
  for (let i = 1; i <= 4; i += 1) {
    const out = path.join(ctx.outDir, `t3-run-${i}.png`);
    const run = await launch(out);
    const artifact = validateArtifact(out, Date.now() - run.elapsedMs - 5000);
    const residual = countOwnHeadlessChrome().count;
    peak = Math.max(peak, residual);
    runs.push({ i, kind: 'serial', exit: run.exit, elapsedMs: run.elapsedMs, bytes: artifact.bytes || 0, residual });
  }
  // 并发双发（同名任务 + 同一输出）：期望一个成功、一个 SCREENSHOT_BUSY(4)
  const [a, b] = await Promise.all([launch(concurrencyOut), launch(concurrencyOut)]);
  const codes = [a.exit, b.exit].sort((x, y) => x - y);
  const concurrentArtifact = validateArtifact(concurrencyOut, Date.now() - 25000);
  const residualAfter = countOwnHeadlessChrome();
  peak = Math.max(peak, residualAfter.count);
  runs.push({
    i: 'concurrent',
    kind: 'concurrent',
    exits: [a.exit, b.exit],
    elapsedMs: [a.elapsedMs, b.elapsedMs],
    bytes: concurrentArtifact.bytes || 0,
    residual: residualAfter.count,
  });
  fs.writeFileSync(path.join(ctx.outDir, 't3.stderr.log'), `${a.stderr}\n${b.stderr}`, 'utf8');
  writeJson(path.join(ctx.outDir, 't3.results.json'), runs);
  const serialOk = runs.filter((r) => r.kind === 'serial').every((r) => r.exit === 0 && r.bytes > 1024 && r.residual === 0);
  const concurrentOk = codes[0] === EXIT_CODES.OK && codes[1] === EXIT_CODES.BUSY && concurrentArtifact.ok;
  const pass = serialOk && concurrentOk && residualAfter.count === 0 && peak === 0;
  return {
    id: 'T3',
    title: '连续 5 次触发（含并发双发）',
    pass,
    detail: `串行 4 次 exit=[${runs.filter((r) => r.kind === 'serial').map((r) => r.exit).join(',')}]，并发双发 exit=[${codes.join(
      ',',
    )}]（期望含 0 与 ${EXIT_CODES.BUSY}），进程峰值=${peak}，结束时残留=${residualAfter.count}`,
    evidence: 't3.results.json / t3-run-*.png / t3-concurrent.png',
  };
}

async function runT4(ctx) {
  const token = readHubToken(ctx.token);
  const url = token ? `${ctx.hub}/?token=${token}#review` : ctx.t1Url;

  // 起一个缩短阈值的巡检进程（生产默认 10 分钟 / 5 分钟；这里 3s / 2s），
  // 等指定 profile 的 Chrome 消失、且 profile 目录被删除后返回。
  const waitForCleanup = async (profileFragment, profilePath, maxMs = 30000) => {
    const sweeper = spawn(process.execPath, [CLI, '--watch', '--interval', '3000', '--min-age', '2000', '--quiet'], {
      cwd: REPO_ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const startedAt = Date.now();
    let cleanedAt = null;
    let lastRemaining = -1;
    while (Date.now() - startedAt < maxMs) {
      await sleep(300);
      lastRemaining = countOwnHeadlessByProfile(profileFragment);
      if (lastRemaining === 0 && !fs.existsSync(profilePath)) {
        cleanedAt = Date.now();
        break;
      }
    }
    try {
      sweeper.kill();
    } catch {
      /* ignore */
    }
    return {
      startedAt: new Date(startedAt).toISOString(),
      cleanedAt: cleanedAt === null ? null : new Date(cleanedAt).toISOString(),
      elapsedMs: cleanedAt === null ? null : cleanedAt - startedAt,
      remainingChrome: lastRemaining,
      profileStillExists: fs.existsSync(profilePath),
    };
  };

  // ---- A. 真实路径：启动截屏后立即 kill 调用方（不带 /T），观察残留与巡检清理
  const out = path.join(ctx.outDir, 't4-killed-caller.png');
  const cliLogPath = path.join(ctx.outDir, 't4.cli.log');
  const stdoutFd = fs.openSync(cliLogPath, 'a');
  const child = spawn(process.execPath, [CLI, '--url', url, '--out', out, '--json', '--timeout', '20000'], {
    cwd: REPO_ROOT,
    windowsHide: true,
    stdio: ['ignore', stdoutFd, stdoutFd],
  });
  fs.closeSync(stdoutFd);

  let fragment = null;
  for (let i = 0; i < 100; i += 1) {
    await sleep(100);
    const listing = listChromeProcesses();
    const own = (listing.processes || []).filter(
      (proc) =>
        /--headless/i.test(String(proc.commandLine || '')) && String(proc.commandLine || '').includes(PROFILE_PREFIX),
    );
    if (own.length) {
      const match = /--user-data-dir=([^"\s]+)/.exec(own[0].commandLine);
      fragment = match ? path.basename(match[1]) : null;
      break;
    }
    if (child.exitCode !== null) break;
  }
  let partA;
  if (!fragment) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    partA = { ok: false, detail: `未能观察到本次运行的 Chrome 进程（child.exitCode=${child.exitCode}）` };
  } else {
    const callerPid = child.pid;
    try {
      process.kill(callerPid); // 只杀调用方本身，不带 /T
    } catch {
      /* ignore */
    }
    await sleep(2000);
    const survived = countOwnHeadlessByProfile(fragment) > 0;
    const cleanup = await waitForCleanup(fragment, path.join(os.tmpdir(), fragment));
    partA = {
      ok: cleanup.remainingChrome === 0 && !cleanup.profileStillExists && cleanup.cleanedAt !== null && cleanup.elapsedMs <= 30000,
      callerPid,
      profileFragment: fragment,
      orphanSurvivedCallerKill: survived,
      note: survived
        ? '调用方被杀后 Chrome 仍存活（真孤儿），由巡检清理'
        : '调用方被杀时 Chrome 随之退出（Windows 子进程随父进程终止）；本段只验证「无残留」，R6 由 partB 的确定性孤儿验证',
      cleanup,
    };
  }

  // ---- B. 确定性孤儿：用 detached 方式拉起 Chrome 后让发起进程立即退出（模拟"父进程已消失、浏览器仍活着"）
  const chromePath = resolveChromePath(ctx.chromePath);
  const profileDir = path.join(os.tmpdir(), `${PROFILE_PREFIX}${crypto.randomUUID()}`);
  fs.mkdirSync(profileDir, { recursive: true });
  const orphanFragment = path.basename(profileDir);
  const launcher =
    'const {spawn}=require("node:child_process");const p=spawn(process.argv[1],process.argv.slice(2),{detached:true,stdio:"ignore",windowsHide:true});console.log(p.pid);p.unref();';
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--window-size=1440,1100',
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ];
  const launched = spawnSync(process.execPath, ['-e', launcher, chromePath, ...args], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  const orphanBrowserPid = Number(String(launched.stdout || '').trim()) || null;
  let orphanObserved = false;
  for (let i = 0; i < 50; i += 1) {
    await sleep(100);
    if (countOwnHeadlessByProfile(orphanFragment) > 0) {
      orphanObserved = true;
      break;
    }
  }
  const orphanAgeMs = orphanObserved ? 0 : null;
  const cleanupB = orphanObserved
    ? await waitForCleanup(orphanFragment, profileDir)
    : { cleanedAt: null, elapsedMs: null, remainingChrome: -1, profileStillExists: fs.existsSync(profileDir) };
  if (!orphanObserved) removeDirQuietlyForTest(profileDir);
  const partB = {
    ok:
      orphanObserved &&
      orphanBrowserPid !== null &&
      cleanupB.remainingChrome === 0 &&
      !cleanupB.profileStillExists &&
      cleanupB.cleanedAt !== null,
    launcherPid: launched.pid || null,
    orphanBrowserPid,
    profileDir,
    orphanFragment,
    orphanObserved,
    orphanAgeMs,
    cleanup: cleanupB,
  };

  writeJson(path.join(ctx.outDir, 't4.result.json'), {
    partA,
    partB,
    tempResidue: {
      shotDirs: tempDirs(PROFILE_PREFIX),
      locks: tempLockFiles(),
      chrome: countOwnHeadlessChrome().count,
    },
  });
  const pass = partA.ok === true && partB.ok === true;
  return {
    id: 'T4',
    title: '调用方被杀 / 孤儿实例在一个巡检周期内被清理',
    pass,
    detail:
      `A kill 调用方：孤儿存活=${partA.orphanSurvivedCallerKill === true}，清理耗时=${partA.cleanup ? partA.cleanup.elapsedMs : '-'}ms，` +
      `profile 已删=${partA.cleanup ? !partA.cleanup.profileStillExists : '-'}；` +
      `B detached 孤儿：已观察到=${partB.orphanObserved}，清理耗时=${partB.cleanup.elapsedMs}ms，剩余=${partB.cleanup.remainingChrome}，profile 已删=${!partB.cleanup.profileStillExists}`,
    evidence: 't4.result.json / t4.cli.log',
  };
}

function removeDirQuietlyForTest(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* ignore */
  }
}

async function runT5(ctx) {
  // 全部用例结束后：TEMP 下不应有 sb-shot-* / sb-edge-profile 目录，也不应有本工具的锁文件与无头进程。
  await sleep(500);
  const dirs = tempDirs(PROFILE_PREFIX);
  const edgeDirs = tempDirs('sb-edge-profile');
  const locks = tempLockFiles();
  const residual = countOwnHeadlessChrome();
  writeJson(path.join(ctx.outDir, 't5.result.json'), {
    shotDirs: dirs,
    edgeProfileDirs: edgeDirs,
    lockFiles: locks,
    residualCount: residual.count,
    residualPids: residual.processes.map((p) => p.pid),
  });
  const pass = dirs.length === 0 && edgeDirs.length === 0 && locks.length === 0 && residual.count === 0;
  return {
    id: 'T5',
    title: '结束后无遗留目录 / 锁 / 进程',
    pass,
    detail: `sb-shot-* 目录=${dirs.length}，sb-edge-profile=${edgeDirs.length}，锁文件=${locks.length}，残留无头进程=${residual.count}`,
    evidence: 't5.result.json',
  };
}

// ---------------------------------------------------------------- 记录

function renderMarkdown(ctx, results) {
  const lines = [];
  const allPass = results.every((r) => r.pass);
  lines.push('# 无头截屏有界化验收记录（T1–T5）');
  lines.push('');
  lines.push(`- 执行时间：${new Date().toISOString()}（本地 ${todayDir()}）`);
  lines.push(`- 主机：Windows / Node ${process.version}`);
  lines.push(`- Hub：${ctx.hub}`);
  lines.push(`- 结论：${allPass ? '**全部通过**' : '**存在未通过项**'}`);
  lines.push(`- 证据目录：\`${path.relative(REPO_ROOT, ctx.outDir).replace(/\\/g, '/')}\``);
  lines.push('');
  lines.push('| 项 | 说明 | 结果 | 细节 | 证据 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const r of results) {
    lines.push(`| ${r.id} | ${r.title} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.detail.replace(/\|/g, '\\|')} | ${r.evidence} |`);
  }
  lines.push('');
  lines.push('## 机制摘要');
  lines.push('');
  lines.push('- 截屏走 CDP（方案 A）：`--headless=new --remote-debugging-port=0` + `Page.navigate` → `Page.loadEventFired` → 固定 settle → `Page.captureScreenshot`，不使用 `--virtual-time-budget`。');
  lines.push('- 进程内硬超时 20s（到点 `taskkill /PID <pid> /T /F` 整棵进程树，随后按本次唯一 profile 复核残留=0）；CLI 另有 timeout+3s 的外层看门狗兜底。');
  lines.push('- 产物校验：存在 && 大小 > 1KB && mtime 晚于本次启动；失败返回 SCREENSHOT_TIMEOUT / SCREENSHOT_EMPTY。');
  lines.push(`- 每次使用唯一 profile \`%TEMP%\\${PROFILE_PREFIX}<uuid>\`，成功/失败都删除；同名任务用锁文件互斥（${LOCK_PREFIX}<hash>.lock）。`);
  lines.push('- 孤儿巡检只匹配「chrome.exe + --headless + --user-data-dir 前缀 sb-shot- + 启动超过 5 分钟」，不按进程名全局杀。');
  lines.push('');
  return lines.join('\n');
}

function writeRecord(ctx) {
  const dir = ctx.recordDir || path.join(REPO_ROOT, 'task-records', todayDir());
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'screenshot-bounded-acceptance.md');
  fs.writeFileSync(file, renderMarkdown(ctx, ctx.results), 'utf8');
  return file;
}

// ---------------------------------------------------------------- main

async function main() {
  const options = parseArgs(process.argv);
  if (options.help) {
    process.stdout.write(
      '用法：node scripts/screenshot-acceptance.js [--hub URL] [--token TOKEN] [--only T1,T2] [--no-record]\n',
    );
    return 0;
  }
  const outDir = options.outDir
    ? path.resolve(options.outDir)
    : path.join(REPO_ROOT, 'tmp', 'screenshot', `acceptance-${stamp()}`);
  fs.mkdirSync(outDir, { recursive: true });
  const ctx = {
    hub: options.hub,
    token: options.token,
    outDir,
    recordDir: options.recordDir,
    record: options.record,
    results: [],
  };
  ctx.t1Url = makeStaticPage(outDir);

  const selected = new Set(options.only && options.only.length ? options.only : ['T1', 'T2', 'T3', 'T4', 'T5']);
  const runners = [
    ['T1', runT1],
    ['T2', runT2],
    ['T3', runT3],
    ['T4', runT4],
    ['T5', runT5],
  ];
  for (const [id, fn] of runners) {
    if (!selected.has(id)) continue;
    process.stdout.write(`\n=== ${id} ===\n`);
    let result;
    try {
      result = await fn(ctx);
    } catch (err) {
      result = { id, title: id, pass: false, detail: `执行异常：${err && err.message ? err.message : err}`, evidence: '-' };
    }
    result.checkedAt = new Date().toISOString();
    ctx.results.push(result);
    process.stdout.write(`${result.pass ? 'PASS' : 'FAIL'} ${id} ${result.title}\n  ${result.detail}\n`);
  }

  writeJson(path.join(outDir, 'results.json'), {
    startedAt: new Date().toISOString(),
    hub: ctx.hub,
    node: process.version,
    results: ctx.results,
  });
  if (ctx.record) {
    const file = writeRecord(ctx);
    process.stdout.write(`\n记录已写入：${file}\n`);
  } else {
    process.stdout.write(`\n记录未写入（--no-record）；JSON：${path.join(outDir, 'results.json')}\n`);
  }
  const allPass = ctx.results.every((r) => r.pass);
  process.stdout.write(`总结论：${allPass ? 'PASS' : 'FAIL'}\n`);
  return allPass ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error('验收脚本异常：', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
