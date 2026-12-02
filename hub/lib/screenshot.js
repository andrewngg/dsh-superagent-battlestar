'use strict';

/**
 * 无头 Chrome 有界截屏（零依赖，Windows）。
 *
 * 设计目标（对应工单 R1–R7）：
 *   R1 外部硬超时：不依赖 `--virtual-time-budget` 退出；到点由调用方 taskkill /T /F 整棵树。
 *   R2 进程树清理：无论成功/失败/超时/调用方被杀，finally 里无条件清理并复核残留为 0。
 *   R3 产物校验：文件存在、大小 > 1KB、mtime 晚于本次启动；否则返回明确错误码。
 *   R4 profile 隔离：每次 `%TEMP%\sb-shot-<uuid>`，结束（含失败）一律删除。
 *   R5 单实例：按任务名（默认输出路径）加锁，锁内带 pid + 启动时间；重入快速失败。
 *   R6 孤儿巡检：只匹配「--headless + --user-data-dir 前缀 sb-shot- + 年龄 > 5min」的本工具实例。
 *   R7 可观测：每次执行写一行 JSON 日志（启动时间/pid/参数/退出码/耗时/校验结果）。
 *
 * 浏览器策略：只允许 Chrome，明确拒绝 Edge（`SCREENSHOT_EDGE_REFUSED`）。
 * 实现走方案 A（CDP）：启动 `--headless=new --remote-debugging-port=0 about:blank`，
 * 通过 CDP `Page.navigate` → 等待 `Page.loadEventFired`（最多 8s）→ 固定 settle → `Page.captureScreenshot`
 * → `Browser.close`；外层再套硬超时兜底。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

// ---------------------------------------------------------------- 常量

const PROFILE_PREFIX = 'sb-shot-';
const LOCK_PREFIX = 'sb-shot-lock-';
const DEFAULT_TIMEOUT_MS = 20000;
const MIN_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 120000;
const CLEANUP_RESERVE_MS = 5000;
const DEFAULT_SETTLE_MS = 1500;
const LOAD_EVENT_TIMEOUT_MS = 8000;
const MIN_ARTIFACT_BYTES = 1024;
const ORPHAN_MIN_AGE_MS = 5 * 60 * 1000;
const ORPHAN_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;

const ERROR_CODES = Object.freeze({
  TIMEOUT: 'SCREENSHOT_TIMEOUT',
  EMPTY: 'SCREENSHOT_EMPTY',
  BUSY: 'SCREENSHOT_BUSY',
  LAUNCH_FAILED: 'SCREENSHOT_LAUNCH_FAILED',
  NAV_FAILED: 'SCREENSHOT_NAV_FAILED',
  NO_CHROME: 'SCREENSHOT_NO_CHROME',
  EDGE_REFUSED: 'SCREENSHOT_EDGE_REFUSED',
  CLEANUP_FAILED: 'SCREENSHOT_CLEANUP_FAILED',
  INTERNAL: 'SCREENSHOT_INTERNAL',
});

/** CLI 退出码：0 成功；2 超时；3 产物不合格；4 忙碌；5 启动/导航失败；6 无 Chrome；7 拒用 Edge；8 清理失败；1 内部错误。 */
const EXIT_CODES = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  TIMEOUT: 2,
  EMPTY: 3,
  BUSY: 4,
  FAILED: 5,
  NO_CHROME: 6,
  EDGE_REFUSED: 7,
  CLEANUP: 8,
});

function exitCodeForErrorCode(code) {
  switch (code) {
    case ERROR_CODES.TIMEOUT:
      return EXIT_CODES.TIMEOUT;
    case ERROR_CODES.EMPTY:
      return EXIT_CODES.EMPTY;
    case ERROR_CODES.BUSY:
      return EXIT_CODES.BUSY;
    case ERROR_CODES.LAUNCH_FAILED:
    case ERROR_CODES.NAV_FAILED:
      return EXIT_CODES.FAILED;
    case ERROR_CODES.NO_CHROME:
      return EXIT_CODES.NO_CHROME;
    case ERROR_CODES.EDGE_REFUSED:
      return EXIT_CODES.EDGE_REFUSED;
    case ERROR_CODES.CLEANUP_FAILED:
      return EXIT_CODES.CLEANUP;
    default:
      return EXIT_CODES.INTERNAL;
  }
}

// ---------------------------------------------------------------- 基础工具

class ScreenshotError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = 'ScreenshotError';
    this.code = code || ERROR_CODES.INTERNAL;
    this.details = details || null;
  }
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // EPERM：进程存在但无权探测（Windows 上通常仍是存在）。
    return err && err.code === 'EPERM';
  }
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, Number(ms) || 0));
  });
}

function clampInt(value, dflt, min, max) {
  const n = Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : dflt;
  return Math.min(max, Math.max(min, n));
}

function localDateKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return '"[unserializable]"';
  }
}

