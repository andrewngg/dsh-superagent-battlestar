'use strict';

/**
 * Hub 系统设置（系统默认语言、派发主设备）。
 *
 * 保存位置：<dataDir>/settings.json（gitignore，和 state.json 同级）。
 * 语言值：'zh-CN'（默认）| 'en'。
 * 主设备（母机）：mainDeviceId；空字符串表示自动使用 Hub 所在的本机设备。
 * 手机提示音：taskSoundEnabled；false = 静音模式（任务开始/完成不在 APK 上响铃，免打扰模式始终静音）。
 * 设备心跳间隔：heartbeatIntervalMs（5000–300000，默认 30000）；随心跳/注册响应下发给设备代理，
 * 设备下一次心跳就按新间隔运行，Hub 的离线判定阈值同步放宽到「间隔 × 3」。
 * 媒体专机：mediaDeviceId；生图/生视频任务集中派到这台设备，空字符串表示按 ComfyUI/GPU 标签自动挑选。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SETTINGS = Object.freeze({
  language: 'zh-CN',
  mainDeviceId: '',
  mediaDeviceId: '',
  taskSoundEnabled: true,
  heartbeatIntervalMs: 30000,
});
const SUPPORTED_LANGUAGES = Object.freeze(['zh-CN', 'en']);
const LANGUAGE_LABELS = Object.freeze({ 'zh-CN': '简体中文', en: 'English' });
const MAX_MAIN_DEVICE_ID_LENGTH = 120;
const MAX_MEDIA_DEVICE_ID_LENGTH = 120;
const HEARTBEAT_INTERVAL_MIN_MS = 5000;
const HEARTBEAT_INTERVAL_MAX_MS = 300000;

function normalizeLanguage(value, fallback = DEFAULT_SETTINGS.language) {
  const text = typeof value === 'string' ? value.trim() : '';
  return SUPPORTED_LANGUAGES.includes(text) ? text : fallback;
}

/**
 * 严格校验语言值：非法值抛错（用于管理端 PATCH）。
 * @param {unknown} value
 * @returns {string}
 */
function assertLanguage(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!SUPPORTED_LANGUAGES.includes(text)) {
    throw new Error(`language 仅支持 ${SUPPORTED_LANGUAGES.join(' / ')}，收到：${String(value)}`);
  }
  return text;
}

/** 主设备 id：允许空字符串（自动选择本机设备）；仅裁剪空白与长度。 */
function normalizeMainDeviceId(value, fallback = DEFAULT_SETTINGS.mainDeviceId) {
  if (value === undefined) return fallback;
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  if (text.length > MAX_MAIN_DEVICE_ID_LENGTH) {
    throw new Error(`mainDeviceId 最多 ${MAX_MAIN_DEVICE_ID_LENGTH} 字符`);
  }
  return text;
}

function assertMainDeviceId(value) {
  return normalizeMainDeviceId(value, '');
}

/** 媒体专机 id：允许空字符串（按 ComfyUI/GPU 标签自动挑选）；仅裁剪空白与长度。 */
function normalizeMediaDeviceId(value, fallback = DEFAULT_SETTINGS.mediaDeviceId) {
  if (value === undefined) return fallback;
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  if (text.length > MAX_MEDIA_DEVICE_ID_LENGTH) {
    throw new Error(`mediaDeviceId 最多 ${MAX_MEDIA_DEVICE_ID_LENGTH} 字符`);
  }
  return text;
}

function assertMediaDeviceId(value) {
  return normalizeMediaDeviceId(value, '');
}

/** 手机提示音开关：布尔值；持久化损坏时静默回退默认值。 */
function normalizeTaskSoundEnabled(value, fallback = DEFAULT_SETTINGS.taskSoundEnabled) {
  return typeof value === 'boolean' ? value : fallback;
}

/** 严格校验提示音开关：非布尔值抛错（用于管理端 PATCH）。 */
function assertTaskSoundEnabled(value) {
  if (typeof value !== 'boolean') {
    throw new Error(`taskSoundEnabled 仅支持 true / false，收到：${String(value)}`);
  }
  return value;
}

