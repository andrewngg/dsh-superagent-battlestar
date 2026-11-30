'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildReviewPages, parseSections, matchGoalHeading, normalizeGoalHeading, statusNoteOf } =
  require('../web/assets/review-pages.js');

const GOALS = [
  { id: 'goal_hukqu34i', nickname: '求职', title: '以自由职业/远程工作方式获得稳定收入', status: 'active' },
  { id: 'goal_rtc1h1s5', nickname: '自由职业', title: '自由职业接单', status: 'paused' },
  { id: 'goal_2yrxsavv', nickname: '反腐AI', title: '反腐 AI 助手', status: 'active' },
];

/** 与 Hub 实际产出的复盘同构（第 3、5 段只有名字，没有 goal id）。 */
const REVIEW = `# 每日总结 2026-11-29

> 生成于 22:00，覆盖 3 个长期目标。

## 1. 目标进度

### 目标 1｜反腐AI（goal_2yrxsavv）—— 进行中（运行稳定，无功能进展）

- 今日检查 2 次，均未发现新的功能进展。

### 目标 2｜求职（goal_hukqu34i）—— 受阻（连续失败）

- 投递脚本连续 3 次失败。

### 目标 3｜自由职业（goal_rtc1h1s5）—— 已暂停 / 实际停滞

- 目标处于暂停状态。

## 2. 任务与子任务复盘（今天的完成 / 失败 / 取消 / 滞留，瓶颈与原因）

**瓶颈与原因**：工作机长时间离线。

## 3. 明天的工作方向（按目标分组）

### 目标 1｜反腐AI

1. 补一次端到端回归。

### 目标 2｜求职

1. 修复投递脚本。

### 目标 3｜自由职业

1. 等目标恢复后再安排。

## 4. 需要老板确认的事项

- 是否把「自由职业」目标恢复为进行中？

## 5. 目标下一步细节（每个目标 1-3 条可执行动作 + 验收标准）

### 目标 1｜反腐AI

1. 跑回归脚本，验收：全绿。

### 目标 2｜求职

1. 重写投递脚本，验收：连续 3 天成功。

### 目标 3｜自由职业

1. 梳理接单渠道，验收：列出 3 个渠道。
`;

test('复盘解析：按目标归并 1/3/5 三段，总览保留任务复盘与待确认', () => {
  const result = buildReviewPages(REVIEW, GOALS);
  assert.equal(result.title, '每日总结 2026-11-29');
  assert.equal(result.hasGoalPages, true);
  assert.equal(result.goalCount, 3);
  assert.equal(result.pages.length, 4);
  assert.equal(result.pages[0].key, 'overview');
  assert.deepEqual(result.pages.slice(1).map((page) => page.key), [
    'goal:goal_hukqu34i',
    'goal:goal_rtc1h1s5',
    'goal:goal_2yrxsavv',
  ]);

  const jianzhi = result.pages[1];
  assert.equal(jianzhi.title, '求职');
  assert.equal(jianzhi.statusNote, '受阻（连续失败）');
  assert.deepEqual(jianzhi.blocks.map((block) => block.kind), ['progress', 'plan', 'detail']);
  assert.match(jianzhi.blocks[0].markdown, /投递脚本连续 3 次失败/);
  assert.match(jianzhi.blocks[1].markdown, /修复投递脚本/);
  assert.match(jianzhi.blocks[2].markdown, /连续 3 天成功/);

  const overview = result.pages[0];
  const overviewText = overview.blocks.map((block) => block.markdown).join('\n');
  assert.match(overviewText, /生成于 22:00/);
  assert.match(overviewText, /瓶颈与原因/);
  assert.match(overviewText, /是否把「自由职业」目标恢复为进行中/);
  // 总览里不应再出现被分到目标页的正文
  assert.doesNotMatch(overviewText, /投递脚本连续 3 次失败/);
  assert.doesNotMatch(overviewText, /连续 3 天成功/);
});

test('复盘解析：只有姓名没有 id 的小节也能匹配（含顺序回填）', () => {
  const md = `# 每日总结 2026-11-28

## 1. 目标进度

### 目标 1｜反腐AI—— 进行中
进展 A

### 目标 2｜求职—— 受阻
进展 B

## 3. 明天的工作方向（按目标分组）

### 反腐AI
方向 A

### 求职
方向 B
`;
  const pair = GOALS.filter((goal) => goal.id !== 'goal_rtc1h1s5');
  const result = buildReviewPages(md, pair);
  assert.equal(result.hasGoalPages, true);
  const antiCorruption = result.pages.find((page) => page.key === 'goal:goal_2yrxsavv');
  assert.ok(antiCorruption);
  assert.equal(antiCorruption.statusNote, '进行中');
  assert.match(antiCorruption.blocks.map((block) => block.markdown).join('\n'), /进展 A/);
  assert.match(antiCorruption.blocks.map((block) => block.markdown).join('\n'), /方向 A/);
  const job = result.pages.find((page) => page.key === 'goal:goal_hukqu34i');
  assert.match(job.blocks.map((block) => block.markdown).join('\n'), /进展 B/);
});

