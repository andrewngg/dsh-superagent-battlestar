'use strict';

/**
 * 老板批注（review notes）：主人对管家判断的修正。
 *
 * 来源有两处：每日复盘/夜间总结里写下的批注，以及控制台「批注」面板。
 * 本模块只做纯逻辑：请求归一化、持久化容错恢复、上限裁剪、对外 JSON、
 * 以及注入到大脑/夜间复盘/目标跟进三类提示词里的片段生成；不碰 Hub 状态。
 */

const protocol = require('../../shared/protocol.js');
const util = require('./util');

const REVIEW_NOTE_SCOPES = ['goal', 'overview'];
const REVIEW_NOTE_SCOPE_SET = new Set(REVIEW_NOTE_SCOPES);
const REVIEW_NOTE_BLOCK_KINDS = ['progress', 'plan', 'detail', 'approve', 'tasks', 'other'];
const REVIEW_NOTE_BLOCK_KIND_SET = new Set(REVIEW_NOTE_BLOCK_KINDS);
const REVIEW_NOTE_STATUSES = ['open', 'handled'];
const REVIEW_NOTE_STATUS_SET = new Set(REVIEW_NOTE_STATUSES);

const MAX_REVIEW_NOTES = 100;
const MAX_REVIEW_NOTE_TEXT = 2000;
const MAX_REVIEW_NOTE_LABEL = 120;
const MAX_REVIEW_NOTE_GOAL_NAME = 120;
const MAX_REVIEW_NOTE_DATE = 40;
const MAX_REVIEW_NOTE_ID = 80;

const SNAPSHOT_NOTE_LIMIT = 20;
const SNAPSHOT_NOTE_TEXT = 400;
const BRAIN_NOTE_LIMIT = 8;
const BRAIN_NOTE_TEXT = 300;
const GOAL_NOTE_LIMIT = 6;
const NIGHTLY_NOTE_LIMIT = 20;
const NIGHTLY_NOTE_TEXT = 300;

/** 按目标汇总（snapshot / 大脑共用）的默认参数。 */
const SUMMARY_GROUP_LIMIT = 8;
const SUMMARY_PER_GOAL = 3;
const SUMMARY_TEXT_LIMIT = 240;
const SUMMARY_INCLUDE_HANDLED = 2;
/** 大脑提示词里每条批注正文的最大长度。 */
const SUMMARY_BRAIN_TEXT_LIMIT = 280;

function bad(errors) {
  return { ok: false, errors };
}

function textLength(value) {
  return [...value].length;
}

/**
 * 归一化创建/更新批注的请求体。
 * @param {object} input 请求体
 * @param {{partial?: boolean, base?: object|null, goalExists?: ((goalId: string) => boolean)|null}} [options]
 *   partial=true 表示 PATCH 局部更新；base 为现有批注；goalExists 用于校验目标是否存在。
 * @returns {{ok: true, value: object}|{ok: false, errors: string[]}}
 */
