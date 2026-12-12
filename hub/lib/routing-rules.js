'use strict';

/**
 * 条件路由规则（Custom Routing Rules）
 *
 * 目的：让「什么样的任务交给哪台设备 / 用什么技能 / 要不要串成流水线」变成
 * 可编辑的规则文件，而不是写死在 Hub 代码里。规则文件默认位于
 * `<dataDir>/routing-rules.json`，Hub 每次建任务前按 mtime 热加载，
 * 改文件即生效（不需要重启）。
 *
 * 规则形状：
 * {
 *   "version": 1,
 *   "rules": [
 *     {
 *       "id": "coding-pipeline",
 *       "name": "写代码：本地程序员 → API 一审 → API 二审",
 *       "enabled": true,
 *       "when": {
 *         "instruction": "写|改|修|实现|重构",      // 正则（不区分大小写）
 *         "project": ["demo-project"],               // 可选：项目名精确匹配
 *         "sources": ["user", "brain"],              // 可选：user/brain/plan/system
 *         "minChars": 8                              // 可选：指令长度下限
 *       },
 *       "apply": {                                   // 只改路由，不拆流水线
 *         "requirements": { "deviceId": "dev_x", "skills": ["programmer"] },
 *         "priority": 4,
 *         "timeoutSec": 1200
 *       },
 *       "pipeline": {                                // 或：自动串成顺序流水线
 *         "workdir": "C:/work/{{taskId}}",
 *         "steps": [
 *           { "name": "本地编程", "instruction": "{{instruction}}", "requirements": { "deviceId": "dev_x", "skills": ["programmer"] }, "timeoutSec": 1800 },
 *           { "name": "API 一审", "instruction": "...", "requirements": { "deviceId": "dev_x", "model": "deepseek-chat" }, "timeoutSec": 900 }
 *         ]
 *       }
 *     }
 *   ]
 * }
 *
 * 模板变量：{{instruction}} 原始指令 / {{workdir}} 工作目录 / {{taskId}} 父任务 ID /
 * {{goalId}} 长期目标 ID / {{ruleId}} 规则 ID。认不出的变量原样保留。
 */

const fs = require('node:fs');

const MAX_RULES = 50;
const MAX_STEPS = 6;
const MAX_NAME = 60;
const MAX_ID = 64;
const MAX_PATTERN = 500;
const MAX_INSTRUCTION = 6000;
const MAX_WORKDIR = 300;
const SOURCES = new Set(['user', 'brain', 'plan', 'system']);
const REQUIREMENT_KEYS = new Set([
  'deviceId',
  'model',
  'profile',
  'skills',
  'tags',
  'project',
  'hint',
  'gateway',
]);
const MIN_TIMEOUT_SEC = 30;
const MAX_TIMEOUT_SEC = 86400;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === '') return [];
  return [value];
}

