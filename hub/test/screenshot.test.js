'use strict';

/**
 * 有界无头截屏模块的单元测试：只覆盖纯函数 / 锁 / 巡检谓词（不启动浏览器、不杀真实进程），
 * 真实 CDP 截屏与 T1–T5 验收在 scripts/screenshot-acceptance.js 中执行。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  PROFILE_PREFIX,
  LOCK_PREFIX,
  ERROR_CODES,
  EXIT_CODES,
  CdpConnection,
  acquireTaskLock,
  cleanupStaleLocks,
  createScreenshotLogger,
  exitCodeForErrorCode,
  extractUserDataDir,
  isOwnScreenshotProcess,
  parseWmiDate,
  redactUrl,
  resolveChromePath,
  startScreenshotSweeper,
  sweepOrphans,
  taskLockPath,
  validateArtifact,
} = require('../lib/screenshot');

const tempRoots = [];
function makeTempDir(prefix = 'sb-shot-unit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

// ------------------------------------------------------------ 产物校验（R3）

test('validateArtifact：不存在 / 过小 / 过旧 / 合格', () => {
  const dir = makeTempDir();
  const out = path.join(dir, 'shot.png');
  assert.equal(validateArtifact(out, Date.now()).code, ERROR_CODES.EMPTY);

  fs.writeFileSync(out, Buffer.alloc(100, 1));
  const small = validateArtifact(out, Date.now());
  assert.equal(small.ok, false);
  assert.equal(small.code, ERROR_CODES.EMPTY);
  assert.match(small.reason, /过小/);

  fs.writeFileSync(out, Buffer.alloc(4096, 1));
  const startedAtMs = Date.now();
  const old = new Date(startedAtMs - 60000);
  fs.utimesSync(out, old, old);
  const stale = validateArtifact(out, startedAtMs);
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /修改时间/);

  fs.utimesSync(out, new Date(), new Date());
  const fresh = validateArtifact(out, Date.now() - 1000);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.bytes, 4096);
});

// ------------------------------------------------------------ Chrome 定位（只允许 Chrome）

test('resolveChromePath：显式 Edge 一律拒绝（工单要求只用 Chrome）', () => {
  for (const candidate of [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ]) {
    assert.throws(
      () => resolveChromePath(candidate, {}),
      (err) => err.code === ERROR_CODES.EDGE_REFUSED,
      `应拒绝 ${candidate}`,
    );
  }
});

test('resolveChromePath：显式存在的 Chrome 路径可用；不存在的报告 NO_CHROME', () => {
  const dir = makeTempDir();
  const fake = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fake, 'not a real binary');
  assert.equal(resolveChromePath(fake, {}), path.resolve(fake));
  assert.throws(
    () => resolveChromePath(path.join(dir, 'missing-chrome.exe'), {}),
    (err) => err.code === ERROR_CODES.NO_CHROME,
  );
});

test('resolveChromePath：自动发现的结果绝不会是 Edge', () => {
  try {
    const found = resolveChromePath('', {}); // 传空 env：只用内置候选路径
    assert.ok(!/msedge/i.test(found));
    assert.match(path.basename(found), /^chrome\.exe$/i);
  } catch (err) {
    // 机器上没装 Chrome 时允许 NO_CHROME，但绝不能回退到 Edge。
    assert.equal(err.code, ERROR_CODES.NO_CHROME);
  }
});

// ------------------------------------------------------------ 命令行解析

test('parseWmiDate：DMTF / ISO / 数字 / 非法值', () => {
  const dmtf = parseWmiDate('20261130155253.123456+480');
  assert.ok(dmtf instanceof Date);
  assert.equal(dmtf.getFullYear(), 2026);
  assert.equal(dmtf.getMonth(), 10);
  assert.equal(dmtf.getDate(), 30);
  assert.equal(dmtf.getHours(), 15);

  const iso = parseWmiDate('2026-11-30T08:00:00.500Z');
  assert.equal(iso.toISOString(), '2026-11-30T08:00:00.500Z');

  const num = parseWmiDate(Date.UTC(2026, 0, 2, 3, 4, 5));
  assert.equal(num.toISOString(), '2026-01-02T03:04:05.000Z');

  // PowerShell ConvertTo-Json 的日期格式
  const jsonDate = parseWmiDate('/Date(1796039477174)/');
  assert.ok(jsonDate instanceof Date);
  assert.equal(jsonDate.getTime(), 1796039477174);

  assert.equal(parseWmiDate(''), null);
  assert.equal(parseWmiDate('not-a-date'), null);
  assert.equal(parseWmiDate(null), null);
});

test('extractUserDataDir：= 形式、空格形式、引号形式、缺省', () => {
  assert.equal(
    extractUserDataDir('"C:\\x\\chrome.exe" --headless=new --user-data-dir=C:\\Temp\\sb-shot-abc about:blank'),
    'C:\\Temp\\sb-shot-abc',
  );
  assert.equal(extractUserDataDir('chrome.exe --headless --user-data-dir "C:\\Temp\\sb-shot-q"'), 'C:\\Temp\\sb-shot-q');
  assert.equal(extractUserDataDir("chrome.exe --user-data-dir='C:\\Temp\\sb-shot-s' --headless"), 'C:\\Temp\\sb-shot-s');
  // 整个参数被引号包住且路径含空格（旧正则会被截断成 C:\Users\John）
  assert.equal(
    extractUserDataDir('"C:\\x\\chrome.exe" "--user-data-dir=C:\\Users\\John Doe\\AppData\\Local\\Temp\\sb-shot-z" --headless'),
    'C:\\Users\\John Doe\\AppData\\Local\\Temp\\sb-shot-z',
  );
  assert.equal(extractUserDataDir('chrome.exe --headless about:blank'), null);
  assert.equal(extractUserDataDir(''), null);
  assert.equal(extractUserDataDir(null), null);
});

// ------------------------------------------------------------ 孤儿谓词（R6）

function makeProc(overrides = {}) {
  return {
    pid: 4242,
    parentPid: 0,
    commandLine: `chrome.exe --headless=new --user-data-dir=${path.join(os.tmpdir(), `${PROFILE_PREFIX}test-1`)} about:blank`,
    creationDate: '20260101000000.000000+480',
    ...overrides,
  };
}

test('isOwnScreenshotProcess：只认本工具创建的陈旧无头实例', () => {
  const now = Date.now();
  const base = { now, minAgeMs: 60000, tempDir: os.tmpdir() };
  assert.equal(isOwnScreenshotProcess(makeProc(), base), true);

  // 用户正常浏览器：没有 --headless
  assert.equal(isOwnScreenshotProcess(makeProc({ commandLine: 'chrome.exe --user-data-dir=C:\\Users\\a\\AppData' }), base), false);
  // 前缀不符（旧单例 profile）
  assert.equal(
    isOwnScreenshotProcess(
      makeProc({ commandLine: `chrome.exe --headless --user-data-dir=${path.join(os.tmpdir(), 'sb-edge-profile')}` }),
      base,
    ),
    false,
  );
  // profile 不在系统临时目录下
  assert.equal(
    isOwnScreenshotProcess(
      makeProc({ commandLine: `chrome.exe --headless --user-data-dir=${path.join('C:\\Users\\a', `${PROFILE_PREFIX}x`)}` }),
      base,
    ),
    false,
  );
  // 存活时间不足 5 分钟 → 不认定为孤儿
  assert.equal(isOwnScreenshotProcess(makeProc({ creationDate: new Date(now).toISOString() }), base), false);
  // 无创建时间 → 不猜测
  assert.equal(isOwnScreenshotProcess(makeProc({ creationDate: null }), base), false);
});

// ------------------------------------------------------------ 单实例锁（R5）

test('acquireTaskLock：同名互斥、释放后可重入', () => {
  const dir = makeTempDir();
  const first = acquireTaskLock('task-a', { dir, pid: process.pid });
  assert.equal(first.ok, true);
  assert.ok(fs.existsSync(first.lockPath));
  assert.equal(path.basename(first.lockPath).startsWith(LOCK_PREFIX), true);

  const second = acquireTaskLock('task-a', { dir, pid: 123456 });
  assert.equal(second.ok, false);
  assert.equal(second.errorCode, ERROR_CODES.BUSY);
  assert.equal(second.holder.pid, process.pid);

  first.release();
  assert.equal(fs.existsSync(first.lockPath), false);
  const third = acquireTaskLock('task-a', { dir, pid: process.pid });
  assert.equal(third.ok, true);
  third.release();
});

test('acquireTaskLock：持有者已退出 / 超时的陈旧锁可接管', () => {
  const dir = makeTempDir();
  const lockPath = taskLockPath('task-b', { dir });
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  // 持有者 pid 0 视为已退出
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 0, startedAt: new Date().toISOString(), taskKey: 'task-b' }));
  const takeover = acquireTaskLock('task-b', { dir, pid: process.pid });
  assert.equal(takeover.ok, true);
  takeover.release();

  // 超时锁（默认 staleMs 10 分钟）同样可接管
  const oldStarted = new Date(Date.now() - 11 * 60 * 1000).toISOString();
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: oldStarted, taskKey: 'task-b' }));
  const byAge = acquireTaskLock('task-b', { dir, pid: process.pid });
  assert.equal(byAge.ok, true);
  byAge.release();
});

test('cleanupStaleLocks：只清陈旧锁，不动存活持有者的锁', () => {
  const dir = makeTempDir();
  const live = acquireTaskLock('live-task', { dir, pid: process.pid });
  const stalePath = taskLockPath('dead-task', { dir });
  fs.writeFileSync(stalePath, JSON.stringify({ pid: 0, startedAt: new Date().toISOString() }));
  const result = cleanupStaleLocks({ dir });
  assert.equal(result.removed, 1);
  assert.equal(fs.existsSync(stalePath), false);
  assert.equal(fs.existsSync(live.lockPath), true);
  live.release();
});

// ------------------------------------------------------------ 巡检（R6，注入进程列表）

const OLD_WMI = '20200101000000.000000+480';
const FRESH_ISO = () => new Date().toISOString();

function fakeProcesses(tempDir) {
  const badProfile = path.join(tempDir, `${PROFILE_PREFIX}orphan-1`);
  const youngProfile = path.join(tempDir, `${PROFILE_PREFIX}young-1`);
  const userProfile = path.join('C:\\Users\\someone\\AppData\\Local\\Google\\Chrome\\User Data');
  return {
    ok: true,
    processes: [
      {
        pid: 9001,
        parentPid: 1,
        commandLine: `"C:\\chrome.exe" --headless=new --user-data-dir=${badProfile} about:blank`,
        creationDate: OLD_WMI,
      },
      {
        pid: 9002,
        parentPid: 1,
        commandLine: `"C:\\chrome.exe" --headless=new --user-data-dir=${youngProfile} about:blank`,
        creationDate: FRESH_ISO(),
      },
      { pid: 9003, parentPid: 1, commandLine: 'chrome.exe --user-data-dir="C:\\Users\\x\\Chrome"', creationDate: OLD_WMI },
      {
        pid: 9004,
        parentPid: 1,
        commandLine: `msedge.exe --headless --user-data-dir=${path.join(tempDir, 'sb-edge-profile')}`,
        creationDate: OLD_WMI,
      },
      {
        pid: 9005,
        parentPid: 1,
        commandLine: `chrome.exe --headless --user-data-dir=${userProfile}`,
        creationDate: OLD_WMI,
      },
    ],
  };
}

test('sweepOrphans：dryRun 只报告，不终止进程', async () => {
  const dir = makeTempDir();
  const killed = [];
  const logs = [];
  const result = await sweepOrphans({
    dryRun: true,
    tempDir: dir,
    minAgeMs: 60000,
    listProcesses: () => fakeProcesses(dir),
    killTree: (pid) => {
      killed.push(pid);
      return { ok: true };
    },
    log: (level, message) => logs.push(`${level}:${message}`),
  });
  assert.equal(result.scanned, 5);
  assert.deepEqual(
    result.matched.map((item) => item.pid),
    [9001],
  );
  assert.deepEqual(killed, []);
  assert.equal(result.killed.length, 0);
  assert.equal(result.ok, true);
});

test('sweepOrphans：只终止命中实例并清理其 profile / 陈旧锁', async () => {
  const dir = makeTempDir();
  const profile = path.join(dir, `${PROFILE_PREFIX}orphan-1`);
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'lockfile'), 'x');
  const staleLock = taskLockPath('ghost', { dir });
  fs.writeFileSync(staleLock, JSON.stringify({ pid: 0, startedAt: new Date().toISOString() }));
  const killed = [];
  const result = await sweepOrphans({
    tempDir: dir,
    minAgeMs: 60000,
    listProcesses: () => fakeProcesses(dir),
    killTree: (pid) => {
      killed.push(pid);
      return { ok: true };
    },
    log: () => {},
  });
  assert.deepEqual(killed, [9001]);
  assert.equal(result.profilesRemoved, 1);
  assert.equal(fs.existsSync(profile), false);
  assert.equal(result.locksRemoved, 1);
  assert.equal(fs.existsSync(staleLock), false);
  assert.equal(result.errors.length, 0);
});

test('sweepOrphans：进程枚举失败时不误杀并报错', async () => {
  const result = await sweepOrphans({
    listProcesses: () => ({ ok: false, error: 'powershell 不可用', processes: [] }),
    log: () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.errors[0], 'powershell 不可用');
  assert.deepEqual(result.killed, []);
});

test('sweepOrphans：没有任何进程使用的陈旧 profile 目录也会被清理（覆盖调用方被 kill 的残留）', async () => {
  const dir = makeTempDir();
  const leftover = path.join(dir, `${PROFILE_PREFIX}leftover-1`);
  fs.mkdirSync(leftover, { recursive: true });
  fs.writeFileSync(path.join(leftover, 'data'), 'x');
  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(leftover, old, old);
  const result = await sweepOrphans({
    tempDir: dir,
    minAgeMs: 60000,
    listProcesses: () => ({ ok: true, processes: [] }),
    log: () => {},
  });
  assert.equal(result.staleDirsRemoved, 1);
  assert.equal(fs.existsSync(leftover), false);
  assert.equal(result.errors.length, 0);
});

test('startScreenshotSweeper：立即扫描 + 周期扫描 + stop 释放', async () => {
  const dir = makeTempDir();
  let scanCount = 0;
  const sweeper = startScreenshotSweeper({
    intervalMs: 1000,
    minAgeMs: 60000,
    tempDir: dir,
    listProcesses: () => {
      scanCount += 1;
      return { ok: true, processes: [] };
    },
    log: () => {},
  });
  await sweeper.sweep(); // runNow 也可能已经扫过；这里再显式扫一次
  const afterFirst = scanCount;
  assert.ok(afterFirst >= 1);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.ok(scanCount > afterFirst, '周期定时器应触发第二次扫描');
  sweeper.stop();
});

// ------------------------------------------------------------ 其他纯函数

test('redactUrl：token 等敏感参数脱敏', () => {
  assert.equal(
    redactUrl('http://127.0.0.1:7317/?token=abcdef#review'),
    'http://127.0.0.1:7317/?token=***#review',
  );
  assert.equal(redactUrl('http://x/y?token=a&foo=1'), 'http://x/y?token=***&foo=1');
  assert.equal(redactUrl('http://x/y?foo=1'), 'http://x/y?foo=1');
  assert.equal(redactUrl('not a url token=secret'), 'not a url token=***');
  assert.equal(redactUrl(''), '');
});

test('taskLockPath：同一任务稳定、不同任务不同、落在指定目录', () => {
  const dir = makeTempDir();
  const a = taskLockPath('task-x', { dir });
  const b = taskLockPath('task-x', { dir });
  const c = taskLockPath('task-y', { dir });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(path.dirname(a), path.resolve(dir));
  assert.match(path.basename(a), new RegExp(`^${LOCK_PREFIX}[0-9a-f]{12}\\.lock$`));
});

test('exitCodeForErrorCode：错误码到 CLI 退出码的映射', () => {
  assert.equal(exitCodeForErrorCode(ERROR_CODES.TIMEOUT), EXIT_CODES.TIMEOUT);
  assert.equal(exitCodeForErrorCode(ERROR_CODES.EMPTY), EXIT_CODES.EMPTY);
  assert.equal(exitCodeForErrorCode(ERROR_CODES.BUSY), EXIT_CODES.BUSY);
  assert.equal(exitCodeForErrorCode(ERROR_CODES.NO_CHROME), EXIT_CODES.NO_CHROME);
  assert.equal(exitCodeForErrorCode(ERROR_CODES.EDGE_REFUSED), EXIT_CODES.EDGE_REFUSED);
  assert.equal(exitCodeForErrorCode(ERROR_CODES.CLEANUP_FAILED), EXIT_CODES.CLEANUP);
  assert.equal(exitCodeForErrorCode(null), EXIT_CODES.INTERNAL);
});

test('createScreenshotLogger：文件永远写，silent 只静默 mirror（R7）', () => {
  const dir = makeTempDir();
  const logger = createScreenshotLogger({ logDir: dir });
  logger.log('info', '单元测试日志', { a: 1 });
  const file = path.join(dir, path.basename(logger.file));
  assert.ok(fs.existsSync(file));
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /INFO 单元测试日志 \{"a":1\}/);

  let mirrored = 0;
  const silent = createScreenshotLogger({
    logDir: dir,
    silent: true,
    mirror: () => {
      mirrored += 1;
    },
  });
  silent.log('error', '静默也要落盘');
  assert.equal(mirrored, 0, 'silent 时不应调用 mirror');
  assert.equal(fs.readFileSync(file, 'utf8').includes('静默也要落盘'), true, '--quiet 不能关掉磁盘日志');
});

test('CdpConnection.connect：连不上时按超时/失败拒绝', async () => {
  await assert.rejects(
    CdpConnection.connect('ws://127.0.0.1:1/devtools/browser/none', { timeoutMs: 800 }),
    (err) => typeof err.message === 'string' && err.message.length > 0,
  );
});
