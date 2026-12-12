'use strict';

/**
 * 注意力收件箱（P0-3）+ 执行报告七态（P0-4）。
 *
 * 原型的原则：「面板只呈现需要人处理的事」，数字只在改变 supervisor 行为时出现。
 * BattleStar 原来把这些散落在等待回答、目标待确认、管家提问、失败任务里，
 * 用户必须自己巡一遍全量仪表盘才知道「现在有没有需要我的事」。
 *
 * 本模块把「需要你」聚合为统一条目：approval / question / owner_ask / blocked / failed。
 * - 纯函数：输入 Hub 状态快照，输出条目与计数（便于单元测试与 dismissed 语义）；
 * - 条目 id 稳定但带「这一轮」的时间戳/尝试次数：同类问题再次出现会重新提醒；
 * - dismissed 只在对应条件仍然存在时有效，条件消失后自动失效。
 *
 * REPORT_STATUSES 是执行者（设备/大脑）对一件工作的报告语义：
 * progress / waiting / ready / blocked / failed / dropped。
 * 它是「工作结果如何」的声明，与任务的排队/派发状态是两件事。
 */

const util = require('./util');
const { isPending: isQuestionPending } = require('./owner-question');

const REPORT_STATUSES = ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'];

const REPORT_LABELS = {
  progress: '进行中',
  waiting: '等待中',
  ready: '可验收',
  blocked: '卡住了',
  failed: '失败',
  dropped: '已放弃',
};

const ATTENTION_KINDS = ['approval', 'question', 'owner_ask', 'blocked', 'failed'];

const KIND_RANK = {
  approval: 0,
  question: 1,
  owner_ask: 2,
  blocked: 3,
  failed: 4,
};

const MAX_NOTE = 500;
const FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;
// 大脑在后续轮次输出空 ownerAsk 时不会再清掉待裁决项（hub 侧已修）；这里再做一层
// 收件箱回退：ownerAsk 为空时取最近一次尚未回应的提问，避免提醒凭空消失。
const OWNER_ASK_FALLBACK_MS = 24 * 60 * 60 * 1000;
const BLOCKED_GRACE_MS = 5 * 60 * 1000;
// 计划/流水线的子任务排队属于正常节奏：只要主任务还在进行中，收件箱就不逐条列子任务；
// 只有子任务排队超过这个时长（主任务也一直没推进）才在主任务上提醒一次「计划卡住了」。
const PLAN_STUCK_MS = 2 * 60 * 60 * 1000;
const MAX_ITEMS = 10;

const OPEN_STATUSES = new Set(['queued', 'assigned', 'running', 'waiting']);
const FAILED_STATUSES = new Set(['failed', 'timeout']);

function reportLabel(status) {
  return REPORT_LABELS[status] || status || '';
}

/**
 * 归一化执行者报告：{status, note, at}；未知状态返回 null。
 * @param {unknown} raw
 * @returns {{status:string, note:string, at:string}|null}
 */
function normalizeReport(raw) {
  if (!util.isPlainObject(raw)) return null;
  const status = util.str(raw.status, 20);
  if (!REPORT_STATUSES.includes(status)) return null;
  return {
    status,
    note: util.str(raw.note || raw.message, MAX_NOTE).trim(),
    at: util.str(raw.at, 40) || new Date().toISOString(),
  };
}

/**
 * 为终态/等待中的任务推导报告；执行者已显式上报时以显式为准。
 * 绝不伪造「进展」：只有 Hub 能确证的状态才会推导出来。
 * @param {object} task
 * @returns {string|null}
 */
function deriveReport(task) {
  if (!util.isPlainObject(task)) return null;
  if (util.isPlainObject(task.report) && REPORT_STATUSES.includes(task.report.status)) return task.report.status;
  switch (task.status) {
    case 'completed':
      return 'ready';
    case 'failed':
    case 'timeout':
      return 'failed';
    case 'cancelled':
      return 'dropped';
    case 'waiting':
      return 'waiting';
    default:
      return null;
  }
}