function redactUrl(raw) {
  const text = String(raw == null ? '' : raw);
  try {
    const url = new URL(text);
    for (const key of ['token', 'access_token', 'api_key', 'apikey', 'key', 'secret', 'password']) {
      if (url.searchParams.has(key)) url.searchParams.set(key, '***');
    }
    return url.toString();
  } catch {
    return text.replace(
      /([?&\s]|^)((?:token|access_token|api_key|apikey|key|secret|password)=)[^&#\s]*/gi,
      '$1$2***',
    );
  }
}

function defaultLogDir() {
  return path.join(__dirname, '..', '..', 'tmp', 'screenshot');
}

/**
 * 截屏日志（R7）：默认写 `<仓库>/tmp/screenshot/screenshot-YYYY-MM-DD.log`（tmp/ 已 gitignore）。
 * 每行一个 ISO 时间 + 级别 + 消息；extra 以单行 JSON 附在末尾，便于 grep / 机器解析。
 */
function createScreenshotLogger(options = {}) {
  const dir = options.logDir ? path.resolve(String(options.logDir)) : defaultLogDir();
  const mirror = typeof options.mirror === 'function' ? options.mirror : null;
  const silent = options.silent === true;
  let ready = false;
  const ensureDir = () => {
    if (ready) return true;
    try {
      fs.mkdirSync(dir, { recursive: true });
      ready = true;
    } catch {
      ready = false;
    }
    return ready;
  };
  ensureDir();
  const file = path.join(dir, `screenshot-${localDateKey()}.log`);
  const log = (level, message, extra) => {
    const line = `[${new Date().toISOString()}] ${String(level || 'info').toUpperCase()} ${message}${
      extra === undefined ? '' : ` ${safeJson(extra)}`
    }`;
    // R7：磁盘日志永远写（不管 --quiet）；silent 只静默 mirror / 控制台输出。
    if (ensureDir()) {
      try {
        fs.appendFileSync(file, `${line}\n`, 'utf8');
      } catch {
        /* 日志写失败不影响主流程 */
      }
    }
    if (!silent && mirror) {
      try {
        mirror(level || 'info', message, extra);
      } catch {
        /* ignore */
      }
    }
    return line;
  };
  return { log, file, dir };
}

// ---------------------------------------------------------------- Chrome 定位

function chromeCandidates(env = process.env) {
  const list = [];
  const push = (dir) => {
    if (dir) list.push(path.join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  };
  push(env.ProgramFiles);
  push(env['ProgramFiles(x86)']);
  push(env.LOCALAPPDATA);
  push('C:\\Program Files');
  push('C:\\Program Files (x86)');
  return [...new Set(list)];
}

function isEdgePath(candidate) {
  const text = String(candidate || '');
  return /msedge(\.exe)?$/i.test(text) || /[\\/]microsoft[\\/]edge[\\/]/i.test(text);
}

/**
 * 解析 Chrome 可执行文件。只接受 Chrome；显式传入 Edge 会抛 SCREENSHOT_EDGE_REFUSED。
 * 覆盖顺序：显式参数 → SB_CHROME_PATH → 常见安装路径。
 */
function resolveChromePath(explicit, env = process.env) {
  const override = explicit || env.SB_CHROME_PATH || '';
  if (override) {
    const resolved = path.resolve(String(override).replace(/^["']|["']$/g, ''));
    if (isEdgePath(resolved)) {
      throw new ScreenshotError(
        ERROR_CODES.EDGE_REFUSED,
        `按工单要求禁止使用 Edge 截屏，请改用 Chrome：${resolved}`,
        { path: resolved },
      );
    }
    if (fs.existsSync(resolved)) return resolved;
    throw new ScreenshotError(ERROR_CODES.NO_CHROME, `指定的 Chrome 不存在：${resolved}`, {
      tried: [resolved],
    });
  }
  const tried = [];
  for (const candidate of chromeCandidates(env)) {
    if (!candidate) continue;
    tried.push(candidate);
    if (!fs.existsSync(candidate)) continue;
    if (isEdgePath(candidate)) continue;
    return candidate;
  }
  throw new ScreenshotError(
    ERROR_CODES.NO_CHROME,
    '未找到 Chrome（本工具只允许 Chrome，不再回退到 Edge）。安装 Chrome 或用 SB_CHROME_PATH 显式指定。',
    { tried },
  );
}

// ---------------------------------------------------------------- 单实例锁（R5）

function taskLockPath(taskKey, options = {}) {
  const dir = options.dir ? path.resolve(String(options.dir)) : os.tmpdir();
  const hash = crypto.createHash('sha256').update(String(taskKey)).digest('hex').slice(0, 12);
  return path.join(dir, `${LOCK_PREFIX}${hash}.lock`);
}

function readLock(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 按任务名加锁：同名任务同时只允许一个在跑，重复触发快速失败（SCREENSHOT_BUSY）。
 * 锁文件内容含 pid + 启动时间；持有者已死或超时视为陈旧锁，可自动接管。
 */
function acquireTaskLock(taskKey, options = {}) {
  const dir = options.dir || os.tmpdir();
  const lockPath = taskLockPath(taskKey, { dir });
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const staleMs = clampInt(options.staleMs, LOCK_STALE_MS, 1000, 24 * 3600 * 1000);
  const pid = Number.isInteger(options.pid) ? options.pid : process.pid;
  const meta = options.meta && typeof options.meta === 'object' ? options.meta : {};
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {
    /* 目录已存在 */
  }
  // 接管陈旧锁：先 rename 成唯一名（原子操作），rename 成功者才算接管，
  // 避免「读不到内容 → 误判陈旧 → unlink 掉别人刚创建的锁」的 TOCTOU 竞态。
  const takeoverIfStale = () => {
    const unique = `${lockPath}.takeover-${process.pid}-${Date.now()}`;
    try {
      fs.renameSync(lockPath, unique);
    } catch {
      return false;
    }
    const info = readLock(unique);
    const ownerPid = info && Number(info.pid);
    const startedAt = info && Date.parse(info.startedAt || '');
    const stillStale =
      !info || !isProcessAlive(ownerPid) || !Number.isFinite(startedAt) || now - startedAt > staleMs;
    if (stillStale) {
      try {
        fs.unlinkSync(unique);
      } catch {
        /* ignore */
      }
      return true;
    }
    // 不是陈旧锁（可能是别人刚接管的新锁）：原样放回。
    try {
      fs.renameSync(unique, lockPath);
    } catch {
      /* ignore */
    }
    return false;
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const payload = {
        pid,
        startedAt: new Date(now).toISOString(),
        taskKey: String(taskKey),
        ...meta,
      };
      // 原子创建 + 一次写入，缩小「空锁」窗口。
      fs.writeFileSync(lockPath, JSON.stringify(payload), { flag: 'wx' });
      return {
        ok: true,
        lockPath,
        holder: payload,
        release: () => {
          const current = readLock(lockPath);
          if (current && Number(current.pid) === pid) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              /* ignore */
            }
          }
        },
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      const existing = readLock(lockPath);
      if (!existing) {
        // 空/半截锁：按 mtime 判断是否仍在写入；刚创建（<5s）视为有人持有，绝不抢。
        let ageMs = Infinity;
        try {
          ageMs = now - fs.statSync(lockPath).mtimeMs;
        } catch {
          ageMs = Infinity;
        }
        if (ageMs < 5000) {
          return {
            ok: false,
            errorCode: ERROR_CODES.BUSY,
            lockPath,
            holder: null,
            error: '同名截屏任务正在执行（锁文件正在写入）',
          };
        }
      }
      const ownerPid = existing && Number(existing.pid);
      const startedAt = existing && Date.parse(existing.startedAt || '');
      const stale =
        !existing || !isProcessAlive(ownerPid) || !Number.isFinite(startedAt) || now - startedAt > staleMs;
      if (stale && takeoverIfStale()) continue;
      return {
        ok: false,
        errorCode: ERROR_CODES.BUSY,
        lockPath,
        holder: existing,
        error: existing
          ? `同名截屏任务正在执行（pid ${ownerPid}，开始于 ${existing.startedAt}）`
          : '同名截屏任务正在执行（锁竞争失败）',
      };
    }
  }
  return {
    ok: false,
    errorCode: ERROR_CODES.BUSY,
    lockPath,
    holder: readLock(lockPath),
    error: '同名截屏任务正在执行（锁竞争失败）',
  };
}

/** 清理陈旧锁文件（持有者已退出 / 启动时间超过 staleMs）。 */
function cleanupStaleLocks(options = {}) {
  const dir = options.dir ? path.resolve(String(options.dir)) : os.tmpdir();
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const staleMs = clampInt(options.staleMs, LOCK_STALE_MS, 1000, 24 * 3600 * 1000);
  let removed = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return { removed: 0, scanned: 0 };
  }
  for (const name of entries) {
    if (!name.startsWith(LOCK_PREFIX) || !name.endsWith('.lock')) continue;
    const lockPath = path.join(dir, name);
    const info = readLock(lockPath);
    const ownerPid = info && Number(info.pid);
    const startedAt = info && Date.parse(info.startedAt || '');
    const stale =
      !info || !isProcessAlive(ownerPid) || !Number.isFinite(startedAt) || now - startedAt > staleMs;
    if (!stale) continue;
    try {
      fs.unlinkSync(lockPath);
      removed += 1;
    } catch {
      /* ignore */
    }
  }
  return { removed, scanned: entries.length };
}

// ---------------------------------------------------------------- 产物校验（R3）

/**
 * 校验产物：存在、大小 > minBytes、mtime 晚于本次启动（允许 1s 时钟抖动）。
 * @returns {{ok:boolean, code?:string, reason?:string, bytes?:number, mtime?:string}}
 */
function validateArtifact(outPath, startedAtMs, options = {}) {
  const minBytes = clampInt(options.minBytes, MIN_ARTIFACT_BYTES, 0, 1024 * 1024 * 1024);
  let stat = null;
  try {
    stat = fs.statSync(outPath);
  } catch {
    return { ok: false, code: ERROR_CODES.EMPTY, reason: '产物不存在' };
  }
  if (!stat.isFile()) return { ok: false, code: ERROR_CODES.EMPTY, reason: '产物不是普通文件' };
  if (stat.size <= minBytes) {
    return {
      ok: false,
      code: ERROR_CODES.EMPTY,
      reason: `产物过小（${stat.size} 字节，要求 > ${minBytes}）`,
      bytes: stat.size,
    };
  }
  if (Number.isFinite(startedAtMs) && stat.mtimeMs + 1000 < startedAtMs) {
    return {
      ok: false,
      code: ERROR_CODES.EMPTY,
      reason: '产物的修改时间早于本次启动（疑似旧文件或未写入）',
      bytes: stat.size,
      mtime: stat.mtime.toISOString(),
    };
  }
  return { ok: true, bytes: stat.size, mtime: stat.mtime.toISOString() };
}

// ---------------------------------------------------------------- Windows 进程枚举 / 终止

/** 解析 WMI/CIM 时间：支持 DMTF（20261130155253.123456+480）与 ISO 字符串。 */
function parseWmiDate(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value === 'number') {
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const text = String(value == null ? '' : value).trim();
  if (!text) return null;
  // PowerShell ConvertTo-Json 会把 DateTime 序列化成 "/Date(<毫秒>)/"，这里一并兼容。
  const jsonDate = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(text);
  if (jsonDate) {
    const d = new Date(Number(jsonDate[1]));
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const dmtf = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?(?:([+-])(\d{3}))?/.exec(text);
  if (dmtf) {
    // DMTF 的 ±hhh 是「本地时间相对 UTC 的偏移分钟数」，按偏移换算成 UTC 再构造，
    // 这样跨时区机器的年龄判断也正确（缺省偏移按本机时区解释）。
    const baseUtc = Date.UTC(
      Number(dmtf[1]),
      Number(dmtf[2]) - 1,
      Number(dmtf[3]),
      Number(dmtf[4]),
      Number(dmtf[5]),
      Number(dmtf[6]),
    );
    if (dmtf[7]) {
      const offsetMinutes = Number(dmtf[8]) * (dmtf[7] === '+' ? 1 : -1);
      const d = new Date(baseUtc - offsetMinutes * 60 * 1000);
      return Number.isFinite(d.getTime()) ? d : null;
    }
    const d = new Date(
      Number(dmtf[1]),
      Number(dmtf[2]) - 1,
      Number(dmtf[3]),
      Number(dmtf[4]),
      Number(dmtf[5]),
      Number(dmtf[6]),
    );
    return Number.isFinite(d.getTime()) ? d : null;
  }
  // 只保留 3 位小数，避免 V8 对超长小数位的兼容差异。
  const iso = text.replace(/\.(\d{3})\d+/, '.$1');
  const d = new Date(iso);
  if (Number.isFinite(d.getTime())) return d;
  const fallback = new Date(text);
  return Number.isFinite(fallback.getTime()) ? fallback : null;
}

/** 按引号分词（Windows 命令行里整段参数也可能被引号包住，例如 "--user-data-dir=C:\Path With Space"）。 */
function tokenizeCommandLine(commandLine) {
  const tokens = [];
  let current = '';
  let quote = null;
  let pending = false;
  for (const ch of String(commandLine || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      pending = true;
    } else if (/\s/.test(ch)) {
      if (current || pending) {
        tokens.push(current);
        current = '';
        pending = false;
      }
    } else {
      current += ch;
    }
  }
  if (current || pending) tokens.push(current);
  return tokens;
}

/** 从命令行中提取 --user-data-dir 的值（支持 = 与空格、整参数或值被引号包裹）。 */
function extractUserDataDir(commandLine) {
  const tokens = tokenizeCommandLine(commandLine);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const inline = /^--user-data-dir=(.*)$/i.exec(token);
    if (inline) return inline[1] || null;
    if (/^--user-data-dir$/i.test(token)) {
      const next = tokens[i + 1];
      return next && next !== '-' ? next : null;
    }
  }
  return null;
}

/**
 * 纯函数：判断某个进程是否「本工具自己创建的无头截屏实例」。
 * 只认 --headless + --user-data-dir 目录名以 sb-shot- 开头且位于系统临时目录下；
 * 绝不按进程名全局匹配。
 */
function isOwnScreenshotProcess(proc, options = {}) {
  const prefix = options.prefix || PROFILE_PREFIX;
  const tempDir = path.resolve(options.tempDir || os.tmpdir());
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const minAgeMs = clampInt(options.minAgeMs, ORPHAN_MIN_AGE_MS, 0, 24 * 3600 * 1000);
  const commandLine = String((proc && proc.commandLine) || '');
  if (!/--headless/i.test(commandLine)) return false;
  const dir = extractUserDataDir(commandLine);
  if (!dir) return false;
  let resolved;
  try {
    resolved = path.resolve(dir);
  } catch {
    return false;
  }
  if (!path.basename(resolved).startsWith(prefix)) return false;
  if (path.dirname(resolved).toLowerCase() !== tempDir.toLowerCase()) return false;
  const created = parseWmiDate(proc && proc.creationDate);
  if (!created) return false;
  return now - created.getTime() >= minAgeMs;
}

/** 用 PowerShell CIM 枚举 chrome.exe（pid / 父 pid / 创建时间 / 命令行）。 */
function listChromeProcesses(options = {}) {
  const results = options.processes;
  if (Array.isArray(results)) return { ok: true, processes: results };
  const script =
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
    "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | " +
    'Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress';
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (res.error) {
    return { ok: false, error: res.error.message, processes: [] };
  }
  if (res.status !== 0) {
    return { ok: false, error: String(res.stderr || '').trim() || `powershell 退出码 ${res.status}`, processes: [] };
  }
  const text = String(res.stdout || '').trim();
  if (!text) return { ok: true, processes: [] };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `解析进程列表失败：${err.message}`, processes: [] };
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const processes = list
    .filter((item) => item && Number(item.ProcessId) > 0)
    .map((item) => ({
      pid: Number(item.ProcessId),
      parentPid: Number(item.ParentProcessId) || 0,
      creationDate: item.CreationDate,
      commandLine: String(item.CommandLine || ''),
    }));
  return { ok: true, processes };
}

/** Windows 下杀掉整棵进程树（taskkill /T /F），失败不抛异常。 */
function killProcessTree(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return { ok: true, skipped: true };
  if (!isProcessAlive(n)) return { ok: true, alreadyGone: true };
  const res = spawnSync('taskkill', ['/PID', String(n), '/T', '/F'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
    error: res.error ? res.error.message : null,
  };
}

function removeDirQuietly(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* ignore */
  }
  return !fs.existsSync(dir);
}

/** 查找「使用指定 profile」的 Chrome 进程；ok=false 表示枚举失败（不能当成 0 残留）。 */
function findProcessesUsingProfile(profileDir, options = {}) {
  if (!profileDir) return { ok: true, processes: [] };
  const needle = path.resolve(profileDir).toLowerCase();
  const list = options.processes
    ? { ok: true, processes: options.processes }
    : listChromeProcesses();
  if (!list.ok) return { ok: false, error: list.error, processes: [] };
  return {
    ok: true,
    processes: list.processes.filter((proc) => String(proc.commandLine || '').toLowerCase().includes(needle)),
  };
}

function processesUsingProfile(profileDir, options = {}) {
  return findProcessesUsingProfile(profileDir, options).processes;
}

/** 仅终止「使用指定 profile」的 Chrome 进程；不会误伤用户正常浏览器。 */
function killProcessesUsingProfile(profileDir, options = {}) {
  const found = findProcessesUsingProfile(profileDir, options);
  const killed = [];
  for (const proc of found.processes) {
    const res = killProcessTree(proc.pid);
    killed.push({ pid: proc.pid, ok: res.ok, alreadyGone: !!res.alreadyGone });
  }
  return { ok: found.ok, targets: found.processes, killed };
}

// ---------------------------------------------------------------- 孤儿巡检（R6）

/**
 * 巡检并清理本工具遗留的无头 Chrome：
 * 条件 = 进程名 chrome.exe + `--headless` + `--user-data-dir` 以 sb-shot- 开头且位于系统临时目录 + 启动超过 minAgeMs。
 * 同时清理陈旧的 `sb-shot-lock-*.lock` 与孤儿 profile 目录。绝不按进程名全局杀。
 */
async function sweepOrphans(options = {}) {
  const log = typeof options.log === 'function' ? options.log : createScreenshotLogger({ logDir: options.logDir }).log;
  const prefix = options.prefix || PROFILE_PREFIX;
  const tempDir = path.resolve(options.tempDir || os.tmpdir());
  const minAgeMs = clampInt(options.minAgeMs, ORPHAN_MIN_AGE_MS, 0, 24 * 3600 * 1000);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const dryRun = options.dryRun === true;
  const listProcesses = typeof options.listProcesses === 'function' ? options.listProcesses : listChromeProcesses;
  const killTree = typeof options.killTree === 'function' ? options.killTree : killProcessTree;
  const startedAt = new Date().toISOString();

  const listing = listProcesses();
  const result = {
    ok: false,
    startedAt,
    finishedAt: null,
    minAgeMs,
    scanned: 0,
    matched: [],
    killed: [],
    remaining: [],
    profilesRemoved: 0,
    profilesScanned: 0,
    staleDirsRemoved: 0,
    locksRemoved: 0,
    errors: [],
  };
  if (!listing || listing.ok === false) {
    result.errors.push((listing && listing.error) || '无法枚举进程');
    result.finishedAt = new Date().toISOString();
    log('warn', '截图孤儿巡检失败：无法枚举 Chrome 进程', { error: result.errors[0] });
    return result;
  }
  result.scanned = listing.processes.length;
  const candidates = listing.processes.filter((proc) =>
    isOwnScreenshotProcess(proc, { prefix, tempDir, now, minAgeMs }),
  );
  result.matched = candidates.map((proc) => ({
    pid: proc.pid,
    parentPid: proc.parentPid,
    created: (parseWmiDate(proc.creationDate) || new Date(0)).toISOString(),
    profile: extractUserDataDir(proc.commandLine),
  }));

  if (!dryRun) {
    for (const proc of candidates) {
      const kill = killTree(proc.pid);
      result.killed.push({ pid: proc.pid, ok: kill.ok === true });
      if (kill.ok !== true) result.errors.push(`taskkill(${proc.pid}) 失败：${kill.stderr || kill.error || '未知'}`);
    }
    // 等进程真正退出后清理目录（Chrome 关闭前会占用 profile 文件）；
    // 轮询而不是固定 400ms，避免进程退得慢时删不掉、要等下一轮 10 分钟。
    for (let i = 0; i < 10 && candidates.some((proc) => isProcessAlive(proc.pid)); i += 1) {
      await delay(200);
    }
    const profileDirs = new Set(
      candidates.map((proc) => extractUserDataDir(proc.commandLine)).filter((dir) => dir && dir !== '-'),
    );
    for (const dir of profileDirs) {
      let clean = false;
      for (let attempt = 0; attempt < 3 && !clean; attempt += 1) {
        clean = removeDirQuietly(dir);
        if (!clean) await delay(200);
      }
      if (clean) result.profilesRemoved += 1;
      else result.errors.push(`无法删除孤儿 profile：${dir}`);
    }
    // 无主 profile 目录：本次没有任何进程在使用、且创建时间超过 minAgeMs 的才删除。
    // （覆盖「调用方被 kill 后 Chrome 已退出、但临时 profile 来不及删除」的残留，满足 T5 零残留。）
    const inUseDirs = listing.processes
      .map((proc) => extractUserDataDir(proc.commandLine))
      .filter(Boolean)
      .map((dir) => path.resolve(dir).toLowerCase());
    let entries = [];
    try {
      entries = fs.readdirSync(tempDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      result.profilesScanned += 1;
      const dir = path.join(tempDir, entry.name);
      if (inUseDirs.includes(dir.toLowerCase())) continue;
      let stat = null;
      try {
        stat = fs.statSync(dir);
      } catch {
        continue;
      }
      const bornMs = stat.birthtimeMs > 0 ? Math.min(stat.birthtimeMs, stat.mtimeMs) : stat.mtimeMs;
      if (now - bornMs < minAgeMs) continue;
      if (removeDirQuietly(dir)) {
        result.profilesRemoved += 1;
        result.staleDirsRemoved += 1;
      } else {
        result.errors.push(`无法删除无主 profile：${dir}`);
      }
    }
    const lockCleanup = cleanupStaleLocks({ dir: tempDir, now, staleMs: LOCK_STALE_MS });
    result.locksRemoved = lockCleanup.removed;
    result.remaining = candidates.filter((proc) => isProcessAlive(proc.pid)).map((proc) => proc.pid);
  }

  result.ok = result.errors.length === 0 && result.remaining.length === 0;
  result.finishedAt = new Date().toISOString();
  const line =
    `截图孤儿巡检：扫描 ${result.scanned} 个 chrome 进程，命中 ${candidates.length}，` +
    `终止 ${result.killed.length}，残留 ${result.remaining.length}，删除 profile ${result.profilesRemoved}` +
    `（其中无主目录 ${result.staleDirsRemoved}），清理陈旧锁 ${result.locksRemoved}${dryRun ? '（dry-run）' : ''}`;
  if (result.ok) log('info', line, { matched: result.matched, remaining: result.remaining });
  else log('warn', line, { matched: result.matched, errors: result.errors, remaining: result.remaining });
  return result;
}

/**
 * 启动周期性孤儿巡检：立即扫一次，之后每 intervalMs 一次（默认 10 分钟）。
 * 返回的 stop() 用于服务关闭时释放定时器。
 */
function startScreenshotSweeper(options = {}) {
  const intervalMs = clampInt(options.intervalMs, ORPHAN_SWEEP_INTERVAL_MS, 1000, 24 * 3600 * 1000);
  const minAgeMs = clampInt(options.minAgeMs, ORPHAN_MIN_AGE_MS, 0, 24 * 3600 * 1000);
  const logger = options.logger || createScreenshotLogger({ logDir: options.logDir });
  const log = (level, message, extra) => {
    logger.log(level, message, extra);
    if (typeof options.mirror === 'function') {
      try {
        options.mirror(level, message, extra);
      } catch {
        /* ignore */
      }
    }
  };
  let stopped = false;
  let running = false;
  const sweep = async () => {
    if (stopped) return null;
    if (running) {
      log('warn', '截图孤儿巡检：上一轮尚未结束，跳过本轮');
      return null;
    }
    running = true;
    try {
      return await sweepOrphans({ ...options, minAgeMs, logger, log });
    } catch (err) {
      log('error', `截图孤儿巡检异常：${err && err.message ? err.message : err}`);
      return null;
    } finally {
      running = false;
    }
  };
  log(
    'info',
    `截图孤儿巡检已启动：每 ${Math.round(intervalMs / 1000)}s 扫描一次，清理启动超过 ${Math.round(
      minAgeMs / 1000,
    )}s 的 ${PROFILE_PREFIX}* 无头 Chrome`,
  );
  // 首扫放到下一个事件循环：sweepOrphans 里用 spawnSync 枚举进程，
  // 同步执行会阻塞 hub 启动（且排在注册 SIGINT/SIGTERM 之前，Ctrl-C 会失效）。
  let firstTimer = null;
  if (options.runNow !== false) {
    firstTimer = setTimeout(() => {
      firstTimer = null;
      if (!stopped) void sweep();
    }, 0);
    if (firstTimer.unref) firstTimer.unref();
  }
  const timer = setInterval(() => {
    if (!stopped) void sweep();
  }, intervalMs);
  if (timer.unref) timer.unref();
  return {
    intervalMs,
    minAgeMs,
    sweep,
    stop() {
      stopped = true;
      if (firstTimer) {
        clearTimeout(firstTimer);
        firstTimer = null;
      }
      clearInterval(timer);
    },
  };
}

// ---------------------------------------------------------------- CDP 客户端（零依赖）

class CdpTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CdpTimeoutError';
    this.code = ERROR_CODES.TIMEOUT;
  }
}

class CdpConnection {
  constructor(ws, options = {}) {
    this._ws = ws;
    this._id = 0;
    this._pending = new Map();
    this._listeners = new Map();
    this._closed = false;
    this.defaultTimeoutMs = clampInt(options.defaultTimeoutMs, 5000, 100, 120000);
    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      this._dispatch(message);
    });
    const onClose = () => this._failAll(new Error('CDP 连接已关闭'));
    ws.addEventListener('close', onClose, { once: true });
    ws.addEventListener('error', onClose, { once: true });
  }

  static connect(wsUrl, options = {}) {
    const timeoutMs = clampInt(options.timeoutMs, 5000, 100, 120000);
    return new Promise((resolve, reject) => {
      let ws;
      const timer = setTimeout(() => {
        try {
          if (ws) ws.close();
        } catch {
          /* ignore */
        }
        reject(new CdpTimeoutError(`连接 CDP 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        clearTimeout(timer);
        reject(err);
        return;
      }
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve(new CdpConnection(ws, { defaultTimeoutMs: timeoutMs }));
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          reject(new Error('CDP WebSocket 连接失败'));
        },
        { once: true },
      );
    });
  }

  send(method, params = {}, options = {}) {
    if (this._closed) return Promise.reject(new Error('CDP 连接已关闭'));
    const timeoutMs = clampInt(options.timeoutMs, this.defaultTimeoutMs, 100, 120000);
    const id = (this._id += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new CdpTimeoutError(`CDP 命令超时：${method}（${timeoutMs}ms）`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer, method });
      try {
        this._ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  /** 等待一次 CDP 事件（超时 reject）。 */
  once(eventName, options = {}) {
    const timeoutMs = clampInt(options.timeoutMs, this.defaultTimeoutMs, 50, 120000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._removeListener(eventName, entry);
        reject(new CdpTimeoutError(`等待 CDP 事件超时：${eventName}（${timeoutMs}ms）`));
      }, timeoutMs);
      const entry = {
        resolve: (params) => {
          clearTimeout(timer);
          resolve(params);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer,
        once: true,
      };
      if (!this._listeners.has(eventName)) this._listeners.set(eventName, new Set());
      this._listeners.get(eventName).add(entry);
    });
  }

  _removeListener(eventName, entry) {
    const set = this._listeners.get(eventName);
    if (set) {
      set.delete(entry);
      if (!set.size) this._listeners.delete(eventName);
    }
  }

  _dispatch(message) {
    if (!message || typeof message !== 'object') return;
    if (message.id && this._pending.has(message.id)) {
      const pending = this._pending.get(message.id);
      this._pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(`CDP ${pending.method} 失败：${message.error.message || '未知错误'}`));
      } else {
        pending.resolve(message.result || {});
      }
      return;
    }
    if (!message.method) return;
    const set = this._listeners.get(message.method);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.once) this._removeListener(message.method, entry);
      entry.resolve(message.params || {});
    }
  }

  _failAll(err) {
    for (const pending of this._pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pending.clear();
    for (const set of this._listeners.values()) {
      for (const entry of set) entry.reject(err);
    }
    this._listeners.clear();
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this._failAll(new Error('CDP 连接已关闭'));
    try {
      this._ws.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- 启动/关闭浏览器

function waitForDevToolsPort(profileDir, options = {}) {
  const file = path.join(profileDir, 'DevToolsActivePort');
  const timeoutMs = clampInt(options.timeoutMs, 10000, 200, 60000);
  const shouldAbort = typeof options.shouldAbort === 'function' ? options.shouldAbort : () => false;
  const until = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < until) {
      if (shouldAbort()) {
        throw new ScreenshotError(ERROR_CODES.LAUNCH_FAILED, 'Chrome 在开放 DevTools 端口前已退出', options.details);
      }
      let text = '';
      try {
        text = fs.readFileSync(file, 'utf8').trim();
      } catch {
        /* 尚未就绪 */
      }
      if (text) {
        const lines = text.split(/\r?\n/);
        const port = Number(lines[0]);
        if (Number.isInteger(port) && port > 0) {
          return { port, browserWsPath: lines[1] || '' };
        }
      }
      await delay(100);
    }
    throw new ScreenshotError(ERROR_CODES.LAUNCH_FAILED, '等待 Chrome DevTools 端口超时');
  })();
}

async function fetchJson(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(Math.max(200, timeoutMs)) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function waitForPageTarget(port, options = {}) {
  const timeoutMs = clampInt(options.timeoutMs, 6000, 200, 60000);
  const until = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < until) {
    try {
      const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, 1500);
      const page = Array.isArray(list) ? list.find((item) => item && item.type === 'page' && item.webSocketDebuggerUrl) : null;
      if (page) return page;
    } catch (err) {
      lastError = err;
    }
    await delay(100);
  }
  throw new ScreenshotError(ERROR_CODES.LAUNCH_FAILED, `无法获取 Chrome 页面调试目标：${lastError ? lastError.message : ''}`);
}

async function closeBrowserViaCdp(port, timeoutMs) {
  try {
    const version = await fetchJson(`http://127.0.0.1:${port}/json/version`, 1500);
    if (!version || !version.webSocketDebuggerUrl) return false;
    const browser = await CdpConnection.connect(version.webSocketDebuggerUrl, { timeoutMs: Math.max(500, timeoutMs) });
    try {
      await browser.send('Browser.close', {}, { timeoutMs: Math.max(500, timeoutMs) });
    } finally {
      browser.close();
    }
    return true;
  } catch {
    return false;
  }
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), Math.max(200, timeoutMs));
    child.once('exit', onExit);
  });
}

// ---------------------------------------------------------------- 主流程

function makeProfileDir() {
  const dir = path.join(os.tmpdir(), `${PROFILE_PREFIX}${crypto.randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function normalizeCaptureOptions(options = {}) {
  const url = String(options.url == null ? '' : options.url).trim();
  if (!url) throw new ScreenshotError(ERROR_CODES.INTERNAL, '缺少 url 参数');
  const out = path.resolve(String(options.out == null ? '' : options.out));
  if (!options.out) throw new ScreenshotError(ERROR_CODES.INTERNAL, '缺少 out 参数');
  const timeoutMs = clampInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  return {
    url,
    out,
    width: clampInt(options.width, 1440, 100, 10000),
    height: clampInt(options.height, 1100, 100, 10000),
    timeoutMs,
    settleMs: clampInt(options.settleMs, DEFAULT_SETTLE_MS, 0, 10000),
    taskName: options.taskName ? String(options.taskName) : out,
    keepProfile: options.keepProfile === true,
    chromePath: options.chromePath ? String(options.chromePath) : '',
    sweepFirst: options.sweepFirst === true,
    logDir: options.logDir,
    silent: options.silent === true,
    logger: options.logger || null,
    mirror: typeof options.mirror === 'function' ? options.mirror : null,
  };
}

function makeBrowserArgs(profileDir, width, height) {
  return [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--mute-audio',
    '--force-device-scale-factor=1',
    `--window-size=${width},${height}`,
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ];
}

// 正在进行中的截屏（browserPid + profile），供进程外看门狗/退出钩子兜底清理。
const ACTIVE_CAPTURES = new Set();

/**
 * 同步终止所有在飞截屏的浏览器进程树并删除其临时 profile。
 * 返回被处理的条目数；用于 CLI 外层看门狗、进程退出钩子等「来不及走 await finally」的路径。
 */
function abortActiveCaptures() {
  const handled = [];
  for (const item of ACTIVE_CAPTURES) {
    ACTIVE_CAPTURES.delete(item);
    let killed = null;
    if (item.browserPid) {
      const res = killProcessTree(item.browserPid);
      killed = { pid: item.browserPid, ok: res.ok === true, alreadyGone: !!res.alreadyGone };
    }
    let profileRemoved = !item.profileDir;
    if (item.profileDir) profileRemoved = removeDirQuietly(item.profileDir);
    handled.push({ browserPid: item.browserPid || null, killed, profileRemoved });
  }
  return handled;
}

/**
 * 有界截屏主入口：无论页面是常开 SSE、长轮询、动画循环还是前端死循环，
 * 都在 timeoutMs 内结束（成功或带错误码失败），且不留下任何无主浏览器进程。
 *
 * @param {object} options
 * @param {string} options.url            目标地址
 * @param {string} options.out            PNG 输出路径
 * @param {number} [options.width=1440]
 * @param {number} [options.height=1100]
 * @param {number} [options.timeoutMs=20000]  整个流程硬上限（含清理）
 * @param {number} [options.settleMs=1500]    loadEvent 后的固定等待（不等网络空闲）
 * @param {string} [options.taskName]         单实例锁名（默认输出路径）
 * @param {string} [options.chromePath]       Chrome 路径（默认自动发现，仅 Chrome）
 * @param {string} [options.logDir]           日志目录（默认 <仓库>/tmp/screenshot）
 * @param {boolean} [options.sweepFirst]      执行前先做一次孤儿巡检
 * @param {boolean} [options.keepProfile]     调试用：保留 profile 目录
 * @returns {Promise<object>} 结构化结果（ok/errorCode/耗时/校验/清理信息）
 */
async function captureScreenshot(options = {}) {
  const opts = normalizeCaptureOptions(options);
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const logger =
    opts.logger || createScreenshotLogger({ logDir: opts.logDir, mirror: opts.mirror, silent: opts.silent });
  const log = logger.log;
  const deadlineMs = startedAtMs + opts.timeoutMs;
  const killAtMs = deadlineMs - CLEANUP_RESERVE_MS;
  const reserveRemaining = () => Math.max(0, killAtMs - Date.now());
  const budget = (capMs) => Math.max(400, Math.min(capMs, reserveRemaining() || 400));

  const result = {
    ok: false,
    errorCode: null,
    error: null,
    url: redactUrl(opts.url),
    out: opts.out,
    width: opts.width,
    height: opts.height,
    startedAt,
    finishedAt: null,
    durationMs: 0,
    nodePid: process.pid,
    browserPid: null,
    chrome: null,
    profileDir: null,
    lockPath: null,
    logPath: logger.file,
    timeoutMs: opts.timeoutMs,
    settleMs: opts.settleMs,
    bytes: 0,
    mtime: null,
    timedOut: false,
    validation: null,
    preSweep: null,
    cleanup: null,
    browserExit: null,
  };

  const lock = acquireTaskLock(opts.taskName, { meta: { out: opts.out, url: result.url } });
  result.lockPath = lock.lockPath;
  if (!lock.ok) {
    result.errorCode = lock.errorCode || ERROR_CODES.BUSY;
    result.error = lock.error || '同名截屏任务正在执行';
    result.finishedAt = new Date().toISOString();
    result.durationMs = Date.now() - startedAtMs;
    log('warn', `截屏拒绝执行：${result.error}`, {
      url: result.url,
      out: opts.out,
      lockPath: lock.lockPath,
      holder: lock.holder,
      durationMs: result.durationMs,
    });
    return result;
  }

  let child = null;
  let stderrFd = null;
  let browserExit = null;
  let spawnError = null;
  let activeRecord = null;
  let pageWs = null;
  let timedOut = false;
  let captureOk = false;
  let profileDir = null;
  let chromePath = null;
  let devtoolsPort = null;

  const killChromeTree = (reason) => {
    if (!child || !child.pid) return;
    const kill = killProcessTree(child.pid);
    log('warn', `强制终止 Chrome 进程树（${reason}）`, {
      browserPid: child.pid,
      ok: kill.ok,
      alreadyGone: !!kill.alreadyGone,
      stderr: kill.stderr || kill.error || undefined,
    });
  };

  const hardTimer = setTimeout(() => {
    timedOut = true;
    killChromeTree('外部硬超时');
  }, Math.max(1000, killAtMs - Date.now()));
  if (hardTimer.unref) hardTimer.unref();

  try {
    if (opts.sweepFirst) {
      result.preSweep = await sweepOrphans({ log, logDir: opts.logDir, tempDir: os.tmpdir() }).catch((err) => ({
        ok: false,
        error: err && err.message ? err.message : String(err),
      }));
    }

    chromePath = resolveChromePath(opts.chromePath);
    result.chrome = chromePath;
    profileDir = makeProfileDir();
    result.profileDir = profileDir;
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });

    const args = makeBrowserArgs(profileDir, opts.width, opts.height);
    try {
      fs.mkdirSync(logger.dir, { recursive: true });
      stderrFd = fs.openSync(path.join(logger.dir, `chrome-stderr-${Date.now()}.log`), 'a');
    } catch {
      stderrFd = null;
    }
    log('info', '启动无头 Chrome（CDP 模式）', {
      url: result.url,
      out: opts.out,
      chrome: chromePath,
      width: opts.width,
      height: opts.height,
      timeoutMs: opts.timeoutMs,
      profileDir,
      args,
    });
    child = spawn(chromePath, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', stderrFd === null ? 'ignore' : stderrFd],
    });
    if (stderrFd !== null) {
      try {
        fs.closeSync(stderrFd);
      } catch {
        /* ignore */
      }
      stderrFd = null;
    }
    result.browserPid = child.pid;
    // 关键：spawn 失败（ENOENT/EACCES/EMFILE 等）会以 'error' 事件异步抛出；
    // 不监听会导致 CLI 崩溃或 hub 内 Promise 永不 settle（锁/profile 泄漏）。
    child.on('error', (err) => {
      spawnError = err;
    });
    child.once('exit', (code, signal) => {
      browserExit = { code, signal, at: new Date().toISOString() };
    });
    if (child.pid) {
      activeRecord = { browserPid: child.pid, profileDir };
      ACTIVE_CAPTURES.add(activeRecord);
    }

    const port = await waitForDevToolsPort(profileDir, {
      timeoutMs: budget(10000),
      shouldAbort: () => browserExit !== null || spawnError !== null || isProcessAlive(child.pid) === false,
      details: { browserExit, spawnError: spawnError ? spawnError.message : null },
    });
    if (spawnError) {
      throw new ScreenshotError(ERROR_CODES.LAUNCH_FAILED, `Chrome 启动失败：${spawnError.message}`);
    }
    devtoolsPort = port.port;

    const target = await waitForPageTarget(port.port, { timeoutMs: budget(6000) });
    pageWs = await CdpConnection.connect(target.webSocketDebuggerUrl, { timeoutMs: budget(5000) });

    await pageWs.send('Page.enable', {}, { timeoutMs: budget(3000) });
    await pageWs.send(
      'Emulation.setDeviceMetricsOverride',
      { width: opts.width, height: opts.height, deviceScaleFactor: 1, mobile: false },
      { timeoutMs: budget(3000) },
    );

    const loadWaitMs = Math.max(1000, Math.min(LOAD_EVENT_TIMEOUT_MS, reserveRemaining() - 3000));
    const loaded = pageWs
      .once('Page.loadEventFired', { timeoutMs: loadWaitMs })
      .then(() => true)
      .catch(() => false);
    try {
      const nav = await pageWs.send('Page.navigate', { url: opts.url }, { timeoutMs: budget(8000) });
      // CDP 对 DNS 失败/连接拒绝是「返回 errorText」而不是 reject，必须显式检查，否则会截到错误页。
      if (nav && nav.errorText) {
        throw new ScreenshotError(ERROR_CODES.NAV_FAILED, `页面导航失败：${nav.errorText}`);
      }
    } catch (err) {
      if (err instanceof ScreenshotError) throw err;
      throw new ScreenshotError(ERROR_CODES.NAV_FAILED, `页面导航失败：${err.message}`);
    }
    const loadFired = await loaded;
    const settleMs = Math.max(0, Math.min(opts.settleMs, reserveRemaining() - 2000));
    if (settleMs > 0) await delay(settleMs);
    log('info', '页面已导航，准备截图', {
      url: result.url,
      loadEventFired: loadFired,
      settleMs,
      devtoolsPort,
    });

    let shot;
    try {
      shot = await pageWs.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, { timeoutMs: budget(6000) });
    } catch (err) {
      throw new ScreenshotError(ERROR_CODES.NAV_FAILED, `截图命令失败：${err.message}`);
    }
    if (!shot || !shot.data) throw new ScreenshotError(ERROR_CODES.EMPTY, 'CDP 未返回截图数据');
    fs.writeFileSync(opts.out, Buffer.from(shot.data, 'base64'));
    captureOk = true;
    log('info', '截图已写入文件', { out: opts.out, base64Bytes: shot.data.length });

    await closeBrowserViaCdp(port.port, budget(2500));
    await waitForChildExit(child, budget(2500));
  } catch (err) {
    if (timedOut) {
      result.errorCode = ERROR_CODES.TIMEOUT;
      result.error = `截屏超出硬上限 ${opts.timeoutMs}ms，已强制终止`;
    } else if (err instanceof ScreenshotError) {
      result.errorCode = err.code;
      result.error = err.message;
    } else if (err && err.code === ERROR_CODES.TIMEOUT) {
      result.errorCode = ERROR_CODES.TIMEOUT;
      result.error = err.message;
    } else {
      result.errorCode = ERROR_CODES.INTERNAL;
      result.error = err && err.message ? err.message : String(err);
    }
    log('error', `截屏失败：${result.errorCode} ${result.error}`, {
      url: result.url,
      out: opts.out,
      browserExit,
      profileDir,
    });
  } finally {
    clearTimeout(hardTimer);
    if (pageWs) {
      try {
        pageWs.close();
      } catch {
        /* ignore */
      }
    }
    if (activeRecord) {
      ACTIVE_CAPTURES.delete(activeRecord);
      activeRecord = null;
    }
    let residual = [];
    let residualUnknown = null;
    if (child) {
      const exited = await waitForChildExit(child, Math.min(2500, Math.max(400, reserveRemaining())));
      if (!exited) {
        killChromeTree('正常关闭未生效');
        await waitForChildExit(child, 2000);
      }
      // 复核 profile 是否仍有进程占用；只认本次唯一 profile，绝不按进程名全局杀。
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const found = findProcessesUsingProfile(profileDir);
        if (!found.ok) {
          residualUnknown = found.error || '无法枚举进程';
          residual = [];
          break;
        }
        residual = found.processes;
        if (!residual.length) break;
        for (const proc of residual) killProcessTree(proc.pid);
        await delay(300);
      }
      if (!residualUnknown) {
        const finalFound = findProcessesUsingProfile(profileDir);
        if (!finalFound.ok) residualUnknown = finalFound.error || '无法枚举进程';
        else residual = finalFound.processes;
      }
      result.browserExit = browserExit;
      result.cleanup = {
        browserPid: child.pid || null,
        browserExited: browserExit !== null || !isProcessAlive(child.pid),
        residualPids: residual.map((proc) => proc.pid),
        residualUnknown: residualUnknown || undefined,
      };
    }
    // R4：只要创建过 profile 就必须删除（哪怕 spawn 失败 / child 为空 / 枚举异常，不能依赖 child 存在）。
    let profileRemoved = !profileDir;
    if (profileDir && !opts.keepProfile) {
      for (let attempt = 0; attempt < 3 && !profileRemoved; attempt += 1) {
        profileRemoved = removeDirQuietly(profileDir);
        if (!profileRemoved) await delay(150);
      }
    }
    if (child) {
      result.cleanup.profileDirRemoved = profileRemoved;
      result.cleanup.keepProfile = opts.keepProfile;
    } else if (profileDir) {
      result.cleanup = {
        browserPid: null,
        browserExited: true,
        residualPids: [],
        residualUnknown: null,
        profileDirRemoved: profileRemoved,
        keepProfile: opts.keepProfile,
      };
    }
    if (residualUnknown) {
      result.errorCode = ERROR_CODES.CLEANUP_FAILED;
      result.error = `截屏结束后无法确认浏览器进程是否清理干净：${residualUnknown}`;
      log('error', result.error, { profileDir, residualUnknown });
    } else if (residual.length) {
      result.errorCode = ERROR_CODES.CLEANUP_FAILED;
      result.error = `截屏结束后仍有 ${residual.length} 个浏览器进程未退出（pid: ${residual.map((p) => p.pid).join(',')}）`;
      log('error', result.error, { profileDir, residualPids: result.cleanup.residualPids });
    } else if (profileDir && !opts.keepProfile && !profileRemoved) {
      result.errorCode = result.errorCode || ERROR_CODES.CLEANUP_FAILED;
      result.error = result.error || `临时 profile 未能删除：${profileDir}`;
      log('warn', result.error, { profileDir });
    }
    lock.release();
    result.timedOut = timedOut;
    if (timedOut) {
      result.errorCode = ERROR_CODES.TIMEOUT;
      result.error = result.error || `截屏超出硬上限 ${opts.timeoutMs}ms，已强制终止并清理`;
    } else if (captureOk && !result.errorCode) {
      const validation = validateArtifact(opts.out, startedAtMs);
      result.validation = validation;
      if (!validation.ok) {
        result.errorCode = validation.code || ERROR_CODES.EMPTY;
        result.error = validation.reason || '产物校验失败';
      } else {
        result.bytes = validation.bytes;
        result.mtime = validation.mtime;
      }
    } else if (!result.errorCode && !captureOk) {
      result.errorCode = ERROR_CODES.EMPTY;
      result.error = '未生成截图产物';
    }
    if (result.errorCode) result.ok = false;
    else result.ok = true;
    result.finishedAt = new Date().toISOString();
    result.durationMs = Date.now() - startedAtMs;
    log(result.ok ? 'info' : 'error', `截屏${result.ok ? '完成' : '失败'}：${result.errorCode || 'OK'}`, {
      ok: result.ok,
      errorCode: result.errorCode,
      error: result.error,
      url: result.url,
      out: opts.out,
      startedAt,
      finishedAt: result.finishedAt,
      durationMs: result.durationMs,
      browserPid: result.browserPid,
      browserExit: result.browserExit,
      bytes: result.bytes,
      mtime: result.mtime,
      validation: result.validation,
      cleanup: result.cleanup,
      lockPath: result.lockPath,
    });
  }
  return result;
}

module.exports = {
  PROFILE_PREFIX,
  LOCK_PREFIX,
  DEFAULT_TIMEOUT_MS,
  ORPHAN_MIN_AGE_MS,
  ORPHAN_SWEEP_INTERVAL_MS,
  ERROR_CODES,
  EXIT_CODES,
  ScreenshotError,
  CdpConnection,
  exitCodeForErrorCode,
  acquireTaskLock,
  cleanupStaleLocks,
  resolveChromePath,
  chromeCandidates,
  validateArtifact,
  parseWmiDate,
  extractUserDataDir,
  isOwnScreenshotProcess,
  listChromeProcesses,
  killProcessTree,
  sweepOrphans,
  startScreenshotSweeper,
  captureScreenshot,
  abortActiveCaptures,
  taskLockPath,
  createScreenshotLogger,
  redactUrl,
};
