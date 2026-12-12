'use strict';

/**
 * 任务定时（notBefore）：把「请在 2026-12-03 09:30 执行 …」这类指令里的
 * 未来执行时间识别出来，让任务先排队、到点再派发，而不是立即交给设备。
 *
 * 只识别明确的、带日期或「今天/明天/明早…」的时间，避免把普通叙述里的
 * 数字误判成定时（例如「每天 09:30 跟进」这种是长期目标调度，不是任务）。
 * 全部按 Hub 所在机器的本地时区解释（与用户看到的时钟一致）。
 */

const MIN_LEAD_MS = 60 * 1000; // 至少提前 1 分钟，避免「解析到过去/立刻」的抖动
const MAX_LEAD_MS = 30 * 24 * 60 * 60 * 1000; // 最多提前 30 天

const PERIOD_WORDS = ['上午', '下午', '晚上', '傍晚', '凌晨', '早上'];
const DAY_WORDS = {
  今天: 0,
  今日: 0,
  今晚: 0,
  明天: 1,
  明早: 1,
  明日: 1,
  后天: 2,
};

const DATE_RE = /(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})\s*日?\s*(上午|下午|晚上|傍晚|凌晨|早上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/;
const RELATIVE_RE = /(今天|今日|今晚|明天|明早|明日|后天)\s*(上午|下午|晚上|傍晚|凌晨|早上)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/;

// 历史/复盘文案里的时间不是「定时执行」意图。典型事故：
// 目标跟进/夜间总结的指令正文带上「最后排队原因：定时等待：2026-12-04 09:30 后派发」，
// 整段任务被误排到那个时间（task_k8dpna9i 卡住复盘）。匹配前先剔除这些叙述片段。
const NARRATIVE_NOISE_RE = /(上次结论|上次建议|上次检查|最近检查记录|最近检查|最后排队原因|排队超时|定时等待|检测到指令里的执行时间|结果摘要|最新进度)[^\n。]*/g;

/** 去掉叙述性片段（失败原因/上次结论/排队信息等），只留下真正的任务正文。 */
function stripNarrativeNoise(text) {
  return String(text || '').replace(NARRATIVE_NOISE_RE, ' ');
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** 本地时间格式化成 YYYY-MM-DD HH:mm（给事件/路由原因/UI 用）。 */
function formatScheduledAt(ms) {
  const at = Number(ms);
  if (!Number.isFinite(at) || at <= 0) return '';
  const date = new Date(at);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 把「下午 3:30」这类时段词换算成 24 小时制；无法判断时返回 null。 */
function applyPeriod(hour, minute, period) {
  let h = hour;
  if (period === '下午' || period === '晚上' || period === '傍晚') {
    if (h < 12) h += 12;
  } else if (period === '凌晨') {
    if (h === 12) h = 0;
  } else if (period === '早上' || period === '上午') {
    if (h === 12) h = 0;
  }
  if (!Number.isInteger(h) || h < 0 || h > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  return { hour: h, minute };
}

function buildLocalDate(year, month, day, hour, minute) {
  if (![year, month, day, hour, minute].every((n) => Number.isInteger(n))) return null;
  if (year < 1970 || year > 2100) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const date = new Date(year, month - 1, day, hour, minute, 0, 0);
  // 防御 2 月 30 日之类的非法日期：Date 会进位，这里回读校验。
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

/**
 * 从指令文本里识别一个未来执行时间。
 * @param {string} instruction
 * @param {number} [nowMs]
 * @returns {{ at: number, text: string, source: 'instruction' } | null}
 */
function parseScheduledTime(instruction, nowMs = Date.now()) {
  const raw = String(instruction || '');
  if (!raw) return null;
  // 先剔除「上次结论/最后排队原因/定时等待：…」这类叙述，避免历史时间被当成执行时间。
  const text = stripNarrativeNoise(raw);
  if (!text.trim()) return null;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

  const candidates = [];
  const dateMatch = DATE_RE.exec(text);
  if (dateMatch) {
    const period = applyPeriod(Number(dateMatch[5]), Number(dateMatch[6]), dateMatch[4]);
    const date = period
      ? buildLocalDate(Number(dateMatch[1]), Number(dateMatch[2]), Number(dateMatch[3]), period.hour, period.minute)
      : null;
    if (date) candidates.push({ at: date.getTime(), index: dateMatch.index, text: dateMatch[0] });
  }
  const relMatch = RELATIVE_RE.exec(text);
  if (relMatch) {
    const offset = DAY_WORDS[relMatch[1]];
    const base = new Date(now);
    if (Number.isInteger(offset)) {
      const period = applyPeriod(Number(relMatch[3]), Number(relMatch[4]), relMatch[2]);
      const date = period
        ? buildLocalDate(base.getFullYear(), base.getMonth() + 1, base.getDate() + offset, period.hour, period.minute)
        : null;
      if (date) candidates.push({ at: date.getTime(), index: relMatch.index, text: relMatch[0] });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.index - b.index || a.at - b.at);
  const picked = candidates[0];
  if (!Number.isFinite(picked.at)) return null;
  if (picked.at < now + MIN_LEAD_MS) return null;
  if (picked.at > now + MAX_LEAD_MS) return null;
  return { at: picked.at, text: picked.text, source: 'instruction' };
}

/**
 * 校验/解析显式 notBefore：支持 Date、毫秒数、ISO 8601 字符串、`YYYY-MM-DD HH:mm`。
 * @param {*} value
 * @param {number} [nowMs]
 * @returns {{ ok: boolean, ms: number|null, error?: string }}
 */
function normalizeNotBefore(value, nowMs = Date.now()) {
  if (value === undefined || value === null || value === '') return { ok: true, ms: null };
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  let at = null;
  if (value instanceof Date) {
    at = value.getTime();
  } else if (typeof value === 'number') {
    at = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { ok: true, ms: null };
    const simple = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/.exec(trimmed);
    if (simple) {
      const date = buildLocalDate(
        Number(simple[1]),
        Number(simple[2]),
        Number(simple[3]),
        Number(simple[4]),
        Number(simple[5]),
      );
      at = date ? date.getTime() : NaN;
    } else {
      at = Date.parse(trimmed);
    }
  } else {
    return { ok: false, ms: null, error: 'notBefore 必须是时间字符串、毫秒数或 Date' };
  }
  if (!Number.isFinite(at) || at <= 0) {
    return { ok: false, ms: null, error: 'notBefore 不是合法时间' };
  }
  if (at < now) {
    return { ok: false, ms: null, error: `notBefore 不能早于当前时间（${formatScheduledAt(at)}）` };
  }
  if (at > now + MAX_LEAD_MS) {
    return { ok: false, ms: null, error: 'notBefore 最多只能提前 30 天' };
  }
  return { ok: true, ms: at };
}

module.exports = {
  MIN_LEAD_MS,
  MAX_LEAD_MS,
  formatScheduledAt,
  parseScheduledTime,
  normalizeNotBefore,
};