function taskLabel(task) {
  return util.truncate(String((task && task.instruction) || (task && task.id) || '任务'), 60);
}

function makeItem(parts) {
  return {
    id: '',
    kind: 'blocked',
    severity: 'action',
    title: '',
    detail: '',
    at: null,
    taskId: null,
    goalId: null,
    actions: [],
    ...parts,
  };
}

/** 已结束/归档/回收站里的任务不再打扰。 */
function isLiveTask(task) {
  if (!util.isPlainObject(task)) return false;
  if (task.archived || task.trashedAt) return false;
  return true;
}

/** 计划子任务的前置依赖是否仍未完成。 */
function pendingDependencies(task, tasksById) {
  return util.arr(task.planDependsOnTaskIds).filter((id) => {
    const dependency = tasksById.get(id);
    return !dependency || dependency.status !== 'completed';
  });
}

/** 子任务的主任务是否仍在进行中（排队/派发/执行/等待回答）。 */
function isPlanParentActive(task, tasksById) {
  if (!task || !task.parentTaskId) return null;
  const parent = tasksById.get(task.parentTaskId);
  if (!parent || !isLiveTask(parent)) return null;
  return OPEN_STATUSES.has(parent.status) ? parent : null;
}

/** 任务最近一次有意义的活动时间（毫秒）；用来判断计划是否真的停摆了。 */
function taskActivityMs(task) {
  if (!util.isPlainObject(task)) return NaN;
  const stamps = [
    Date.parse(task.updatedAt || ''),
    Date.parse(task.createdAt || ''),
    Date.parse((task.progress && task.progress.at) || ''),
  ];
  const valid = stamps.filter((value) => Number.isFinite(value));
  return valid.length ? Math.max(...valid) : NaN;
}

/**
 * 构建「需要你处理」列表。
 * @param {object} ctx
 * @param {Map<string,object>} ctx.goals
 * @param {Map<string,object>} ctx.tasks
 * @param {object} ctx.brain
 * @param {Iterable<string>} [ctx.dismissed]
 * @param {number} [ctx.nowMs]
 * @returns {{items:object[], counts:object}}
 */
