'use strict';

/**
 * 目标「交付目标绑定」（target）的归一化、解析与一致性检测。
 *
 * 背景：长期目标的指导里只写「整合到 8090」，但每次跟进任务都被派到另一个项目
 * （8000 的 ai-corruption）上执行，同一句需求反复说了却不生效。根因是目标本身
 * 没有「可验收的交付对象」，任务指令里也没有硬性的目标地址/验收命令/禁碰目录。
 *
 * 本模块只做纯函数，不碰 Hub 状态与文件系统，方便单测：
 *  - normalizeGoalTarget：校验并归一化目标绑定字段
 *  - targetOf：从 goal 上安全取出绑定
 *  - extractTargets：从自由文本（指导/描述）中提取 URL、端口、目录
 *  - detectTargetConflicts：指导文本与绑定/父目标的一致性告警（方案 4）
 *  - describeTargetLines：生成检查任务指令里的「交付目标（硬性绑定）」块
 *  - parseVerificationVerdict：从跟进结论里解析「验收结论 PASS/FAIL」（方案 1）
 */

const util = require('./util');

const MAX_URL = 500;
const MAX_APP = 120;
const MAX_WORKSPACE = 500;
const MAX_VERIFY_COMMAND = 1000;
const MAX_MARKER = 300;
const MAX_FORBIDDEN = 20;
const MAX_FORBIDDEN_ITEM = 300;

const LIMITS = {
  MAX_URL,
  MAX_APP,
  MAX_WORKSPACE,
  MAX_VERIFY_COMMAND,
  MAX_MARKER,
  MAX_FORBIDDEN,
  MAX_FORBIDDEN_ITEM,
};

function cloneTarget(target) {
  if (!target) return null;
  return {
    url: target.url,
    port: target.port,
    app: target.app || '',
    workspace: target.workspace || '',
    verifyCmd: target.verifyCmd || '',
    marker: target.marker || '',
    forbidden: Array.isArray(target.forbidden) ? [...target.forbidden] : [],
  };
}

/** 从 URL 解析端口（未写端口时按协议给默认值）。 */
function parsePortFromUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.port) return Number(url.port);
    if (url.protocol === 'https:') return 443;
    if (url.protocol === 'http:') return 80;
    return null;
  } catch {
    return null;
  }
}

function isAbsoluteWorkspace(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);
}

function normalizeWorkspace(value) {
  let text = value.trim();
  // 统一去掉末尾分隔符（保留盘符根路径 C:\ 本身）。
  while (text.length > 3 && /[\\/]$/.test(text)) text = text.slice(0, -1);
  return text;
}

function normalizeForbidden(input) {
  let items;
  if (input === undefined || input === null) return [];
  if (typeof input === 'string') items = input.split(/\r?\n/);
  else if (Array.isArray(input)) items = input;
  else return { ok: false, error: 'forbidden 必须是字符串数组或每行一条的文本' };
  const out = [];
  for (const item of items) {
    if (out.length >= MAX_FORBIDDEN) break;
    const text = util.str(item, MAX_FORBIDDEN_ITEM * 4).trim();
    if (!text) continue;
    if (text.length > MAX_FORBIDDEN_ITEM) {
      return { ok: false, error: `forbidden 每条最多 ${MAX_FORBIDDEN_ITEM} 字` };
    }
    if (!out.includes(text)) out.push(text);
  }
  return { ok: true, value: out };
}

/**
 * 归一化目标绑定。传 null / 空串表示「清除绑定」；undefined 表示沿用 base。
 * @param {unknown} input
 * @param {object|null} [base] 已归一化的旧绑定（PATCH 语义）
 * @returns {{ok:true, value: object|null}|{ok:false, error: string}}
 */
