/**
 * 每日复盘分页解析（浏览器 + Node 共用，无 DOM 依赖）。
 *
 * Hub 每晚生成的复盘是一份固定五段的 Markdown：
 *   # 每日总结 YYYY-MM-DD
 *   ## 1. 目标进度（每个目标一个 ### 小节）
 *   ## 2. 任务与子任务复盘
 *   ## 3. 明天的工作方向（每个目标一个 ### 小节）
 *   ## 4. 需要老板确认的事项
 *   ## 5. 目标下一步细节（每个目标一个 ### 小节）
 *
 * 这里的职责只有一个：把这份长文拆成「总览 + 每个目标一页」，让网页端可以一页一页看，
 * 不用在一个小滚动框里从头拉到尾。`###` 小节通过目标 ID（`goal_xxx`）或目标名匹配回目标；
 * 匹配不上、或者复盘不是按目标分组的，都退化成「总览」里的一整块原文，绝不丢内容。
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ButlerReviewPages = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
  const FENCE = /^\s{0,3}(?:```|~~~)/;
  const GOAL_ID = /goal_[a-z0-9]+/i;
  const SEPARATORS = /(?:——|————|—|––|–|--|：:|:)\s*/;

  /** 段落种类：进度 / 任务复盘 / 明日方向 / 待确认 / 下一步动作。 */
  const SECTION_KINDS = [
    { kind: 'progress', test: /目标进度|目标状态|进度回顾|进度总结/ },
    { kind: 'plan', test: /工作方向|明日方向|明天的|明天计划|明日计划/ },
    { kind: 'detail', test: /下一步|细节|可执行动作|行动项/ },
    { kind: 'approve', test: /确认|批准|审批|决策点/ },
    { kind: 'tasks', test: /任务|复盘/ },
  ];

  function str(value) {
    return typeof value === 'string' ? value : '';
  }

  function classifySection(title) {
    const text = str(title);
    for (const entry of SECTION_KINDS) {
      if (entry.test.test(text)) return entry.kind;
    }
    return 'other';
  }

  function trimLines(lines) {
    return (Array.isArray(lines) ? lines : []).join('\n').replace(/^\s*\n+/, '').replace(/\s+$/, '');
  }

  /**
   * 把 Markdown 切成「标题 + 段落」骨架（不解析行内格式）。
   * @returns {{title: string, preamble: string[], sections: Array<{title: string, intro: string[], children: Array<{title: string, lines: string[]}>}>}}
   */
  function parseSections(markdown) {
    const doc = { title: '', preamble: [], sections: [] };
    const lines = str(markdown).split(/\r?\n/);
    let lastSection = null;
    let lastChild = null;
    let target = doc.preamble;
    let inFence = false;
    for (const line of lines) {
      const isFence = FENCE.test(line);
      const match = !inFence && !isFence ? HEADING.exec(line) : null;
      if (isFence) inFence = !inFence;
      if (!match) {
        target.push(line);
        continue;
      }
      const level = match[1].length;
      const title = match[2].trim();
      if (level === 1) {
        if (!doc.title) doc.title = title;
        lastSection = null;
        lastChild = null;
        target = doc.preamble;
      } else if (level === 2) {
        lastSection = { title, intro: [], children: [] };
        doc.sections.push(lastSection);
        lastChild = null;
        target = lastSection.intro;
      } else if (level === 3) {
        if (!lastSection) {
          target = doc.preamble;
          target.push(line);
          continue;
        }
        lastChild = { title, lines: [] };
        lastSection.children.push(lastChild);
        target = lastChild.lines;
      } else {
        // 更深层标题保留在所在小节里，交给 Markdown 渲染器处理
        target = lastChild ? lastChild.lines : (lastSection ? lastSection.intro : doc.preamble);
        target.push(line);
      }
    }
    return doc;
  }

  /** 去掉「目标 1｜」「（goal_xxx）」「—— 进行中…」等装饰，只留下可比较的名字。 */
  function normalizeGoalHeading(title) {
    return str(title)
      .replace(/^目标\s*\d+\s*[｜|:：.、\-–—]\s*/, '')
      .replace(/[（(][^）)]*[）)]/g, ' ')
      .split(SEPARATORS)[0]
      .replace(/[*_`#]/g, '')
      .replace(/[\s\u3000]+/g, '')
      .replace(/[·・.,，。:：;；!！?？、|｜/\\]+/g, '')
      .trim();
  }

  /** 「目标 1｜反腐AI（goal_2yrxsavv）—— 进行中（运行稳定）」→「进行中（运行稳定）」 */
  function statusNoteOf(title) {
    const match = /(?:——+|-{2,}|–-*|—)\s*([\s\S]+)$/.exec(str(title));
    if (!match) return '';
    return match[1].trim();
  }

  function goalDisplayName(goal) {
    const name = str(goal && goal.nickname).trim() || str(goal && goal.title).trim();
    return name || (goal && goal.id) || '未命名目标';
  }

  /**
   * 把一个 `###` 小节标题解析回目标：优先 ID，其次名字（双向包含），返回 null 表示没匹配上。
   * @returns {{id: string, score: number}|null}
   */
  function matchGoalHeading(title, goals) {
    const list = Array.isArray(goals) ? goals.filter((goal) => goal && str(goal.id)) : [];
    const text = str(title);
    const idMatch = GOAL_ID.exec(text);
    if (idMatch) {
      const byId = list.find((goal) => goal.id === idMatch[0]);
      if (byId) return { id: byId.id, score: 3 };
    }
    const name = normalizeGoalHeading(text);
    if (!name) return null;
    let best = null;
    for (const goal of list) {
      for (const candidate of [goal.nickname, goal.title]) {
        const normalized = normalizeGoalHeading(candidate);
        if (!normalized) continue;
        let score = 0;
        if (normalized === name) score = 2;
        else if (name.includes(normalized) || normalized.includes(name)) score = 1;
        if (score > 0 && (!best || score > best.score)) best = { id: goal.id, score };
      }
    }
    return best;
  }

  /**
   * 解析一个目标分组的全部 ### 小节：先按 ID / 名字匹配，剩下的按顺序回填
   * （老复盘的第 3、5 段只有「目标 1｜求职」这种名字，顺序与目标列表一致）。
   */
  function resolveSectionChildren(children, goals) {
    const list = Array.isArray(children) ? children : [];
    const resolved = list.map(() => null);
    const used = new Set();
    list.forEach((child, index) => {
      const hit = matchGoalHeading(child.title, goals);
      if (hit && !used.has(hit.id)) {
        resolved[index] = hit.id;
        used.add(hit.id);
      }
    });
    if (resolved.every(Boolean)) return resolved;
    const remainingGoals = goals.filter((goal) => !used.has(goal.id));
    const missingIndexes = resolved.map((value, index) => (value ? -1 : index)).filter((index) => index >= 0);
    // 只有「剩余小节数 == 剩余目标数」时才按顺序回填，避免张冠李戴
    if (missingIndexes.length && missingIndexes.length === remainingGoals.length) {
      missingIndexes.forEach((index, offset) => {
        resolved[index] = remainingGoals[offset].id;
      });
    }
    return resolved;
  }

  function sectionMarkdown(section) {
    const parts = [];
    const intro = trimLines(section.intro);
    if (intro) parts.push(intro);
    for (const child of section.children) {
      const body = trimLines(child.lines);
      parts.push(body ? `### ${child.title}\n${body}` : `### ${child.title}`);
    }
    return parts.join('\n\n').trim();
  }

  /**
   * 主入口：把复盘 Markdown 拆成「总览 + 每个目标一页」。
   * @param {string} markdown 复盘原文
   * @param {Array<object>} goals 目标列表（来自 /api/goals：{id, nickname, title, status, ...}）
   */
  function buildReviewPages(markdown, goals) {
    const list = Array.isArray(goals) ? goals.filter((goal) => goal && str(goal.id)) : [];
    const raw = str(markdown);
    const doc = parseSections(raw);
    const goalPages = new Map();
    for (const goal of list) {
      goalPages.set(goal.id, {
        key: `goal:${goal.id}`,
        kind: 'goal',
        goalId: goal.id,
        goal,
        title: goalDisplayName(goal),
        statusNote: '',
        blocks: [],
      });
    }
    const overviewBlocks = [];
    const preamble = trimLines(doc.preamble);
    if (preamble) overviewBlocks.push({ kind: 'intro', label: '', markdown: preamble });
    let goalBlockCount = 0;

    for (const section of doc.sections) {
      const kind = classifySection(section.title);
      const perGoalSection = section.children.length > 0
        && (kind === 'progress' || kind === 'plan' || kind === 'detail' || /目标/.test(section.title));
      if (!perGoalSection) {
        const body = sectionMarkdown(section);
        if (body) overviewBlocks.push({ kind, label: section.title, markdown: body });
        continue;
      }
      const resolved = resolveSectionChildren(section.children, list);
      section.children.forEach((child, index) => {
        const goalId = resolved[index];
        const body = trimLines(child.lines);
        if (!goalId || !goalPages.has(goalId)) {
          // 匹配不上（例如复盘提到了已删除的目标）：放进总览，内容不丢
          const block = body ? `### ${child.title}\n${body}` : `### ${child.title}`;
          overviewBlocks.push({ kind, label: section.title, markdown: block });
          return;
        }
        const page = goalPages.get(goalId);
        page.blocks.push({ kind, label: section.title, heading: child.title, markdown: body });
        if (kind === 'progress' && !page.statusNote) page.statusNote = statusNoteOf(child.title);
        goalBlockCount += 1;
      });
    }

    const goalList = list.map((goal) => goalPages.get(goal.id)).filter(Boolean);
    const overview = { key: 'overview', kind: 'overview', goalId: null, goal: null, title: '总览', statusNote: '', blocks: overviewBlocks };
    // 完全没有按目标分组（例如输出格式变了）：保持「一页看全文」，绝不丢内容
    const hasGoalPages = goalBlockCount > 0;
    const pages = hasGoalPages ? [overview, ...goalList] : [overview];
    if (!hasGoalPages && !overviewBlocks.length && raw.trim()) {
      overviewBlocks.push({ kind: 'raw', label: '', markdown: raw.trim() });
    }
    return {
      title: doc.title || '',
      overview,
      goals: goalList,
      pages,
      hasGoalPages,
      goalCount: goalList.length,
    };
  }

  return {
    buildReviewPages,
    parseSections,
    classifySection,
    normalizeGoalHeading,
    statusNoteOf,
    matchGoalHeading,
    goalDisplayName,
  };
});