function buildAttention(ctx = {}) {
  const nowMs = Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now();
  const dismissed = new Set(ctx.dismissed ? [...ctx.dismissed] : []);
  const items = [];
  const tasksById = ctx.tasks instanceof Map ? ctx.tasks : new Map();
  // 计划子任务本身不再逐条进收件箱：主任务进行中时只按父任务聚合成一条「计划卡住了」。
  const planStuckParents = new Map();

  // 1) 长期目标到点跟进：已改为自主运行，正常情况下不会有待确认提案；
  //    这里只兼容旧版遗留的 pendingApproval（批准后才建任务）。
  for (const goal of ctx.goals instanceof Map ? ctx.goals.values() : []) {
    if (!util.isPlainObject(goal) || !util.isPlainObject(goal.pendingApproval)) continue;
    if (goal.status === 'stopped' || goal.status === 'completed') continue;
    const approval = goal.pendingApproval;
    items.push(makeItem({
      id: `goal:${goal.id}:approval:${approval.id || approval.at || ''}`,
      kind: 'approval',
      title: `目标「${util.truncate(goal.nickname || goal.title || goal.id, 40)}」到点跟进，待你确认`,
      detail: util.truncate(String(approval.reason || '') + (approval.instruction ? `：${approval.instruction}` : ''), 200),
      at: approval.at || null,
      goalId: goal.id,
      actions: [
        { id: 'approve', label: '批准跟进' },
        { id: 'reject', label: '暂不跟进', tone: 'ghost' },
      ],
    }));
  }

  // 2) 任务层：等待回答 / 被策略扣下 / 计划依赖卡住 / 显式报告卡住 / 最近失败。
  for (const task of tasksById.values()) {
    if (!isLiveTask(task)) continue;
    const status = String(task.status || '');

    if (status === 'waiting') {
      const question = util.str(task.progress && task.progress.question, 1000);
      items.push(makeItem({
        id: `task:${task.id}:question:${task.updatedAt || task.createdAt || ''}`,
        kind: 'question',
        title: `任务在等你回答：${taskLabel(task)}`,
        detail: question || '设备在提问，回答后会继续执行',
        at: (task.progress && task.progress.at) || task.updatedAt || null,
        taskId: task.id,
        actions: [{ id: 'answer', label: '去回答' }],
      }));
    }

    // 任务做完后在输出结尾问了主人一句（P0-5）：直接给「是 / 否 / 其它」三个动作，
    // 不用再进任务抽屉翻原文、手动点「继续任务」。
    if (!task.parentTaskId && isQuestionPending(task.pendingQuestion)) {
      const question = task.pendingQuestion;
      items.push(makeItem({
        id: `task:${task.id}:owner-question:${question.at || ''}`,
        kind: 'question',
        title: `任务完成后在问你：${taskLabel(task)}`,
        detail: util.str(question.text, 500),
        at: question.at || null,
        taskId: task.id,
        goalId: task.goalId || null,
        actions: [
          { id: 'answer-yes', label: '是' },
          { id: 'answer-no', label: '否', tone: 'ghost' },
          { id: 'answer-other', label: '其它…', tone: 'ghost' },
          { id: 'open', label: '查看任务', tone: 'ghost' },
        ],
      }));
    }

    // 策略把自主任务扣下（observe）：需要人明确授权才继续。
    if (status === 'queued' && util.isPlainObject(task.mandate) && task.mandate.hold === true) {
      items.push(makeItem({
        id: `task:${task.id}:hold:${task.mandate.policyVersion || 0}`,
        kind: 'blocked',
        title: `自主任务在等你的授权：${taskLabel(task)}`,
        detail: util.str(task.mandate.holdReason, 300) || '自主策略已收紧为观察模式，是否允许这次执行？',
        at: task.updatedAt || task.createdAt || null,
        taskId: task.id,
        goalId: task.goalId || null,
        actions: [
          { id: 'allow', label: '允许执行' },
          { id: 'cancel', label: '取消任务', tone: 'ghost' },
        ],
      }));
    }

    // 计划子任务卡在前置步骤（超过宽限期才提醒，避免刚创建就刷屏）。
    // 主任务（计划/流水线父任务）还在进行中时，子任务排队是正常节奏：
    // 收件箱只保留主任务这一个声音，不再逐条列子任务；只有排了很久才在主任务上提醒。
    if (status === 'queued' && Array.isArray(task.planDependsOnTaskIds) && task.planDependsOnTaskIds.length) {
      const createdAt = Date.parse(task.createdAt || '');
      const waited = Number.isFinite(createdAt) ? nowMs - createdAt : 0;
      const blockers = pendingDependencies(task, tasksById);
      const parent = isPlanParentActive(task, tasksById);
      if (parent) {
        // 「卡住」以主任务最近活动为参照：刚重试/刚有步骤推进的计划不算卡住，
        // 避免每次重试后用旧的子任务创建时间误报。
        const parentActivity = taskActivityMs(parent);
        const idleMs = Number.isFinite(parentActivity) ? nowMs - parentActivity : waited;
        if (blockers.length && waited >= PLAN_STUCK_MS && idleMs >= PLAN_STUCK_MS) {
          const entry = planStuckParents.get(parent.id) || {
            parent,
            blockedSteps: 0,
            idleMs,
            oldestAt: task.createdAt || null,
          };
          entry.blockedSteps += 1;
          if (idleMs > entry.idleMs) {
            entry.idleMs = idleMs;
            entry.oldestAt = task.createdAt || entry.oldestAt;
          }
          planStuckParents.set(parent.id, entry);
        }
        // 主任务进行中：子任务不单独成条，继续看下一个任务。
        continue;
      }
      const failedBlockers = blockers.filter((id) => {
        const dependency = tasksById.get(id);
        return dependency && (FAILED_STATUSES.has(dependency.status) || dependency.status === 'cancelled');
      });
      if (blockers.length && waited >= BLOCKED_GRACE_MS) {
        items.push(makeItem({
          id: `task:${task.id}:depend`,
          kind: 'blocked',
          title: `子任务卡在前置步骤：${taskLabel(task)}`,
          // 前置失败和前置仍在跑是两种处理方式：前者要人重试/取消，后者只需等。
          detail: failedBlockers.length
            ? `等待的 ${blockers.length} 个前置任务里 ${failedBlockers.length} 个已失败/取消；`
              + '打开任务页重试失败子任务，或取消整条计划后重发'
            : `等待 ${blockers.length} 个前置任务完成；如需改路线可取消或调整计划`,
          at: task.createdAt || null,
          taskId: task.id,
          actions: [
            { id: 'open', label: '查看任务' },
            { id: 'dismiss', label: '知道了', tone: 'ghost' },
          ],
        }));
      }
    }

    // 执行者显式报告 blocked：不是「失败」，但需要人做个决定。
    const reportStatus = deriveReport(task);
    if (reportStatus === 'blocked' && util.isPlainObject(task.report)) {
      items.push(makeItem({
        id: `task:${task.id}:blocked:${task.attempts || 0}`,
        kind: 'blocked',
        title: `任务报告卡住了：${taskLabel(task)}`,
        detail: task.report.note || task.error || '执行者报告被卡住，请决定下一步',
        at: task.report.at || task.updatedAt || null,
        taskId: task.id,
        actions: [
          { id: 'open', label: '查看任务' },
          { id: 'dismiss', label: '知道了', tone: 'ghost' },
        ],
      }));
    }

    if (FAILED_STATUSES.has(status)) {
      const finishedAt = Date.parse(task.finishedAt || '');
      const recent = Number.isFinite(finishedAt) ? nowMs - finishedAt <= FAILED_WINDOW_MS : false;
      if (!recent) continue;
      // 子任务的失败由父计划聚合，避免一次长任务失败弹出一串条目。
      if (task.parentTaskId) continue;
      // 还能自动重试时不打扰；重试用尽才需要人决定。
      const exhausted = (task.attempts || 0) >= (task.maxAttempts || 1) || task.autoRetry === false;
      if (!exhausted) continue;
      items.push(makeItem({
        id: `task:${task.id}:failed:${task.attempts || 0}`,
        kind: 'failed',
        title: `任务失败，需要你决定：${taskLabel(task)}`,
        detail: util.truncate(String(task.error || '设备执行失败'), 300),
        at: task.finishedAt || null,
        taskId: task.id,
        actions: [
          { id: 'retry', label: '重试' },
          { id: 'dismiss', label: '知道了', tone: 'ghost' },
        ],
      }));
    }
  }

  // 2.5) 计划整体卡住：主任务还在进行中、但很久没有推进，只在主任务上提醒一条。
  for (const entry of planStuckParents.values()) {
    const parent = entry.parent;
    const minutes = Math.max(1, Math.round(entry.idleMs / 60000));
    items.push(makeItem({
      id: `task:${parent.id}:plan-stuck`,
      kind: 'blocked',
      title: `计划卡住了：${taskLabel(parent)}`,
      detail: `主任务约 ${minutes} 分钟没有推进，${entry.blockedSteps} 个子任务在等前置步骤；`
        + '打开主任务查看卡在哪一步（必要时重试失败子任务或取消整条计划）',
      at: parent.updatedAt || parent.createdAt || null,
      taskId: parent.id,
      goalId: parent.goalId || null,
      actions: [
        { id: 'open', label: '查看主任务' },
        { id: 'dismiss', label: '知道了', tone: 'ghost' },
      ],
    }));
  }

  // 3) 管家提问：唯一主动打扰通道，回答后进入下一轮思考。
  // 选项说明也必须随条目下发：这是「裁决」的核心内容，不能只给标题让用户盲选。
  let ownerAsk = ctx.brain && util.isPlainObject(ctx.brain.ownerAsk) ? ctx.brain.ownerAsk : null;
  let ownerAskHistorical = false;
  if (!ownerAsk && ctx.brain && Array.isArray(ctx.brain.decisions)) {
    const reply = util.isPlainObject(ctx.brain.ownerReply) ? ctx.brain.ownerReply : null;
    const replyAt = reply ? Date.parse(reply.at || '') : NaN;
    for (let i = ctx.brain.decisions.length - 1; i >= 0; i -= 1) {
      const decision = ctx.brain.decisions[i];
      if (!util.isPlainObject(decision)) continue;
      const askAt = Date.parse(decision.at || '');
      if (Number.isFinite(askAt) && nowMs - askAt > OWNER_ASK_FALLBACK_MS) break;
      if (!util.isPlainObject(decision.ownerAsk) || !util.str(decision.ownerAsk.text, 80)) continue;
      // 只看最近一次「真正的提问」：它已经点过选项/回复过就到此为止，
      // 不再往回找更早的提问——否则旧问题会被反复翻出来再次打扰主人。
      if (util.str(decision.ownerAsk.answeredAt, 40)) break;
      // 主人已经在这次提问之后回应过：不再回退显示。
      if (Number.isFinite(replyAt) && Number.isFinite(askAt) && replyAt >= askAt) break;
      ownerAsk = decision.ownerAsk;
      ownerAskHistorical = true;
      break;
    }
  }
  if (ownerAsk && ownerAsk.text) {
    const options = util.arr(ownerAsk.options)
      .filter((option) => option && util.str(option.label))
      .map((option) => ({
        id: util.str(option.id, 80),
        label: util.str(option.label, 80),
        detail: util.str(option.detail, 240),
      }));
    const actions = options.map((option) => ({
      id: 'choose',
      label: option.label,
      optionId: option.id,
      detail: option.detail,
    }));
    actions.push({ id: 'view', label: '查看完整内容', tone: 'ghost' });
    if (!options.length) actions.unshift({ id: 'reply', label: '去回复' });
    items.push(makeItem({
      id: `brain:owner-ask:${ownerAsk.at || ''}`,
      kind: 'owner_ask',
      title: '管家想请你决定',
      detail: util.str(ownerAsk.text, 500),
      options,
      at: ownerAsk.at || null,
      goalId: ownerAsk.goalId || null,
      actions,
    }));
  }

  const live = items
    .filter((item) => !dismissed.has(item.id))
    .sort((a, b) => {
      const byKind = (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9);
      if (byKind) return byKind;
      return String(b.at || '').localeCompare(String(a.at || ''));
    })
    .slice(0, MAX_ITEMS);

  const counts = { total: live.length, byKind: {} };
  for (const kind of ATTENTION_KINDS) counts.byKind[kind] = 0;
  for (const item of live) counts.byKind[item.kind] = (counts.byKind[item.kind] || 0) + 1;

  return { items: live, counts };
}

/** 从条目集合里裁掉已经不再出现的 dismissed id（条件消失后自动失效）。 */
function pruneDismissed(dismissed, items) {
  const alive = new Set(util.arr(items).map((item) => item.id));
  return util.arr(dismissed).filter((entry) => alive.has(entry.id));
}

module.exports = {
  REPORT_STATUSES,
  REPORT_LABELS,
  ATTENTION_KINDS,
  OPEN_STATUSES,
  FAILED_STATUSES,
  MAX_NOTE,
  reportLabel,
  normalizeReport,
  deriveReport,
  buildAttention,
  pruneDismissed,
};
