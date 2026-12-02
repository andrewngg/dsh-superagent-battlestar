'use strict';

/**
 * 网页服务自动发现（母机侧）。
 *
 * 目的：设备代理运行在母机上，能直接看到母机上的监听端口；把其中像「网页服务」的
 * 端口探测出来，随心跳上报给 Hub，控制台里就能一键打开各服务的网页，不用手动登记。
 *
 * 判定方式：
 *   1. netstat -ano -p tcp 找出 LISTENING 的端口（本机回环/全部网卡）；
 *   2. 只保留监听在 127.0.0.1 / 0.0.0.0 / :: / ::1 的端口；
 *   3. 用极短的 HTTP GET 探一下，能回 HTTP 响应的才认为是网页服务；
 *   4. 名称优先取页面 <title>，其次取已知端口/已知页面文案，最后用进程名兜底。
 *
 * 纯函数（parseNetstatListeners / parseTasklistCsv / titleFromHtml / nameFromProbe）
 * 单独导出，方便测试；discoverWebServices 支持注入命令执行与探测函数，测试不真的起进程。
 */

const { execFile } = require('node:child_process');
const http = require('node:http');

const MAX_SERVICES = 12;
const MAX_NAME_LENGTH = 40;
const DEFAULT_PROBE_TIMEOUT_MS = 900;
const MAX_PROBE_BYTES = 16 * 1024;

// 监听地址只接受「全部网卡」或本机回环，避免把仅内网某地址绑定的端口误判。
const CANDIDATE_HOSTS = new Set(['0.0.0.0', '127.0.0.1', '::', '::1']);

// 页面没有标题时的常见端口兜底名称。
const KNOWN_PORTS = new Map([
  [7317, 'BattleStar Hub'],
  [8188, 'ComfyUI'],
  [11434, 'Ollama'],
  [3000, '本地网页服务'],
  [5000, '本地网页服务'],
  [5173, '前端开发服务器'],
  [8080, '本地网页服务'],
  [8888, 'Jupyter'],
]);

function runFile(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        windowsHide: true,
        timeout: options.timeoutMs || 8000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ''));
      },
    );
  });
}

function stripBrackets(host) {
  return String(host || '').replace(/^\[|\]$/g, '');
}

/** 解析 `netstat -ano -p tcp` 的 LISTENING 行。 */
function parseNetstatListeners(output) {
  const out = [];
  const seen = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!match) continue;
    const host = stripBrackets(match[1]);
    const port = Number(match[2]);
    const pid = Number(match[3]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!Number.isInteger(pid) || pid < 1) continue;
    if (!CANDIDATE_HOSTS.has(host)) continue;
    const key = `${pid}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ host, port, pid });
  }
  return out;
}

/** 解析 `tasklist /FO CSV /NH`（"Image Name","PID",...）。 */
function parseTasklistCsv(output) {
  const map = new Map();
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^"([^"]+)","(\d+)"/.exec(line.trim());
    if (!match) continue;
    const pid = Number(match[2]);
    if (Number.isInteger(pid) && pid > 0) map.set(pid, match[1]);
  }
  return map;
}

function titleFromHtml(html) {
  const match = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(String(html || ''));
  if (!match) return null;
  const title = match[1]
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return title ? title.slice(0, MAX_NAME_LENGTH) : null;
}

function cleanProcessName(value) {
  return String(value || '')
    .replace(/\.exe$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

/** 给探测结果起一个可读名称（页面标题优先，其次已知端口/页面文案，最后进程名）。 */
function nameFromProbe(port, probe, processName) {
  const title = titleFromHtml(probe && probe.body);
  if (title) return title;
  const body = String((probe && probe.body) || '');
  if (/^ollama is running/im.test(body)) return 'Ollama';
  if (KNOWN_PORTS.has(port)) return KNOWN_PORTS.get(port);
  const proc = cleanProcessName(processName);
  if (proc) return `${proc} :${port}`;
  return `网页服务 :${port}`;
}

function probeHttp(port, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_PROBE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = http.get(
        { host: '127.0.0.1', port, path: '/', timeout: timeoutMs, headers: { host: `127.0.0.1:${port}` } },
        (res) => {
          let body = '';
          let bytes = 0;
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (bytes >= MAX_PROBE_BYTES) return;
            bytes += chunk.length;
            body += chunk.slice(0, Math.max(0, MAX_PROBE_BYTES - (bytes - chunk.length)));
          });
          res.on('end', () => finish({
            statusCode: res.statusCode,
            headers: res.headers || {},
            body,
          }));
          res.on('error', () => finish(null));
        },
      );
      req.on('timeout', () => {
        req.destroy();
        finish(null);
      });
      req.on('error', () => finish(null));
    } catch {
      finish(null);
    }
  });
}

function toService(port, probe, processName) {
  const name = nameFromProbe(port, probe, processName);
  return { name, port, scheme: 'http', path: '' };
}

/**
 * 发现本机正在运行的网页服务。
 * @param {object} [options]
 * @param {string} [options.platform] 覆盖 process.platform（测试用）
 * @param {Function} [options.run] 命令执行器 (command,args) => Promise<string>
 * @param {Function} [options.probe] HTTP 探测器 (port) => Promise<object|null>
 * @param {number} [options.timeoutMs] 单个端口探测超时
 * @param {number} [options.maxServices] 最多返回条数
 */
async function discoverWebServices(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') return [];
  const run = options.run || runFile;
  const probe = options.probe || probeHttp;
  const maxServices = Math.max(1, Math.min(MAX_SERVICES, Number(options.maxServices) || MAX_SERVICES));

  const netstat = await run('netstat', ['-ano', '-p', 'tcp']);
  const listeners = parseNetstatListeners(netstat);
  if (!listeners.length) return [];

  let tasklist = '';
  try {
    tasklist = await run('tasklist', ['/FO', 'CSV', '/NH']);
  } catch {
    tasklist = '';
  }
  const processByPid = parseTasklistCsv(tasklist);

  const byPort = new Map();
  for (const listener of listeners) {
    if (!byPort.has(listener.port)) byPort.set(listener.port, listener);
  }

  const ports = [...byPort.keys()].sort((a, b) => a - b);
  const services = [];
  // 控制并发，避免一次探测几十个端口拖慢心跳。
  const concurrency = 8;
  for (let i = 0; i < ports.length && services.length < maxServices; i += concurrency) {
    const batch = ports.slice(i, i + concurrency);
    const results = await Promise.all(batch.map(async (port) => {
      const listener = byPort.get(port);
      const info = await probe(port, { timeoutMs: options.timeoutMs || DEFAULT_PROBE_TIMEOUT_MS });
      if (!info) return null;
      return toService(port, info, processByPid.get(listener.pid));
    }));
    for (const item of results) {
      if (item && services.length < maxServices) services.push(item);
    }
  }
  return services;
}

module.exports = {
  MAX_SERVICES,
  MAX_NAME_LENGTH,
  CANDIDATE_HOSTS,
  KNOWN_PORTS,
  parseNetstatListeners,
  parseTasklistCsv,
  titleFromHtml,
  nameFromProbe,
  probeHttp,
  discoverWebServices,
};