function clampHeartbeatInterval(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(HEARTBEAT_INTERVAL_MAX_MS, Math.max(HEARTBEAT_INTERVAL_MIN_MS, Math.trunc(parsed)));
}

/** 设备心跳间隔：5–300 秒（毫秒存储）；持久化损坏时静默回退默认值。 */
function normalizeHeartbeatIntervalMs(value, fallback = DEFAULT_SETTINGS.heartbeatIntervalMs) {
  return clampHeartbeatInterval(value) || fallback;
}

/** 严格校验心跳间隔：非数字或越界抛错（用于管理端 PATCH）。 */
function assertHeartbeatIntervalMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`heartbeatIntervalMs 必须是数字（毫秒），收到：${String(value)}`);
  }
  if (parsed < HEARTBEAT_INTERVAL_MIN_MS || parsed > HEARTBEAT_INTERVAL_MAX_MS) {
    throw new Error(
      `heartbeatIntervalMs 需在 ${HEARTBEAT_INTERVAL_MIN_MS}–${HEARTBEAT_INTERVAL_MAX_MS} 毫秒之间（5–300 秒），收到：${parsed}`,
    );
  }
  return Math.trunc(parsed);
}

function mergeSettings(base, patch) {
  const next = { ...DEFAULT_SETTINGS, ...(base && typeof base === 'object' ? base : {}) };
  if (patch && typeof patch === 'object' && patch.language !== undefined) {
    next.language = normalizeLanguage(patch.language, next.language);
  }
  if (patch && typeof patch === 'object' && patch.mainDeviceId !== undefined) {
    next.mainDeviceId = normalizeMainDeviceId(patch.mainDeviceId, next.mainDeviceId);
  }
  if (patch && typeof patch === 'object' && patch.mediaDeviceId !== undefined) {
    next.mediaDeviceId = normalizeMediaDeviceId(patch.mediaDeviceId, next.mediaDeviceId);
  }
  if (patch && typeof patch === 'object' && patch.taskSoundEnabled !== undefined) {
    next.taskSoundEnabled = normalizeTaskSoundEnabled(patch.taskSoundEnabled, next.taskSoundEnabled);
  }
  if (patch && typeof patch === 'object' && patch.heartbeatIntervalMs !== undefined) {
    next.heartbeatIntervalMs = normalizeHeartbeatIntervalMs(patch.heartbeatIntervalMs, next.heartbeatIntervalMs);
  }
  return next;
}

function settingsFile(dataDir) {
  return path.join(String(dataDir || '.'), 'settings.json');
}

/**
 * 读取持久化设置；不存在或损坏时返回 null。
 * @param {string} dataDir
 * @returns {{language: string, mainDeviceId: string}|null}
 */
function readSettings(dataDir) {
  try {
    const raw = fs.readFileSync(settingsFile(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return mergeSettings(DEFAULT_SETTINGS, parsed);
  } catch {
    return null;
  }
}

/** 写入设置（原子写：先写 .tmp 再 rename）。 */
function writeSettings(dataDir, settings) {
  const file = settingsFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(mergeSettings(DEFAULT_SETTINGS, settings), null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

module.exports = {
  DEFAULT_SETTINGS,
  SUPPORTED_LANGUAGES,
  LANGUAGE_LABELS,
  MAX_MAIN_DEVICE_ID_LENGTH,
  MAX_MEDIA_DEVICE_ID_LENGTH,
  HEARTBEAT_INTERVAL_MIN_MS,
  HEARTBEAT_INTERVAL_MAX_MS,
  normalizeLanguage,
  assertLanguage,
  normalizeMainDeviceId,
  assertMainDeviceId,
  normalizeMediaDeviceId,
  assertMediaDeviceId,
  normalizeTaskSoundEnabled,
  assertTaskSoundEnabled,
  normalizeHeartbeatIntervalMs,
  assertHeartbeatIntervalMs,
  mergeSettings,
  settingsFile,
  readSettings,
  writeSettings,
};
