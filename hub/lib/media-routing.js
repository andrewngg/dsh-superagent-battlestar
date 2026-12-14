'use strict';

/**
 * 媒体生成专机路由（生图 / 生视频 / ComfyUI 工作流）。
 *
 * 背景：Hub 里同一台设备既可能是「母机（跑项目、连 Hermes/OpenCode）」，
 * 也可能是「媒体专机（ComfyUI/GPU，专门生图生视频）」。用户在指令里写「本机」
 * 时常常只是口语（“在本机用 FFmpeg 合成”），并不希望生图生视频任务落到母机上。
 *
 * 规则：
 * - 指令里出现生图/生视频意图（即梦、可灵、ComfyUI、图生视频……）时，任务集中派到媒体专机；
 * - 只有指令明确点名了「另一台具体设备」时才尊重用户（由调用方判断 mention 是否泛称）；
 * - 媒体专机可以用系统设置 mediaDeviceId 显式指定，否则按设备标签自动挑
 *   （ComfyUI / 视频生成 / 生图 / GPU），在线设备优先。
 */

const MEDIA_INTENT_RE =
  /(?:生图|出图|作图|画图|文生图|图生图|生视频|出片|成片|ai\s*视频|文生视频|图生视频|图生动画|视频生成|分镜生成|即梦|可灵|kling|jimeng|comfyui|comfy|stable\s?diffusion|sdxl|flux|midjourney|runway|pika|veo|sora|text[- ]to[- ]image|text[- ]to[- ]video|image[- ]to[- ]video)/i;

/** 口语里的「本机」泛称：不算点名具体设备，媒体任务仍应改派媒体专机。 */
const GENERIC_ALIASES = new Set([
  '本机',
  '本地',
  '电脑',
  '主机',
  '本电脑',
  '此电脑',
  '这台电脑',
  '这台机器',
  '本机器',
  '本设备',
  '该电脑',
]);

const TAG_HINTS = [
  { re: /comfyui|comfy/i, weight: 6 },
  { re: /视频生成|生视频|生图|出图|图生视频|文生视频/i, weight: 5 },
  { re: /^gpu$|显卡/i, weight: 3 },
];
const NAME_HINTS = [/comfyui/i, /peasant/i];

function textOf(value) {
  return String(value == null ? '' : value);
}

/**
 * 判断指令是否是「媒体生成」任务。
 * @param {string} instruction
 * @returns {boolean}
 */
function isMediaGenerationInstruction(instruction) {
  return MEDIA_INTENT_RE.test(textOf(instruction));
}

/**
 * 设备点名的 matchedText 是否只是「本机/电脑」这类泛称。
 * @param {string} matchedText
 * @returns {boolean}
 */
function isGenericDeviceAlias(matchedText) {
  const text = textOf(matchedText).replace(/\s+/g, '').toLowerCase();
  return GENERIC_ALIASES.has(text);
}

function scoreDevice(device) {
  if (!device || device.disabled) return 0;
  let score = 0;
  const tags = Array.isArray(device.tags) ? device.tags : [];
  for (const tag of tags) {
    for (const hint of TAG_HINTS) {
      if (hint.re.test(textOf(tag))) score += hint.weight;
    }
  }
  const name = textOf(device.nickname) + ' ' + textOf(device.name);
  for (const re of NAME_HINTS) {
    if (re.test(name)) score += 5;
  }
  // 生图生视频需要桌面端（ComfyUI/GPU），手机上做不了。
  const platform = textOf(device.platform).toLowerCase();
  if (platform === 'android' || platform === 'ios') return 0;
  if (device.online) score += 1;
  return score;
}

/**
 * 挑选媒体专机。
 * @param {Iterable<object>} devices Hub 设备（含 id/name/nickname/tags/platform/online/disabled）
 * @param {string} [preferredId] 系统设置里显式指定的设备 id
 * @returns {object|null}
 */
function pickMediaDevice(devices, preferredId = '') {
  const list = devices ? [...devices] : [];
  const configured = textOf(preferredId).trim();
  if (configured) {
    const match = list.find((device) => device && device.id === configured);
    if (match) return match;
  }
  let best = null;
  let bestScore = 0;
  for (const device of list) {
    const score = scoreDevice(device);
    if (!score) continue;
    if (score > bestScore || (score === bestScore && device.online && best && !best.online)) {
      best = device;
      bestScore = score;
    }
  }
  // 门槛：至少要命中一个媒体标签/名称，避免把普通电脑误判成媒体专机。
  return bestScore >= 5 ? best : null;
}

module.exports = {
  MEDIA_INTENT_RE,
  GENERIC_ALIASES,
  isMediaGenerationInstruction,
  isGenericDeviceAlias,
  pickMediaDevice,
};