function normalizeReviewNoteRequest(input, options = {}) {
  const partial = options.partial === true;
  const base = util.isPlainObject(options.base) ? options.base : {};
  const goalExists = typeof options.goalExists === 'function' ? options.goalExists : null;
  const src = util.isPlainObject(input) ? input : {};
  const errors = [];
  const value = {};

  // 文本：创建时必填；更新时可选，但传了就必须非空且不超长。
  if (src.text !== undefined || !partial) {
    const raw = src.text !== undefined ? src.text : base.text;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) errors.push('批注内容不能为空');
    else if (textLength(text) > MAX_REVIEW_NOTE_TEXT) {
      errors.push(`批注内容最多 ${MAX_REVIEW_NOTE_TEXT} 字`);
    } else {
      value.text = text;
    }
  }

  // goalId：null/空串表示总览批注；只在校验目标存在时查 Map。
  const goalProvided = src.goalId !== undefined || !partial;
  let goalId = null;
  if (goalProvided) {
    const rawGoalId = src.goalId;
    if (rawGoalId !== undefined && rawGoalId !== null && rawGoalId !== '') {
      if (typeof rawGoalId !== 'string') {
        errors.push('goalId 必须是目标 id 字符串或 null');
      } else {
        const trimmed = rawGoalId.trim();
        if (trimmed.length > MAX_REVIEW_NOTE_ID) {
          errors.push(`goalId 最多 ${MAX_REVIEW_NOTE_ID} 个字符`);
        } else if (goalExists && !goalExists(trimmed)) {
          errors.push(`目标不存在：${trimmed}`);
        } else {
          goalId = trimmed;
        }
      }
    }
  } else {
    goalId = util.str(base.goalId, MAX_REVIEW_NOTE_ID) || null;
  }

  // scope：缺省由 goalId 推断；显式 overview 时忽略 goalId。
  let scope;
  if (src.scope !== undefined) {
    if (!REVIEW_NOTE_SCOPE_SET.has(src.scope)) {
      errors.push(`批注范围必须是 ${REVIEW_NOTE_SCOPES.join(' / ')}`);
    } else {
      scope = src.scope;
    }
  } else if (partial) {
    scope = REVIEW_NOTE_SCOPE_SET.has(base.scope) ? base.scope : goalId ? 'goal' : 'overview';
  }
  if (scope === 'overview') goalId = null;
  if (scope === undefined) scope = goalId ? 'goal' : 'overview';
  if (scope === 'goal' && !goalId) errors.push('目标批注必须指定 goalId');
  if (goalProvided || src.scope !== undefined) {
    value.scope = scope;
    value.goalId = goalId;
  }

  // 定位信息：blockKind 是允许的枚举值，blockLabel 是自由文本。
  if (src.blockKind !== undefined) {
    if (src.blockKind === null || src.blockKind === '') value.blockKind = null;
    else if (!REVIEW_NOTE_BLOCK_KIND_SET.has(src.blockKind)) {
      errors.push(`批注位置必须是 ${REVIEW_NOTE_BLOCK_KINDS.join(' / ')}`);
    } else value.blockKind = src.blockKind;
  }
  if (src.blockLabel !== undefined) {
    if (src.blockLabel === null || src.blockLabel === '') value.blockLabel = null;
    else if (typeof src.blockLabel !== 'string') errors.push('blockLabel 必须是字符串或 null');
    else {
      const label = src.blockLabel.trim();
      if (label.length > MAX_REVIEW_NOTE_LABEL) {
        errors.push(`批注定位最多 ${MAX_REVIEW_NOTE_LABEL} 个字符`);
      } else value.blockLabel = label || null;
    }
  }
  if (src.reviewDate !== undefined) {
    if (src.reviewDate === null || src.reviewDate === '') value.reviewDate = null;
    else if (typeof src.reviewDate !== 'string') errors.push('reviewDate 必须是日期字符串或 null');
    else {
      const date = src.reviewDate.trim();
      if (date.length > MAX_REVIEW_NOTE_DATE) {
        errors.push(`reviewDate 最多 ${MAX_REVIEW_NOTE_DATE} 个字符`);
      } else value.reviewDate = date || null;
    }
  }

  // 状态只允许在更新时修改。
  if (src.status !== undefined) {
    if (!REVIEW_NOTE_STATUS_SET.has(src.status)) {
      errors.push(`批注状态必须是 ${REVIEW_NOTE_STATUSES.join(' / ')}`);
    } else value.status = src.status;
  }

  if (errors.length) return bad(errors);
  return { ok: true, value };
}

/** 从持久化数据恢复一条批注；数据损坏时尽量降级，完全不可用返回 null。 */
function restoreReviewNote(raw) {
  if (!util.isPlainObject(raw)) return null;
  const id = util.str(raw.id, MAX_REVIEW_NOTE_ID);
  const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, MAX_REVIEW_NOTE_TEXT) : '';
  if (!id || !text) return null;

  let goalId = util.str(raw.goalId, MAX_REVIEW_NOTE_ID) || null;
  let scope = REVIEW_NOTE_SCOPE_SET.has(raw.scope) ? raw.scope : goalId ? 'goal' : 'overview';
  if (scope === 'overview') goalId = null;
  if (scope === 'goal' && !goalId) scope = 'overview';

  const status = REVIEW_NOTE_STATUS_SET.has(raw.status) ? raw.status : 'open';
  const createdAt = util.str(raw.createdAt, 40) || protocol.nowIso();
  return {
    id,
    scope,
    goalId,
    goalName: util.str(raw.goalName, MAX_REVIEW_NOTE_GOAL_NAME) || null,
    blockKind: REVIEW_NOTE_BLOCK_KIND_SET.has(raw.blockKind) ? raw.blockKind : null,
    blockLabel: util.str(raw.blockLabel, MAX_REVIEW_NOTE_LABEL) || null,
    reviewDate: util.str(raw.reviewDate, MAX_REVIEW_NOTE_DATE) || null,
    text,
    status,
    createdAt,
    updatedAt: util.str(raw.updatedAt, 40) || createdAt,
    handledAt: status === 'handled' ? util.str(raw.handledAt, 40) || createdAt : null,
  };
}