function cleanText(value, max) {
  const out = String(value === undefined || value === null ? '' : value).trim();
  return out.length > max ? out.slice(0, max) : out;
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** 编译 when.instruction 正则；非法时返回 null 并记录错误。 */
function compilePattern(source) {
  if (typeof source !== 'string' || !source.trim()) return { ok: true, regex: null };
  if (source.length > MAX_PATTERN) return { ok: false, error: `when.instruction 超过 ${MAX_PATTERN} 字符` };
  try {
    return { ok: true, regex: new RegExp(source, 'i') };
  } catch (err) {
    return { ok: false, error: `when.instruction 不是合法正则：${err.message}` };
  }
}

function normalizeRequirements(raw) {
  if (!isPlainObject(raw)) return { value: {}, errors: [] };
  const value = {};
  const errors = [];
  for (const [key, item] of Object.entries(raw)) {
    if (!REQUIREMENT_KEYS.has(key)) {
      errors.push(`requirements 不支持的字段：${key}`);
      continue;
    }
    if (key === 'skills' || key === 'tags') {
      const list = asArray(item)
        .map((entry) => cleanText(entry, 40))
        .filter(Boolean)
        .slice(0, 10);
      if (list.length) value[key] = list;
      continue;
    }
    if (key === 'deviceId') {
      const id = cleanText(item, 80);
      if (id) value.deviceId = id;
      continue;
    }
    const text = cleanText(item, 200);
    if (text) value[key] = text;
  }
  return { value, errors };
}

function normalizeWhen(raw) {
  const errors = [];
  const when = {};
  if (!isPlainObject(raw)) return { value: when, errors };
  const pattern = compilePattern(raw.instruction);
  if (!pattern.ok) errors.push(pattern.error);
  if (pattern.regex) when.instruction = pattern.regex;
  if (raw.project !== undefined && raw.project !== null && raw.project !== '') {
    const projects = asArray(raw.project).map((item) => cleanText(item, 80)).filter(Boolean);
    if (projects.length) when.project = projects;
  }
  if (raw.sources !== undefined && raw.sources !== null) {
    const sources = asArray(raw.sources)
      .map((item) => cleanText(item, 20))
      .filter(Boolean);
    const invalid = sources.filter((item) => !SOURCES.has(item));
    if (invalid.length) errors.push(`when.sources 含未知来源：${invalid.join(', ')}`);
    const valid = sources.filter((item) => SOURCES.has(item));
    if (valid.length) when.sources = valid;
  }
  if (raw.minChars !== undefined && raw.minChars !== null) {
    const n = positiveInt(raw.minChars);
    if (!n) errors.push('when.minChars 必须是正整数');
    else when.minChars = n;
  }
  return { value: when, errors };
}

function normalizeStep(raw, index) {
  const errors = [];
  if (!isPlainObject(raw)) return { value: null, errors: [`pipeline.steps[${index}] 必须是对象`] };
  const name = cleanText(raw.name, MAX_NAME) || `第 ${index + 1} 步`;
  const instruction = cleanText(raw.instruction || '{{instruction}}', MAX_INSTRUCTION);
  if (!instruction) errors.push(`pipeline.steps[${index}].instruction 不能为空`);
  const timeoutSec = raw.timeoutSec === undefined ? 0 : Number(raw.timeoutSec);
  if (timeoutSec && (timeoutSec < MIN_TIMEOUT_SEC || timeoutSec > MAX_TIMEOUT_SEC)) {
    errors.push(`pipeline.steps[${index}].timeoutSec 需在 ${MIN_TIMEOUT_SEC}-${MAX_TIMEOUT_SEC} 秒之间`);
  }
  const requirements = normalizeRequirements(raw.requirements);
  errors.push(...requirements.errors.map((item) => `pipeline.steps[${index}].${item}`));
  return {
    value: {
      name,
      instruction,
      requirements: requirements.value,
      timeoutSec: timeoutSec >= MIN_TIMEOUT_SEC && timeoutSec <= MAX_TIMEOUT_SEC ? Math.trunc(timeoutSec) : 0,
    },
    errors,
  };
}

const GIT_MODES = ['auto', 'existing', 'none'];

/** 流水线的 GitHub 工作流选项：仓库怎么来、建成私有还是公开、分支前缀。 */
function normalizeGit(raw, prefix = 'pipeline.git') {
  const errors = [];
  if (raw === undefined || raw === null || raw === false) return { value: null, errors };
  if (!isPlainObject(raw)) return { value: null, errors: [`${prefix} 必须是对象`] };
  const mode = cleanText(raw.mode, 10) || 'auto';
  if (!GIT_MODES.includes(mode)) errors.push(`${prefix}.mode 只能是 ${GIT_MODES.join('/')}`);
  const visibility = cleanText(raw.visibility, 10) || 'private';
  if (!['private', 'public'].includes(visibility)) errors.push(`${prefix}.visibility 只能是 private/public`);
  const owner = cleanText(raw.owner, 39);
  if (owner && !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner)) errors.push(`${prefix}.owner 不是合法 GitHub 账号名`);
  const repo = cleanText(raw.repo, 120);
  if (repo && !/^([A-Za-z0-9][A-Za-z0-9-]{0,38}\/)?[A-Za-z0-9._-]{1,100}$/.test(repo)) {
    errors.push(`${prefix}.repo 需是 name 或 owner/name`);
  }
  const branchPrefix = (cleanText(raw.branchPrefix, 20) || 'dev').replace(/[^A-Za-z0-9._-]/g, '') || 'dev';
  // 多账号：填账号名字（或 id）使用 /api/git/accounts 里登记的 GitHub/GitLab 账号；留空按仓库域名取默认账号。
  const account = cleanText(raw.account, 40);
  return {
    value: { mode, visibility, owner, repo, branchPrefix, account },
    errors,
  };
}

