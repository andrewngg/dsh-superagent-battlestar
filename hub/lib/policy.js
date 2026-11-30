'use strict';

/**
 * 版本化自主策略（P0-1）。
 *
 * 背景：大脑的动作白名单是「代码里写死的枚举」——它回答「能做什么」，
 * 但不回答「这件事现在允许自动做吗」。原型（dsh-superagent-prototype）
 * 用版本化 Policy + accept mode（off / observe / auto）来回答后者：
 *  - 规则可逐条切换 auto（直接执行）与 observe（只记「本会执行」）；
 *  - 每次策略变更都留下不可变版本号，决策与任务授权记录当时的版本；
 *  - observe 不是禁用：评估照常，只是不落地。
 *
 * 本模块只做纯函数（无 I/O、无 Hub 依赖），Hub 负责存储与广播。
 * 数据结构：
 *   {
 *     version: 3,                  // 每次实际变更 +1
 *     updatedAt: '2026-...',
 *     mode: 'auto' | 'observe',    // 规则缺省时的兜底模式
 *     rules: [{ id, action, enabled, mode, note }],
 *     history: [{ version, at, by, mode, changed: ['create_task', ...] }],
 *   }
 * 规则 key = 动作名（retry_task / create_task / ...），一次裁定只看一条规则。
 */

const util = require('./util');

/** 策略支持的模式：auto=自动执行，observe=只记录不执行（观察学习）。 */
const POLICY_MODES = ['auto', 'observe'];

/** 可被策略约束的大脑动作（与 brain.js 的 BRAIN_ACTIONS 中会动手的那部分一致）。 */
const POLICY_ACTIONS = [
  'retry_task',
  'resume_thread',
  'update_task',
  'link_task',
  'create_task',
  'consult_worker',
  'remember',
];

const ACTION_LABELS = {
  retry_task: '重试任务',
  resume_thread: '续做任务',
  update_task: '调整任务',
  link_task: '关联目标',
  create_task: '主动新建任务',
  consult_worker: '咨询设备',
  remember: '写入长期记忆',
};

/** 风险分级：只用于界面提示与默认值，不参与授权（授权只看 enabled + mode）。 */
const ACTION_RISK = {
  retry_task: 'low',
  resume_thread: 'low',
  update_task: 'low',
  link_task: 'low',
  create_task: 'high',
  consult_worker: 'low',
  remember: 'low',
};

const MAX_RULES = 20;
const MAX_NOTE = 200;
const MAX_HISTORY = 20;
const DEFAULT_VERSION = 1;

function defaultPolicy() {
  return {
    version: DEFAULT_VERSION,
    updatedAt: null,
    mode: 'auto',
    // 默认「能自主动手就自主驱动」：全部自动，但策略本身可随时逐条收紧为 observe。
    rules: POLICY_ACTIONS.map((action) => ({
      id: `brain.${action}`,
      action,
      enabled: true,
      mode: 'auto',
      note: '',
    })),
    history: [],
  };
}

function clonePolicy(policy) {
  return JSON.parse(JSON.stringify(policy));
}

function actionLabel(action) {
  return ACTION_LABELS[action] || action;
}

function riskOf(action) {
  return ACTION_RISK[action] || 'low';
}

function isPolicyAction(action) {
  return POLICY_ACTIONS.includes(action);
}

function policyVersion(policy) {
  const version = policy && Number.isFinite(Number(policy.version)) ? Math.trunc(Number(policy.version)) : DEFAULT_VERSION;
  return Math.max(DEFAULT_VERSION, version);
}

function rulesMap(policy) {
  const map = new Map();
  if (policy && Array.isArray(policy.rules)) {
    for (const rule of policy.rules) {
      if (rule && isPolicyAction(rule.action)) map.set(rule.action, rule);
    }
  }
  return map;
}

/** 找某个动作对应的规则（找不到时返回 null，由 evaluateAction 用兜底模式）。 */
function findRule(policy, action) {
  return rulesMap(policy).get(action) || null;
}

/**
 * 评估一条动作是否被策略允许自动执行。
 * @param {object} policy
 * @param {string} action
 * @returns {{action:string, allowed:boolean, mode:'auto'|'observe', ruleId:string|null, policyVersion:number, reason:string}}
 */