test('复盘解析：完全认不出名字时按顺序回填（数量一致才回填）', () => {
  const md = `# 每日总结 2026-11-25

## 1. 目标进度

### 甲目标—— 进行中
进展 A

### 乙目标—— 受阻
进展 B
`;
  const two = buildReviewPages(md, GOALS.slice(0, 2));
  const jobPage = two.pages.find((page) => page.key === 'goal:goal_hukqu34i');
  const freePage = two.pages.find((page) => page.key === 'goal:goal_rtc1h1s5');
  assert.match(jobPage.blocks.map((block) => block.markdown).join('\n'), /进展 A/);
  assert.match(freePage.blocks.map((block) => block.markdown).join('\n'), /进展 B/);
  // 数量不一致（3 个目标 / 2 个小节）时不回填，全部留在总览
  const three = buildReviewPages(md, GOALS);
  assert.equal(three.hasGoalPages, false);
  assert.match(three.pages[0].blocks.map((block) => block.markdown).join('\n'), /进展 A/);
});

test('复盘解析：未知/已删除目标的小节退回总览，内容不丢', () => {
  const md = `# 每日总结 2026-11-27

## 1. 目标进度

### 目标 1｜求职（goal_hukqu34i）—— 进行中
进展 A

### 目标 9｜已删除的目标—— 已停止
这段不能丢
`;
  const result = buildReviewPages(md, GOALS.slice(0, 1));
  const overviewText = result.pages[0].blocks.map((block) => block.markdown).join('\n');
  assert.match(overviewText, /已删除的目标/);
  assert.match(overviewText, /这段不能丢/);
});

test('复盘解析：没有按目标分组时退化成单页全文', () => {
  const md = `# 每日总结 2026-11-26

## 今日总结
今天主要在等设备上线，没有可交付的进展。
`;
  const result = buildReviewPages(md, GOALS);
  assert.equal(result.hasGoalPages, false);
  assert.equal(result.pages.length, 1);
  assert.equal(result.pages[0].key, 'overview');
  assert.match(result.pages[0].blocks.map((block) => block.markdown).join('\n'), /等设备上线/);
});

test('复盘解析：空内容 / 无标题不崩', () => {
  const empty = buildReviewPages('', GOALS);
  assert.equal(empty.pages.length, 1);
  assert.equal(empty.pages[0].blocks.length, 0);
  const noGoals = buildReviewPages(REVIEW, []);
  assert.equal(noGoals.pages.length, 1);
  assert.match(noGoals.pages[0].blocks.map((block) => block.markdown).join('\n'), /瓶颈与原因/);
});

test('复盘解析：代码块里的 # 不会被当成标题', () => {
  const md = `# 每日总结

## 2. 任务与子任务复盘

\`\`\`
# 这是注释，不是标题
\`\`\`

## 4. 需要老板确认的事项

- 无
`;
  const doc = parseSections(md);
  assert.equal(doc.sections.length, 2);
  assert.match(doc.sections[0].intro.join('\n'), /这是注释/);
  const result = buildReviewPages(md, GOALS);
  assert.equal(result.pages.length, 1);
  assert.match(result.pages[0].blocks.map((block) => block.markdown).join('\n'), /这是注释/);
});

test('标题归一化与状态备注', () => {
  assert.equal(normalizeGoalHeading('目标 1｜反腐AI（goal_2yrxsavv）—— 进行中（运行稳定）'), '反腐AI');
  assert.equal(normalizeGoalHeading('目标 2｜求职'), '求职');
  assert.equal(statusNoteOf('目标 2｜求职（goal_hukqu34i）—— 受阻（连续失败）'), '受阻（连续失败）');
  assert.equal(statusNoteOf('目标 1｜反腐AI'), '');
  assert.deepEqual(matchGoalHeading('### 反腐AI', GOALS), { id: 'goal_2yrxsavv', score: 2 });
  assert.equal(matchGoalHeading('目标 3｜完全没见过的目标', GOALS), null);
});