function normalizePipeline(raw) {
  const errors = [];
  if (!isPlainObject(raw)) return { value: null, errors: ['pipeline 必须是对象'] };
  const stepsRaw = asArray(raw.steps);
  if (stepsRaw.length < 1) errors.push('pipeline.steps 至少 1 步');
  if (stepsRaw.length > MAX_STEPS) errors.push(`pipeline.steps 最多 ${MAX_STEPS} 步`);
  const steps = [];
  stepsRaw.slice(0, MAX_STEPS).forEach((step, index) => {
    const normalized = normalizeStep(step, index);
    errors.push(...normalized.errors);
    if (normalized.value) steps.push(normalized.value);
  });
  const workdir = cleanText(raw.workdir, MAX_WORKDIR);
  const git = normalizeGit(raw.git);
  errors.push(...git.errors);
  if (git.value && git.value.mode !== 'none' && !steps.length) {
    errors.push('pipeline.git 需要至少 1 个步骤');
  }
  return { value: steps.length ? { workdir, steps, git: git.value } : null, errors };
}

/**
 * 归一化并校验一条规则。
 * @returns {{value: object|null, errors: string[]}}
 */
function normalizeRule(raw, index) {
  const errors = [];
  if (!isPlainObject(raw)) return { value: null, errors: [`rules[${index}] 必须是对象`] };
  const id = cleanText(raw.id, MAX_ID);
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) errors.push(`rules[${index}].id 只能包含字母/数字/下划线/短横线`);
  const name = cleanText(raw.name, MAX_NAME) || id;
  const when = normalizeWhen(raw.when);
  errors.push(...when.errors.map((item) => `rules[${index}].${item}`));
  const apply = normalizeRequirements(raw.apply && raw.apply.requirements);
  errors.push(...apply.errors.map((item) => `rules[${index}].apply.${item}`));
  const priority = raw.apply && raw.apply.priority !== undefined ? Number(raw.apply.priority) : 0;
  const timeoutSec = raw.apply && raw.apply.timeoutSec !== undefined ? Number(raw.apply.timeoutSec) : 0;
  if (priority && (!Number.isInteger(priority) || priority < 1 || priority > 5)) {
    errors.push(`rules[${index}].apply.priority 需为 1-5 的整数`);
  }
  if (timeoutSec && (timeoutSec < MIN_TIMEOUT_SEC || timeoutSec > MAX_TIMEOUT_SEC)) {
    errors.push(`rules[${index}].apply.timeoutSec 需在 ${MIN_TIMEOUT_SEC}-${MAX_TIMEOUT_SEC} 秒之间`);
  }
  const pipeline = raw.pipeline === undefined || raw.pipeline === null
    ? { value: null, errors: [] }
    : normalizePipeline(raw.pipeline);
  errors.push(...pipeline.errors.map((item) => `rules[${index}].${item}`));
  const hasApply =
    Object.keys(apply.value).length > 0
    || (Number.isInteger(priority) && priority >= 1 && priority <= 5)
    || (timeoutSec >= MIN_TIMEOUT_SEC && timeoutSec <= MAX_TIMEOUT_SEC);
  if (!hasApply && !pipeline.value) {
    errors.push(`rules[${index}] 需要 apply 或 pipeline 至少一项`);
  }
  if (errors.length) return { value: null, errors };
  return {
    value: {
      id,
      name,
      enabled: raw.enabled !== false,
      when: when.value,
      apply: {
        requirements: apply.value,
        priority: Number.isInteger(priority) && priority >= 1 && priority <= 5 ? priority : 0,
        timeoutSec: timeoutSec >= MIN_TIMEOUT_SEC && timeoutSec <= MAX_TIMEOUT_SEC ? Math.trunc(timeoutSec) : 0,
      },
      pipeline: pipeline.value,
    },
    errors,
  };
}

/**
 * 校验整份规则文件（也接受直接给 rules 数组）。
 * @param {*} raw
 * @returns {{ok: boolean, rules: object[], errors: string[]}}
 */
function validate(raw) {
  const errors = [];
  let list = raw;
  if (isPlainObject(raw)) {
    if (raw.rules !== undefined) list = raw.rules;
    else errors.push('规则文件缺少 rules 数组');
  }
  if (!Array.isArray(list)) {
    if (!errors.length) errors.push('规则文件必须是 { version, rules: [] } 或规则数组');
    return { ok: false, rules: [], errors };
  }
  if (list.length > MAX_RULES) errors.push(`规则最多 ${MAX_RULES} 条`);
  const rules = [];
  const seen = new Set();
  list.slice(0, MAX_RULES).forEach((item, index) => {
    const normalized = normalizeRule(item, index);
    if (normalized.errors.length) {
      errors.push(...normalized.errors);
      return;
    }
    if (seen.has(normalized.value.id)) {
      errors.push(`规则 id 重复：${normalized.value.id}`);
      return;
    }
    seen.add(normalized.value.id);
    rules.push(normalized.value);
  });
  return { ok: errors.length === 0, rules: errors.length ? [] : rules, errors };
}