function evaluateAction(policy, action) {
  const version = policyVersion(policy);
  const fallback = POLICY_MODES.includes(policy && policy.mode) ? policy.mode : 'auto';
  const rule = findRule(policy, action);
  if (!isPolicyAction(action)) {
    return {
      action,
      allowed: false,
      mode: 'observe',
      ruleId: null,
      policyVersion: version,
      reason: `动作不在策略白名单（v${version}）`,
    };
  }
  if (rule && rule.enabled === false) {
    return {
      action,
      allowed: false,
      mode: 'observe',
      ruleId: rule.id,
      policyVersion: version,
      reason: `策略已停用「${actionLabel(action)}」（v${version}）`,
    };
  }
  // 全局模式是上限：只要全局或该条规则任一不是 auto，就只观察不执行。
  const ruleMode = rule && POLICY_MODES.includes(rule.mode) ? rule.mode : fallback;
  const mode = fallback === 'auto' && ruleMode === 'auto' ? 'auto' : 'observe';
  if (mode !== 'auto') {
    return {
      action,
      allowed: false,
      mode: 'observe',
      ruleId: rule ? rule.id : null,
      policyVersion: version,
      reason:
        fallback !== 'auto'
          ? `全局观察模式：只记录不执行「${actionLabel(action)}」（v${version}）`
          : `策略观察模式：只记录不执行「${actionLabel(action)}」（v${version}）`,
    };
  }
  return {
    action,
    allowed: true,
    mode: 'auto',
    ruleId: rule ? rule.id : null,
    policyVersion: version,
    reason: rule ? `策略允许自动执行「${actionLabel(action)}」（v${version}）` : `按默认策略自动执行（v${version}）`,
  };
}

function normalizeMode(value, fallback = 'auto') {
  return POLICY_MODES.includes(value) ? value : fallback;
}

function normalizeRule(raw, action, previous = null) {
  const src = util.isPlainObject(raw) ? raw : {};
  const prev = util.isPlainObject(previous) ? previous : {};
  return {
    id: `brain.${action}`,
    action,
    enabled: src.enabled !== undefined ? src.enabled !== false : prev.enabled !== false,
    mode: normalizeMode(src.mode !== undefined ? src.mode : prev.mode, 'auto'),
    note: util.str(src.note !== undefined ? src.note : prev.note, MAX_NOTE).trim(),
  };
}

/** 容错恢复：未知字段丢弃，缺失的动作按默认规则补齐（升级后行为不变）。 */
function restorePolicy(raw) {
  const base = defaultPolicy();
  if (!util.isPlainObject(raw)) return base;
  const previousRules = new Map();
  if (Array.isArray(raw.rules)) {
    for (const rule of raw.rules) {
      if (util.isPlainObject(rule) && isPolicyAction(rule.action)) previousRules.set(rule.action, rule);
    }
  }
  const policy = {
    version: policyVersion(raw),
    updatedAt: util.str(raw.updatedAt, 40) || null,
    mode: normalizeMode(raw.mode, 'auto'),
    rules: POLICY_ACTIONS.map((action) => normalizeRule(previousRules.get(action), action, base.rules.find((r) => r.action === action))),
    history: [],
  };
  policy.history = (Array.isArray(raw.history) ? raw.history : [])
    .filter(util.isPlainObject)
    .slice(-MAX_HISTORY)
    .map((item) => ({
      version: Number.isFinite(Number(item.version)) ? Math.trunc(Number(item.version)) : policy.version,
      at: util.str(item.at, 40) || null,
      by: util.str(item.by, 40) || 'owner',
      mode: normalizeMode(item.mode, policy.mode),
      changed: util.arr(item.changed).map((name) => util.str(name, 40)).filter(Boolean).slice(0, MAX_RULES),
    }));
  return policy;
}

function policyToJson(policy) {
  const src = util.isPlainObject(policy) ? policy : defaultPolicy();
  return {
    version: policyVersion(src),
    updatedAt: src.updatedAt || null,
    mode: normalizeMode(src.mode, 'auto'),
    rules: POLICY_ACTIONS.map((action) => {
      const rule = findRule(src, action) || { enabled: true, mode: 'auto', note: '' };
      return {
        id: `brain.${action}`,
        action,
        label: actionLabel(action),
        risk: riskOf(action),
        enabled: rule.enabled !== false,
        mode: normalizeMode(rule.mode, 'auto'),
        note: util.str(rule.note, MAX_NOTE),
      };
    }),
    history: (Array.isArray(src.history) ? src.history : []).map((item) => ({ ...item })),
  };
}

/**
 * 校验用户提交的策略补丁。
 * @param {unknown} patch {mode?, rules?: [{action, enabled?, mode?, note?}], }
 * @returns {{ok:boolean, errors:string[], value:object|null}}
 */