/** 对外 JSON：字段固定，不泄露内部结构。 */
function reviewNoteToJson(note) {
  const src = util.isPlainObject(note) ? note : {};
  return {
    id: src.id || null,
    scope: REVIEW_NOTE_SCOPE_SET.has(src.scope) ? src.scope : 'overview',
    goalId: src.goalId || null,
    goalName: src.goalName || null,
    blockKind: REVIEW_NOTE_BLOCK_KIND_SET.has(src.blockKind) ? src.blockKind : null,
    blockLabel: src.blockLabel || null,
    reviewDate: src.reviewDate || null,
    text: typeof src.text === 'string' ? src.text : '',
    status: REVIEW_NOTE_STATUS_SET.has(src.status) ? src.status : 'open',
    createdAt: src.createdAt || null,
    updatedAt: src.updatedAt || null,
    handledAt: src.handledAt || null,
  };
}

/**
 * 最新在前排序；createdAt 相同毫秒时按数组下标倒序（后写入的在前），保证顺序稳定。
 * @param {Array<object>} notes 内部数组（oldest → newest）
 */
function sortReviewNotesNewestFirst(notes) {
  return util
    .arr(notes)
    .map((note, index) => ({ note, index }))
    .filter((entry) => util.isPlainObject(entry.note) && entry.note.id)
    .sort((a, b) => {
      const byCreated = String(b.note.createdAt || '').localeCompare(String(a.note.createdAt || ''));
      if (byCreated) return byCreated;
      return b.index - a.index;
    })
    .map((entry) => entry.note);
}

/**
 * 裁剪到上限：先丢最旧的已处理批注，再丢最旧的未处理批注。
 * @param {Array<object>} notes oldest → newest
 * @param {number} [max]
 */
function capReviewNotes(notes, max = MAX_REVIEW_NOTES) {
  const limit = util.clampInt(max, MAX_REVIEW_NOTES, 1, MAX_REVIEW_NOTES);
  const list = util.arr(notes).filter(Boolean).slice();
  while (list.length > limit) {
    const handledIndex = list.findIndex((note) => util.isPlainObject(note) && note.status === 'handled');
    list.splice(handledIndex >= 0 ? handledIndex : 0, 1);
  }
  return list;
}

/** /api/snapshot 用的精简批注：最新 20 条，正文截断并带 truncated。 */
function snapshotReviewNotes(notes, options = {}) {
  const limit = util.clampInt(options.limit, SNAPSHOT_NOTE_LIMIT, 1, MAX_REVIEW_NOTES);
  const textLimit = util.clampInt(options.textLimit, SNAPSHOT_NOTE_TEXT, 1, MAX_REVIEW_NOTE_TEXT);
  return sortReviewNotesNewestFirst(notes)
    .slice(0, limit)
    .map((note) => {
      const text = typeof note.text === 'string' ? note.text : '';
      return {
        id: note.id,
        scope: note.scope,
        goalId: note.goalId || null,
        goalName: note.goalName || null,
        blockKind: note.blockKind || null,
        blockLabel: note.blockLabel || null,
        reviewDate: note.reviewDate || null,
        text: util.truncate(text, textLimit),
        truncated: text.length > textLimit,
        status: note.status,
        createdAt: note.createdAt || null,
        updatedAt: note.updatedAt || null,
        handledAt: note.handledAt || null,
      };
    });
}

/** 大脑快照用：只喂未处理批注，最新 8 条，正文截断到 300 字。 */
function brainReviewNotes(notes, options = {}) {
  const limit = util.clampInt(options.limit, BRAIN_NOTE_LIMIT, 1, MAX_REVIEW_NOTES);
  const textLimit = util.clampInt(options.textLimit, BRAIN_NOTE_TEXT, 1, MAX_REVIEW_NOTE_TEXT);
  return sortReviewNotesNewestFirst(notes)
    .filter((note) => note.status === 'open')
    .slice(0, limit)
    .map((note) => ({
      goalName: note.goalName || null,
      blockLabel: note.blockLabel || null,
      text: util.truncate(note.text || '', textLimit),
      at: note.createdAt || null,
    }));
}

/**
 * 按目标汇总老板批注：目标批注按 goalId 分组，其余归入总览。
 * 每组给出未处理/已处理计数（全量），items 为最新若干条（未处理在前、已处理在后）。
 * 排序：仍有未处理批注的组优先，其次按最近更新时间倒序；最多返回 groupLimit 组。
 * @param {Array<object>} notes 内部批注数组（oldest → newest）
 * @param {{groupLimit?:number, perGoal?:number, textLimit?:number, includeHandled?:number}} [options]
 * @returns {Array<object>}
 */