/** 读取并校验规则文件；文件不存在时返回空规则（不视为错误）。 */
function loadFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, exists: false, rules: [], errors: [] };
    return { ok: false, exists: false, rules: [], errors: [`读取规则文件失败：${err.message}`] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, exists: true, rules: [], errors: [`规则文件不是合法 JSON：${err.message}`] };
  }
  const result = validate(parsed);
  return { ok: result.ok, exists: true, rules: result.rules, errors: result.errors };
}

/**
 * 按顺序匹配第一条命中的规则。
 * @param {object[]} rules 已归一化规则
 * @param {{instruction?: string, project?: string, source?: string}} ctx
 * @returns {{rule: object, why: string}|null}
 */
function matchRule(rules, ctx = {}) {
  const instruction = String(ctx.instruction || '');
  const project = String(ctx.project || '');
  const source = String(ctx.source || 'user');
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || rule.enabled === false) continue;
    const when = rule.when || {};
    if (when.sources && when.sources.length && !when.sources.includes(source)) continue;
    if (when.minChars && instruction.length < when.minChars) continue;
    if (when.project && when.project.length) {
      const hit = when.project.some((item) => item.toLowerCase() === project.toLowerCase());
      if (!hit) continue;
    }
    if (when.instruction && !when.instruction.test(instruction)) continue;
    const why = when.instruction ? `规则「${rule.name}」命中（${when.instruction.source}）` : `规则「${rule.name}」命中`;
    return { rule, why };
  }
  return null;
}

/** 展开 {{var}} 模板；认不出的变量原样保留。 */
function expandTemplate(text, vars = {}) {
  const source = String(text || '');
  const missing = new Set();
  const out = source.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      const value = vars[key];
      return value === undefined || value === null ? '' : String(value);
    }
    missing.add(key);
    return whole;
  });
  return { text: out, missing: [...missing] };
}

/**
 * 把规则的 apply 合并进一条已归一化的任务请求（只填空，不覆盖用户显式值）。
 * @returns {{requirements: object, priority: number, timeoutSec: number, note: string}}
 */
function applyToTask(rule, value, rawInput = {}) {
  const requirements = { ...(value.requirements || {}) };
  const rawRequirements = isPlainObject(rawInput.requirements) ? rawInput.requirements : {};
  const ruleRequirements = (rule && rule.apply && rule.apply.requirements) || {};
  const applied = [];
  for (const [key, item] of Object.entries(ruleRequirements)) {
    if (key === 'tags') {
      if (Array.isArray(rawRequirements.tags) && rawRequirements.tags.length) continue;
      if (Array.isArray(requirements.tags) && requirements.tags.length) {
        requirements.tags = [...new Set([...requirements.tags, ...item])].slice(0, 8);
      } else {
        requirements.tags = [...item];
      }
      applied.push('tags');
      continue;
    }
    // 空串、null、空数组都算「没填」，规则可以补上；用户显式给的值一律不覆盖。
    const missing = (value) =>
      value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
    if (!missing(rawRequirements[key])) continue;
    if (!missing(requirements[key])) continue;
    requirements[key] = item;
    applied.push(key);
  }
  let priority = value.priority;
  if (rule && rule.apply.priority && !(Number(rawInput.priority) > 0)) {
    priority = rule.apply.priority;
    applied.push('priority');
  }
  let timeoutSec = value.timeoutSec;
  if (rule && rule.apply.timeoutSec && !(Number(rawInput.timeoutSec) > 0)) {
    timeoutSec = rule.apply.timeoutSec;
    applied.push('timeoutSec');
  }
  const note = applied.length ? `${rule.name}：${applied.join(', ')}` : '';
  return { requirements, priority, timeoutSec, note };
}