function normalizeGoalTarget(input, base = null) {
  if (input === undefined) return { ok: true, value: cloneTarget(base) };
  if (input === null || input === '') return { ok: true, value: null };
  if (!util.isPlainObject(input)) return { ok: false, error: 'target 必须是对象或 null' };

  const prev = util.isPlainObject(base) ? base : {};
  const errors = [];

  const rawUrl = input.url !== undefined ? input.url : prev.url;
  let url = '';
  if (rawUrl !== undefined && rawUrl !== null && rawUrl !== '') {
    if (typeof rawUrl !== 'string') errors.push('target.url 必须是字符串');
    else {
      url = rawUrl.trim();
      if (url.length > MAX_URL) errors.push(`target.url 最多 ${MAX_URL} 个字符`);
      else {
        try {
          const parsed = new URL(url);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            errors.push('target.url 只支持 http/https');
          }
        } catch {
          errors.push('target.url 不是合法 URL');
        }
      }
    }
  }

  let port = null;
  if (input.port !== undefined && input.port !== null && input.port !== '') {
    const num = typeof input.port === 'number' ? input.port : Number(String(input.port).trim());
    if (!Number.isInteger(num) || num < 1 || num > 65535) errors.push('target.port 必须是 1-65535 的整数');
    else port = num;
  } else if (input.port === undefined && prev.port) {
    // 没显式改端口时沿用旧值，但 URL 换端口要跟着换。
    port = prev.port;
  }
  if (!port && url) port = parsePortFromUrl(url);

  const rawApp = input.app !== undefined ? input.app : prev.app;
  const app = util.str(rawApp, MAX_APP).trim();

  const rawWorkspace = input.workspace !== undefined ? input.workspace : prev.workspace;
  let workspace = '';
  if (rawWorkspace !== undefined && rawWorkspace !== null && rawWorkspace !== '') {
    if (typeof rawWorkspace !== 'string') errors.push('target.workspace 必须是字符串');
    else {
      workspace = normalizeWorkspace(rawWorkspace);
      if (workspace.length > MAX_WORKSPACE) errors.push(`target.workspace 最多 ${MAX_WORKSPACE} 个字符`);
      else if (!isAbsoluteWorkspace(workspace)) errors.push('target.workspace 必须是绝对路径（如 C:\\...）');
    }
  }

  const rawVerify = input.verifyCmd !== undefined ? input.verifyCmd : prev.verifyCmd;
  let verifyCmd = '';
  if (rawVerify !== undefined && rawVerify !== null && rawVerify !== '') {
    if (typeof rawVerify !== 'string') errors.push('target.verifyCmd 必须是字符串');
    else {
      verifyCmd = rawVerify.trim();
      if (verifyCmd.length > MAX_VERIFY_COMMAND) errors.push(`target.verifyCmd 最多 ${MAX_VERIFY_COMMAND} 个字符`);
      else if (/[\r\n]/.test(verifyCmd)) errors.push('target.verifyCmd 必须是单行命令');
    }
  }

  const rawMarker = input.marker !== undefined ? input.marker : prev.marker;
  let marker = '';
  if (rawMarker !== undefined && rawMarker !== null && rawMarker !== '') {
    if (typeof rawMarker !== 'string') errors.push('target.marker 必须是字符串');
    else {
      marker = rawMarker.trim();
      if (marker.length > MAX_MARKER) errors.push(`target.marker 最多 ${MAX_MARKER} 个字符`);
    }
  }

  const forbiddenInput = input.forbidden !== undefined ? input.forbidden : prev.forbidden;
  const forbidden = normalizeForbidden(forbiddenInput);
  if (forbidden.ok === false) errors.push(forbidden.error);

  if (errors.length) return { ok: false, error: errors.join('；') };

  if (!url && !app && !workspace && !verifyCmd && !marker && !(forbidden.value || []).length) {
    return { ok: true, value: null };
  }
  return {
    ok: true,
    value: {
      url,
      port: port || null,
      app,
      workspace,
      verifyCmd,
      marker,
      forbidden: forbidden.value || [],
    },
  };
}

/** 从 goal 上取出归一化后的绑定（非法/缺失返回 null）。 */
function targetOf(goal) {
  if (!util.isPlainObject(goal) || !util.isPlainObject(goal.target)) return null;
  const normalized = normalizeGoalTarget(goal.target, null);
  return normalized.ok ? normalized.value : null;
}

function targetLabel(target) {
  if (!target) return '（未绑定）';
  const parts = [];
  if (target.url) parts.push(target.url);
  else if (target.port) parts.push(`端口 ${target.port}`);
  if (target.app) parts.push(target.app);
  return parts.join(' · ') || '（未绑定）';
}