function summarizeReviewNotesByGoal(notes, options = {}) {
  const groupLimit = util.clampInt(options.groupLimit, SUMMARY_GROUP_LIMIT, 1, MAX_REVIEW_NOTES);
  const perGoal = util.clampInt(options.perGoal, SUMMARY_PER_GOAL, 1, MAX_REVIEW_NOTES);
  const textLimit = util.clampInt(options.textLimit, SUMMARY_TEXT_LIMIT, 1, MAX_REVIEW_NOTE_TEXT);
  const includeHandled = util.clampInt(options.includeHandled, SUMMARY_INCLUDE_HANDLED, 0, MAX_REVIEW_NOTES);
  const groups = new Map();
  for (const note of sortReviewNotesNewestFirst(notes)) {
    const key = note.scope === 'goal' && note.goalId ? `goal:${note.goalId}` : 'overview';
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        goalId: key === 'overview' ? null : note.goalId,
        goalName: key === 'overview'
          ? null
          : (util.str(note.goalName, MAX_REVIEW_NOTE_GOAL_NAME) || note.goalId),
        openCount: 0,
        handledCount: 0,
        latestAt: null,
        open: [],
        handled: [],
      };
      groups.set(key, group);
    }
    if (note.status === 'handled') {
      group.handledCount += 1;
      if (group.handled.length < includeHandled) group.handled.push(note);
    } else {
      group.openCount += 1;
      if (group.open.length < perGoal) group.open.push(note);
    }
    const at = note.updatedAt || note.createdAt || null;
    if (at && (!group.latestAt || String(at).localeCompare(String(group.latestAt)) > 0)) {
      group.latestAt = at;
    }
  }
  const ordered = [...groups.values()].sort((a, b) => {
    const byOpen = (b.openCount > 0 ? 1 : 0) - (a.openCount > 0 ? 1 : 0);
    if (byOpen) return byOpen;
    const byLatest = String(b.latestAt || '').localeCompare(String(a.latestAt || ''));
    if (byLatest) return byLatest;
    return String(a.key).localeCompare(String(b.key));
  });
  return ordered.slice(0, groupLimit).map((group) => ({
    key: group.key,
    goalId: group.goalId,
    goalName: group.goalName,
    openCount: group.openCount,
    handledCount: group.handledCount,
    latestAt: group.latestAt,
    items: [...group.open, ...group.handled].map((note) => {
      const text = typeof note.text === 'string' ? note.text : '';
      return {
        id: note.id,
        text: util.truncate(text, textLimit),
        truncated: text.length > textLimit,
        blockLabel: note.blockLabel || null,
        blockKind: note.blockKind || null,
        at: note.createdAt || null,
        status: note.status === 'handled' ? 'handled' : 'open',
      };
    }),
  }));
}

/**
 * 大脑提示词片段：按目标汇总的老板批注，放在「长期目标」之前，提示模型优先响应。
 * @param {Array<object>} groups summarizeReviewNotesByGoal() 的结果
 * @returns {string[]}
 */
function buildBrainReviewSummaryLines(groups) {
  const list = util
    .arr(groups)
    .filter((group) => util.isPlainObject(group) && util.arr(group.items).length);
  if (!list.length) return [];
  const lines = ['', '## 老板的批注（按目标汇总；这是主人对你判断的修正，必须优先响应）'];
  for (const group of list) {
    const openCount = Number.isFinite(Number(group.openCount)) ? Math.max(0, Math.trunc(Number(group.openCount))) : 0;
    const handledCount = Number.isFinite(Number(group.handledCount)) ? Math.max(0, Math.trunc(Number(group.handledCount))) : 0;
    const goalName = util.str(group.goalName, MAX_REVIEW_NOTE_GOAL_NAME)
      || util.str(group.goalId, MAX_REVIEW_NOTE_ID);
    if (group.key === 'overview' || !goalName) {
      lines.push('### 总览（全局方向）');
    } else {
      lines.push(`### ${goalName}（${openCount} 条未处理 / ${handledCount} 条已处理）`);
    }
    for (const item of util.arr(group.items)) {
      if (!util.isPlainObject(item)) continue;
      const text = util.truncate(item.text || '', SUMMARY_BRAIN_TEXT_LIMIT);
      if (!text) continue;
      const label = util.str(item.blockLabel, MAX_REVIEW_NOTE_LABEL)
        || util.str(item.blockKind, 40)
        || '批注';
      lines.push(`- [${label}] ${text}${item.at ? `（${item.at}）` : ''}`);
    }
  }
  return lines;
}