/** 内置默认规则：规则文件不存在时可用（真实 Hub 默认启用，测试默认关闭）。 */
const DEFAULT_RULES = [
  {
    id: 'coding-pipeline',
    name: '写代码流水线（编码机开发 → 本机审查 → 母机仓库验收合并）',
    enabled: true,
    when: {
      instruction: '(写|改|修|实现|重构|新增)(一下|一个|个|个小的)?[^。\\n]{0,40}(代码|脚本|功能|模块|页面|接口|项目|应用|工具)|(代码|脚本|仓库)(审查|优化|重构|验收)',
      sources: ['user', 'brain'],
    },
    apply: { requirements: {}, priority: 0, timeoutSec: 0 },
    pipeline: {
      workdir: '',
      git: { mode: 'auto', visibility: 'private', owner: '', repo: '', branchPrefix: 'dev' },
      steps: [
        {
          name: '开发（编码机）',
          instruction: [
            '{{instruction}}',
            '',
            '【开发要求】',
            '1. 仓库：{{repoWebUrl}}；工作分支 {{repoBranch}}，基线 main（不要直接在 main 上提交）。',
            '2. 代码写进任务开头【Git 仓库】块给出的「仓库目录」（设备代理可能已经克隆并切好分支）；已有仓库就先拉最新再改。',
            '3. 完成后提交并推送到 {{repoBranch}}，贴 `git log -1 --stat` 与关键 diff 摘要。',
            '4. 能验证就实际跑（测试/运行命令）并贴结果；跑不了要说明原因。',
          ].join('\n'),
          requirements: { skills: ['programmer'] },
          timeoutSec: 2400,
        },
        {
          name: '本机审查',
          instruction: [
            '审查第 1 步推到 {{repoBranch}} 的改动（相对 main）：正确性、边界条件、错误处理、安全、可读性。',
            '用 code-review 技能在本机 7B 上做；先按【Git 仓库】块给出的目录 git fetch，再用 `git diff origin/main...origin/{{repoBranch}}` 看真实改动。',
            '只列必须修的问题：文件:行 → 问题 → 修法。不要重复贴整段代码。',
          ].join('\n'),
          requirements: { skills: ['code-review'] },
          timeoutSec: 900,
        },
        {
          name: '仓库验收（母机）',
          instruction: [
            '你是仓库验收人。仓库：{{repoWebUrl}}；分支：{{repoBranch}}（本机已登录 gh）。',
            '1. 拉取仓库与分支改动（gh repo clone / git fetch）。',
            '2. 对照任务目标验收：功能是否实现、改动是否越界、测试/运行证据是否可信、有无安全问题。',
            '3. PASS：`gh pr create --fill --head {{repoBranch}} --base main`（已存在则复用），再 `gh pr merge --squash --delete-branch` 合并到 main，输出合并 commit 与仓库链接。',
            '4. FAIL：不要合并；列出必须修的阻塞项与建议，保留分支。',
            '最后一行固定输出：PASS 或 FAIL + 仓库链接。',
          ].join('\n'),
          requirements: { model: 'deepseek-chat' },
          timeoutSec: 1200,
        },
      ],
    },
  },
];

/**
 * 按任务内容决定要注入的 Hermes 技能：页面/界面/视觉类 → 设计规范 + 编码规范；
 * 编码类 → 编码规范；其它 → 不注入（设备默认技能照旧）。
 * 返回的技能名必须与设备上安装的 Hermes 技能目录同名。
 */
const DESIGN_SKILL_PATTERN = /(?:UI|UX|界面|页面|布局|排版|样式|配色|字体|动效|交互设计|设计稿|响应式|登录页|注册页|落地页|首页|landing|dashboard|外壳|组件样式|美化|视觉)/i;
const CODING_SKILL_PATTERN = /(?:实现|编写|新增|修复|重构|调试|排查|优化|代码|脚本|函数|接口|模块|bug|缺陷|测试|命令行|算法)/i;

function detectSkills(instruction) {
  const text = typeof instruction === 'string' ? instruction : '';
  if (!text.trim()) return [];
  if (DESIGN_SKILL_PATTERN.test(text)) return ['uiux-design', 'coding-standards'];
  if (CODING_SKILL_PATTERN.test(text)) return ['coding-standards'];
  return [];
}

module.exports = {
  MAX_RULES,
  MAX_STEPS,
  MAX_INSTRUCTION,
  MAX_WORKDIR,
  SOURCES,
  DEFAULT_RULES,
  GIT_MODES,
  validate,
  loadFile,
  matchRule,
  expandTemplate,
  applyToTask,
  detectSkills,
  normalizeRule,
  normalizeGit,
};