function validatePolicyPatch(patch) {
  const src = util.isPlainObject(patch) ? patch : {};
  const errors = [];
  const value = {};
  if (src.mode !== undefined) {
    if (!POLICY_MODES.includes(src.mode)) errors.push(`mode 只能是 ${POLICY_MODES.join(' / ')}`);
    else value.mode = src.mode;
  }
  if (src.rules !== undefined) {
    if (!Array.isArray(src.rules)) {
      errors.push('rules 必须是数组');
    } else if (src.rules.length > MAX_RULES) {
      errors.push(`rules 最多 ${MAX_RULES} 条`);
    } else {
      const rules = [];
      const seen = new Set();
      for (const raw of src.rules) {
        if (!util.isPlainObject(raw)) {
          errors.push('rules 里每一项都必须是对象');
          continue;
        }
        const action = util.str(raw.action, 40);
        if (!isPolicyAction(action)) {
          errors.push(`未知动作：${action || '(空)'}`);
          continue;
        }
        if (seen.has(action)) {
          errors.push(`动作重复：${action}`);
          continue;
        }
        seen.add(action);
        const rule = { action };
        if (raw.enabled !== undefined) {
          if (typeof raw.enabled !== 'boolean') errors.push(`${action}.enabled 必须是布尔值`);
          else rule.enabled = raw.enabled;
        }
        if (raw.mode !== undefined) {
          if (!POLICY_MODES.includes(raw.mode)) errors.push(`${action}.mode 只能是 ${POLICY_MODES.join(' / ')}`);
          else rule.mode = raw.mode;
        }
        if (raw.note !== undefined) rule.note = util.str(raw.note, MAX_NOTE).trim();
        rules.push(rule);
      }
      value.rules = rules;
    }
  }
  const unknown = Object.keys(src).filter((key) => !['mode', 'rules'].includes(key));
  if (unknown.length) errors.push(`不支持的字段：${unknown.join('、')}`);
  return { ok: errors.length === 0, errors, value: errors.length ? null : value };
}

/**
 * 应用补丁：只改真正变化的字段；有变化才 +1 版本并记一条历史。
 * @param {object} policy
 * @param {{mode?:string, rules?:Array}} patch 已通过 validatePolicyPatch
 * @param {{now?:string, by?:string}} [meta]
 * @returns {{policy:object, changed:boolean, changedActions:string[], previous:object}}
 */
function applyPolicyPatch(policy, patch, meta = {}) {
  const previous = clonePolicy(util.isPlainObject(policy) ? policy : defaultPolicy());
  const next = clonePolicy(previous);
  const changedActions = new Set();
  if (patch.mode !== undefined && patch.mode !== next.mode) {
    next.mode = patch.mode;
    changedActions.add('*');
  }
  const byAction = rulesMap(next);
  for (const incoming of util.arr(patch.rules)) {
    const rule = byAction.get(incoming.action);
    if (!rule) continue;
    if (incoming.enabled !== undefined && incoming.enabled !== rule.enabled) {
      rule.enabled = incoming.enabled;
      changedActions.add(incoming.action);
    }
    if (incoming.mode !== undefined && incoming.mode !== rule.mode) {
      rule.mode = incoming.mode;
      changedActions.add(incoming.action);
    }
    if (incoming.note !== undefined && incoming.note !== rule.note) {
      rule.note = incoming.note;
      changedActions.add(incoming.action);
    }
  }
  if (!changedActions.size) return { policy: previous, changed: false, changedActions: [], previous };
  next.version = policyVersion(previous) + 1;
  next.updatedAt = meta.now || new Date().toISOString();
  next.history = [
    ...(Array.isArray(next.history) ? next.history : []),
    {
      version: next.version,
      at: next.updatedAt,
      by: util.str(meta.by, 40) || 'owner',
      mode: next.mode,
      changed: [...changedActions],
    },
  ].slice(-MAX_HISTORY);
  return { policy: next, changed: true, changedActions: [...changedActions], previous };
}

module.exports = {
  POLICY_MODES,
  POLICY_ACTIONS,
  ACTION_LABELS,
  ACTION_RISK,
  MAX_HISTORY,
  defaultPolicy,
  clonePolicy,
  restorePolicy,
  policyToJson,
  policyVersion,
  findRule,
  evaluateAction,
  validatePolicyPatch,
  applyPolicyPatch,
  actionLabel,
  riskOf,
  isPolicyAction,
};