/** 大脑提示词片段：主人对你判断的修正，必须优先响应。 */
function buildBrainReviewNotesLines(notes) {
  const list = util.arr(notes).filter((note) => util.isPlainObject(note) && util.str(note.text, MAX_REVIEW_NOTE_TEXT));
  if (!list.length) return [];
  const lines = ['', '## 老板的批注（来自每日复盘；这是主人对你判断的修正，必须优先响应）'];
  list.forEach((note, index) => {
    const target = note.goalName || note.blockLabel || '整体';
    const at = note.at ? `（${note.at}）` : '';
    lines.push(`${index + 1}. ${target}：${util.truncate(note.text, BRAIN_NOTE_TEXT)}${at}`);
  });
  return lines;
}

/** 夜间复盘指令片段：按目标分组列出未处理批注，要求逐条回应且不破坏五段结构。 */
function buildNightlyReviewNotesLines(notes, options = {}) {
  const limit = util.clampInt(options.limit, NIGHTLY_NOTE_LIMIT, 1, MAX_REVIEW_NOTES);
  const open = sortReviewNotesNewestFirst(notes)
    .filter((note) => note.status === 'open')
    .slice(0, limit);
  if (!open.length) return [];

  const groups = new Map();
  for (const note of open) {
    const key = note.scope === 'goal' && note.goalId ? note.goalId : '__overview__';
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        goalName: key === '__overview__' ? null : note.goalName || note.goalId,
        notes: [],
      });
    }
    groups.get(key).notes.push(note);
  }

  const lines = ['', `## 老板的批注（${open.length} 条未处理；来自每日复盘，必须逐条回应）`];
  for (const group of groups.values()) {
    lines.push(
      group.key === '__overview__'
        ? '### 总览批注（针对全局方向）'
        : `### 目标：${util.truncate(group.goalName, 80)}`,
    );
    for (const note of group.notes) {
      const meta = [note.createdAt, note.blockLabel || note.blockKind].filter(Boolean).join('｜');
      lines.push(`- ${meta ? `${meta}：` : ''}${util.truncate(note.text, NIGHTLY_NOTE_TEXT)}`);
    }
  }
  lines.push(
    '回应要求：上面每条批注都要在本轮总结里给出「采纳 / 不采纳 + 对应调整」；采纳的写进目标下一步细节，保持下面五段结构不变。',
  );
  return lines;
}

/** 目标跟进指令片段：只列该目标未处理批注，最多 6 条。 */
function buildGoalReviewNotesLines(notes, options = {}) {
  const limit = util.clampInt(options.limit, GOAL_NOTE_LIMIT, 1, GOAL_NOTE_LIMIT);
  const textLimit = util.clampInt(options.textLimit, BRAIN_NOTE_TEXT, 1, MAX_REVIEW_NOTE_TEXT);
  const open = sortReviewNotesNewestFirst(notes)
    .filter((note) => note.status === 'open')
    .slice(0, limit);
  if (!open.length) return [];
  return [
    `老板的批注（${open.length} 条未处理；这是主人对你判断的修正，必须逐条回应：采纳/不采纳 + 对应调整）`,
    ...open.map((note) => `- ${note.createdAt}：${util.truncate(note.text, textLimit)}`),
  ];
}

module.exports = {
  REVIEW_NOTE_SCOPES,
  REVIEW_NOTE_BLOCK_KINDS,
  REVIEW_NOTE_STATUSES,
  MAX_REVIEW_NOTES,
  MAX_REVIEW_NOTE_TEXT,
  MAX_REVIEW_NOTE_LABEL,
  MAX_REVIEW_NOTE_GOAL_NAME,
  MAX_REVIEW_NOTE_DATE,
  MAX_REVIEW_NOTE_ID,
  SNAPSHOT_NOTE_LIMIT,
  SNAPSHOT_NOTE_TEXT,
  BRAIN_NOTE_LIMIT,
  BRAIN_NOTE_TEXT,
  GOAL_NOTE_LIMIT,
  NIGHTLY_NOTE_LIMIT,
  NIGHTLY_NOTE_TEXT,
  normalizeReviewNoteRequest,
  restoreReviewNote,
  reviewNoteToJson,
  sortReviewNotesNewestFirst,
  capReviewNotes,
  snapshotReviewNotes,
  brainReviewNotes,
  summarizeReviewNotesByGoal,
  buildBrainReviewSummaryLines,
  buildBrainReviewNotesLines,
  buildNightlyReviewNotesLines,
  buildGoalReviewNotesLines,
};
