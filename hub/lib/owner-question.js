'use strict';

/**
 * 任务完成后的「主人提问」识别（P0-5）。
 *
 * 背景：执行设备/大脑经常在任务输出最后问主人一句（「要我按这个修正版直接生成
 * 完整实现指令吗？」），但任务这时已经是 completed 终态，Hub 不会给任何回答入口，
 * 主人只能在任务抽屉里翻出原文、再点「继续任务」手动打字，非常折腾。
 *
 * 本模块只做两件事：
 *  - 从任务输出里识别「结尾的、明确在问主人的」那一句（宁缺毋滥，识别不到就不打扰）；
 *  - 把「是 / 否 / 其它」三种回答规范成跟进任务的指令文本（回答=继续这一线索任务）。
 *
 * 纯函数，便于单元测试；持久化/广播由 hub 负责。
 */

const util = require('./util');

const QUESTION_MAX = 400;
const OUTPUT_SCAN_MAX = 200000;
/** 从输出末尾往前最多看几行非空内容：问题通常就在最后，隔太多行就不算「结尾提问」。 */
const TAIL_LINE_WINDOW = 4;

const CHOICES = ['yes', 'no', 'other'];

/** 标准三选项：是 / 否 / 其它（其它需要主人填文本）。 */
function defaultOptions() {
  return [
    { id: 'yes', label: '是' },
    { id: 'no', label: '否' },
    { id: 'other', label: '其它' },
  ];
}

/** 输出文本：优先 markdown，其次 text。 */
function outputText(output) {
  if (!util.isPlainObject(output)) return '';
  return util.str(output.markdown || output.text || '', OUTPUT_SCAN_MAX);
}

/** 去掉行首的引用/列表/标题等 Markdown 标记，留下正文。 */
function stripLineMarkers(line) {
  return util
    .str(line, QUESTION_MAX * 2)
    .replace(/^[\s>]+/, '')
    .replace(/^(?:[-*+]\s+|\d{1,2}[.)、]\s*)/, '')
    .replace(/^#{1,6}\s*/, '')
    .trim();
}

/** 去掉行尾的 Markdown 装饰符与多余标点，便于判断「是否以问号结尾」。 */
function stripLineTail(line) {
  return util
    .str(line, QUESTION_MAX * 2)
    .replace(/[\s*_`~"'”’）)\]】」』>]+$/u, '')
    .trim();
}

/** 这句话是否明确在问主人（有第二人称/请求继续的语义），避免把自问自答当提问。 */
function looksLikeOwnerQuestion(line) {
  const text = stripLineTail(stripLineMarkers(line));
  if (!text) return false;
  if (!/[？?]$/.test(text)) return false;
  const body = text.slice(0, -1).trim();
  if (body.length < 5) return false;
  if (body.length > QUESTION_MAX) return false;
  // 代码/日志行里的问号不算（例如 URL query、正则、断言）。
  if (/[a-z][a-z0-9+.-]*:\/\//i.test(body)) return false;
  if (/[`=<>{}|&]/.test(body)) return false;
  return (
    /(吗|呢|是否|要不要|需不需要|需要我|要我|请我|继续|确认|批准|同意|选择|选哪|哪个|哪一种|怎么|如何|行不行|可不可以|有没有|还是)/.test(
      body,
    )
    || /\b(shall|should|do you|would you|can you|want me|proceed|confirm|continue|which)\b/i.test(body)
  );
}

/**
 * 从任务输出里提取结尾的主人提问。
 * @param {object} output 任务 output（{text, markdown, ...}）
 * @returns {string} 提问原文；不是结尾提问返回 ''
 */
function extractQuestionText(output) {
  const text = outputText(output);
  if (!text) return '';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let scanned = 0;
  let inFence = false;
  // 从后往前扫：记录代码块状态，只在「非代码块」的行里找结尾提问。
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i];
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (!raw.trim()) continue;
    if (inFence) continue;
    scanned += 1;
    if (scanned > TAIL_LINE_WINDOW) break;
    if (looksLikeOwnerQuestion(raw)) return stripLineTail(stripLineMarkers(raw)).slice(0, QUESTION_MAX);
  }
  return '';
}

/**
 * 构造待回答问题对象；识别不到返回 null。
 * @param {object} output
 * @param {{now?: string}} [options]
 * @returns {{text:string, at:string, options:object[], answeredAt:string|null, answeredChoice:string|null, replyTaskId:string|null}|null}
 */
function detectOwnerQuestion(output, options = {}) {
  const text = extractQuestionText(output);
  if (!text) return null;
  return {
    text,
    at: util.str(options.now, 40) || new Date().toISOString(),
    options: defaultOptions(),
    answeredAt: null,
    answeredChoice: null,
    replyTaskId: null,
  };
}

/** 归一化已持久化的提问（兼容旧数据/脏数据）；answeredAt 存在即视为已回答。 */
function normalizeQuestion(raw) {
  if (!util.isPlainObject(raw)) return null;
  const text = util.str(raw.text, QUESTION_MAX * 2).trim();
  if (!text) return null;
  const options = util
    .arr(raw.options)
    .filter((option) => util.isPlainObject(option) && util.str(option.id) && util.str(option.label))
    .slice(0, 6)
    .map((option) => ({
      id: util.str(option.id, 20),
      label: util.str(option.label, 40),
    }));
  const choice = util.str(raw.answeredChoice, 20);
  return {
    text: text.slice(0, QUESTION_MAX),
    at: util.str(raw.at, 40) || new Date().toISOString(),
    options: options.length ? options : defaultOptions(),
    answeredAt: util.str(raw.answeredAt, 40) || null,
    answeredChoice: CHOICES.includes(choice) ? choice : null,
    replyTaskId: util.str(raw.replyTaskId, 80) || null,
  };
}

/** 该提问是否仍在等主人回答。 */
function isPending(question) {
  if (!util.isPlainObject(question)) return false;
  if (util.str(question.answeredAt, 40)) return false;
  return Boolean(util.str(question.text, QUESTION_MAX * 2).trim());
}

/** 规范回答动作：yes / no / other；非法返回 null。 */
function normalizeChoice(raw) {
  const value = util.str(raw, 20).toLowerCase();
  if (CHOICES.includes(value)) return value;
  return null;
}

/**
 * 把「是 / 否 / 其它」的回答变成跟进任务指令：回答落在原来的线索任务里继续，
 * 而不是让主人重新描述一遍上下文（createFollowUp 已经带上前一轮输出）。
 * @param {object} question 归一化后的提问
 * @param {string} choice yes|no|other
 * @param {string} [text] choice=other 时的自由文本
 * @returns {string}
 */
function buildReplyInstruction(question, choice, text) {
  const asked = util.str(question && question.text, QUESTION_MAX * 2).trim();
  const answer = util.str(text, 4000).trim();
  const quote = asked ? `你在上一轮任务结尾问我：「${asked}」。` : '你在上一轮任务结尾问了我一个问题。';
  if (choice === 'yes') return `${quote}主人的回答是：是。请直接按此继续执行。`;
  if (choice === 'no') return `${quote}主人的回答是：否，不用继续。`;
  return `${quote}主人的回答是：${answer || '（未填写）'}。请按这个回答继续执行。`;
}

module.exports = {
  CHOICES,
  QUESTION_MAX,
  TAIL_LINE_WINDOW,
  defaultOptions,
  outputText,
  looksLikeOwnerQuestion,
  extractQuestionText,
  detectOwnerQuestion,
  normalizeQuestion,
  isPending,
  normalizeChoice,
  buildReplyInstruction,
};