function stripPort(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** child 是否在 parent 目录之内（大小写不敏感）。 */
function pathWithin(child, parent) {
  const a = String(child || '').trim().replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
  const b = String(parent || '').trim().replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}\\`);
}

/**
 * 从自由文本里提取具体的交付对象：URL、端口、Windows 目录。
 * @param {string} text
 * @returns {{urls:string[], ports:number[], paths:string[]}}
 */
function extractTargets(text) {
  const src = typeof text === 'string' ? text : '';
  const urls = [];
  const ports = [];
  const paths = [];
  const add = (list, value) => {
    if (value !== undefined && value !== null && !list.includes(value)) list.push(value);
  };
  for (const match of src.matchAll(/https?:\/\/[^\s"'<>，。；、)|）】\]]+/giu)) {
    add(urls, match[0].replace(/[.,;:]+$/, ''));
  }
  for (const url of urls) {
    const port = parsePortFromUrl(url);
    if (port) add(ports, port);
  }
  for (const match of src.matchAll(/(?:端口|port)\s*[:：=]?\s*(\d{2,5})/giu)) {
    const port = Number(match[1]);
    if (port >= 1 && port <= 65535) add(ports, port);
  }
  for (const match of src.matchAll(/\b(?:127\.0\.0\.1|localhost)\s*[:：]\s*(\d{2,5})/giu)) {
    const port = Number(match[1]);
    if (port >= 1 && port <= 65535) add(ports, port);
  }
  // 用负向后顾排除 URL 里的 `p:/`、`s:/` 这类片段，只认真实盘符目录。
  for (const match of src.matchAll(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>，。；、)|）】\]]+/gu)) {
    add(paths, normalizeWorkspace(match[0]));
  }
  return { urls, ports, paths };
}

/** 把某个提及所在的分句截出来（用于判断「迁移/排除性」语境）。 */
function clauseAround(text, needle) {
  const idx = text.indexOf(needle);
  if (idx < 0) return '';
  const seps = ['。', '；', ';', '\n', '，', ','];
  let start = 0;
  for (const sep of seps) {
    const at = text.lastIndexOf(sep, idx);
    if (at > start) start = at + 1;
  }
  let end = text.length;
  for (const sep of seps) {
    const at = text.indexOf(sep, idx + Math.max(1, needle.length));
    if (at >= 0 && at < end) end = at;
  }
  return text.slice(start, end).trim();
}

// 「把 A 整合/迁移到 B」「A 只是素材来源」「不要动 A」这类分句是在描述背景或下禁令，
// 不是把 A 当成新的交付目标，因此不报漂移。
const BACKGROUND_MENTION_RE = /(整合到|迁移到|搬到|移植到|复制到|同步到|素材|来源|只读|不要|不得|禁止|勿|仅作|只是|已经完成)/u;

/**
 * 指导/描述文本与目标绑定（及父目标绑定）的一致性检测。
 * 只产出告警，不阻止操作：Hub 把告警回给调用方，检查任务指令里也会带上。
 * @param {{goal:object, parentGoal?:object|null, text?:string}} input
 * @returns {Array<{code:string, level:'conflict'|'warning'|'info', message:string}>}
 */
function detectTargetConflicts({ goal, parentGoal = null, text = '' } = {}) {
  const target = targetOf(goal);
  const parentTarget = targetOf(parentGoal);
  const found = extractTargets(text);
  const warnings = [];
  const push = (code, level, message) => {
    if (!warnings.some((item) => item.code === code && item.message === message)) {
      warnings.push({ code, level, message });
    }
  };
  const background = (needle) => BACKGROUND_MENTION_RE.test(clauseAround(text, needle));

  if (target) {
    for (const port of found.ports) {
      if (target.port && port !== target.port && !background(String(port))) {
        push(
          'port-mismatch',
          'conflict',
          `文本里提到端口 ${port}，与目标绑定端口 ${target.port} 不一致；请按绑定执行，不要操作端口 ${port}（发现漂移先报告）。`,
        );
      }
    }
    for (const url of found.urls) {
      const port = parsePortFromUrl(url);
      if (background(url)) continue;
      if (target.port && port && port !== target.port) {
        push(
          'url-mismatch',
          'conflict',
          `文本里出现 ${url}，与目标绑定 ${targetLabel(target)} 不一致；该地址不应作为本目标的交付对象。`,
        );
      } else if (target.url && url !== target.url && stripPort(url) && stripPort(target.url)
        && stripPort(url) !== stripPort(target.url)) {
        push(
          'url-mismatch',
          'conflict',
          `文本里出现 ${url}，与目标绑定 ${targetLabel(target)} 的主机不一致。`,
        );
      }
    }
    if (target.workspace && found.paths.length) {
      for (const dir of found.paths) {
        if (!pathWithin(dir, target.workspace) && !background(dir)) {
          push(
            'workspace-mismatch',
            'warning',
            `文本里提到目录 ${dir}，不在目标绑定目录 ${target.workspace} 之内；请不要改动该目录。`,
          );
        }
      }
    }
  } else if (found.urls.length || found.ports.length || found.paths.length) {
    push(
      'suggest-target-binding',
      'info',
      '该目标还没有绑定交付目标（target），但文本里出现了具体地址/端口/目录；建议给目标补上 target，或拆成绑定该交付物的子目标，避免跟进任务再次跑偏。',
    );
  }

  if (parentTarget) {
    if (!target) {
      push(
        'parent-target-missing',
        'warning',
        `父目标已绑定交付对象 ${targetLabel(parentTarget)}，子目标还没绑定；建议继承父目标或明确写出自己的 target。`,
      );
    } else if ((parentTarget.port && target.port && parentTarget.port !== target.port)
      || (parentTarget.url && target.url && parentTarget.url !== target.url)) {
      push(
        'parent-target-mismatch',
        'warning',
        `子目标绑定 ${targetLabel(target)} 与父目标绑定 ${targetLabel(parentTarget)} 不一致，请确认是否真的有意分叉。`,
      );
    }
  }

  return warnings;
}

/**
 * 检查任务指令里的「交付目标（硬性绑定）」块。
 * @param {object|null} target
 * @returns {string[]}
 */
function describeTargetLines(target) {
  if (!target) return [];
  const lines = [
    '交付目标（硬性绑定，先核对再动手）：',
    `- 目标地址：${target.url || '（未填 URL）'}${target.port ? `（端口 ${target.port}` : ''}${target.app ? `${target.port ? ' · ' : '（'}应用：${target.app}` : ''}${target.port || target.app ? '）' : ''}`,
  ];
  if (target.workspace) lines.push(`- 工作目录：${target.workspace}（只允许改动这个目录）`);
  if (target.verifyCmd) lines.push(`- 验收命令（本次结束前必须执行，并粘贴命令与输出）：${target.verifyCmd}`);
  if (target.marker) lines.push(`- 期望标记：GET ${target.url || '目标地址'} 的响应正文必须包含“${target.marker}”`);
  if (target.forbidden.length) {
    lines.push(`- 禁止触碰：${target.forbidden.join('、')}——只读确认都不做，更不要修改或重启。`);
  }
  lines.push('- 若目标地址/端口/目录与上面不一致（目标漂移），必须立即停止并在结论里报告「目标漂移」，不要改去做别的项目。');
  return lines;
}

/**
 * 把「守卫检查」（Hub 侧探测结果）转成指令行。
 * @param {object|null} health
 * @param {object|null} target
 * @returns {string[]}
 */
function describeGuardLines(health, target) {
  if (!target) return [];
  if (!health || !health.checked) {
    return [
      '目标守卫：本次未执行在线探测（Hub 未探测或目标无 URL）；开工前请先自行 GET 目标地址确认可达且内容正确。',
    ];
  }
  const probe = health.probe || {};
  if (health.ok) {
    return [
      `目标守卫：通过。GET ${target.url} → HTTP ${probe.httpStatus}，${health.markerChecked ? (probe.markerOk ? '期望标记命中' : '期望标记未命中') : '未设期望标记'}，耗时 ${probe.elapsedMs}ms（${health.at}）。`,
    ];
  }
  const detail = probe.error
    ? `请求失败：${probe.error}`
    : `HTTP ${probe.httpStatus}${health.markerChecked && !probe.markerOk ? '，期望标记未命中（页面可能不是目标应用）' : ''}`;
  return [
    `目标守卫：未通过（${detail}）。本次跟进必须先报告「目标不可达/目标漂移」，不得擅自改去其它端口或目录，也不要把目标标记为完成。`,
  ];
}

/** 从跟进结论里解析验收结论（方案 1：验收通过才算完成）。 */
function parseVerificationVerdict(summary) {
  const text = typeof summary === 'string' ? summary : '';
  if (!text) return null;
  const patterns = [
    /验收(?:结论|结果|判定)\s*[:：]?\s*(PASS|FAIL|通过|未通过|不通过|失败)/i,
    /(?:验收)[^\n]{0,60}?(PASS|FAIL)/i,
    /(?:verification|verify)\s*[:：]?\s*(pass|fail)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const verdict = String(match[1]).toLowerCase();
    if (verdict === 'pass' || verdict === '通过') return 'pass';
    if (verdict === 'fail' || verdict === '未通过' || verdict === '不通过' || verdict === '失败') return 'fail';
  }
  return null;
}

module.exports = {
  LIMITS,
  normalizeGoalTarget,
  targetOf,
  targetLabel,
  extractTargets,
  detectTargetConflicts,
  describeTargetLines,
  describeGuardLines,
  parseVerificationVerdict,
  parsePortFromUrl,
  pathWithin,
};
