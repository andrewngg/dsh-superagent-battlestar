'use strict';

/**
 * 生图/生视频任务「媒体专机」路由回归：
 * - 指令里写「本机」这类泛称时，媒体任务也应改派到 ComfyUI/GPU 设备；
 * - 明确点名另一台具体设备时才按点名走；
 * - 系统设置 mediaDeviceId 可显式指定，非法值报错。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isMediaGenerationInstruction,
  isGenericDeviceAlias,
  pickMediaDevice,
} = require('../lib/media-routing.js');

const {
  startTestHub,
  makeManifest,
  registerDevice,
  heartbeat,
  createTask,
} = require('./_helpers.js');

function device(overrides = {}) {
  return {
    id: 'dev_media',
    name: 'ComfyUI 工作机 · Hermes 调度',
    platform: 'windows',
    tags: ['ComfyUI', '视频生成', 'GPU'],
    online: true,
    disabled: false,
    ...overrides,
  };
}

test('媒体意图识别：生图/生视频/ComfyUI 命中，普通文案不命中', () => {
  assert.equal(isMediaGenerationInstruction('用即梦生一张产品图'), true);
  assert.equal(isMediaGenerationInstruction('可灵做个 5 秒图生视频'), true);
  assert.equal(isMediaGenerationInstruction('跑一个 ComfyUI workflow 出图'), true);
  assert.equal(isMediaGenerationInstruction('text-to-video pipeline'), true);
  assert.equal(isMediaGenerationInstruction('总结这周的会议纪要'), false);
});

test('泛称识别：本机/电脑算泛称，具体设备名不算', () => {
  assert.equal(isGenericDeviceAlias('本机'), true);
  assert.equal(isGenericDeviceAlias('这台电脑'), true);
  assert.equal(isGenericDeviceAlias('ComfyUI 工作机'), false);
  assert.equal(isGenericDeviceAlias('Peasant'), false);
});

test('媒体专机挑选：优先 ComfyUI 标签，忽略手机与普通电脑', () => {
  const plain = device({ id: 'dev_plain', name: '主工作机 · DESKTOP-1', tags: ['本机', '母机'] });
  const phone = device({ id: 'dev_phone', name: '手机工作机', platform: 'android', tags: ['手机', 'ComfyUI'] });
  const media = device({ id: 'dev_media2', name: 'Peasant', tags: ['ComfyUI', '视频生成'] });
  assert.equal(pickMediaDevice([plain, phone, media]).id, 'dev_media2');
  // 显式指定优先（即使标签不匹配）。
  assert.equal(pickMediaDevice([plain, media], 'dev_plain').id, 'dev_plain');
  // 没有任何媒体标签时返回 null，不硬挑。
  assert.equal(pickMediaDevice([plain, phone]), null);
});

test('建任务：指令写「本机生图」也改派媒体专机并记录事件', async (t) => {
  const env = await startTestHub(t);
  const main = await registerDevice(
    env,
    makeManifest({ name: '主工作机 · DESKTOP-M1', platform: 'windows', tags: ['本机', '母机'] }),
  );
  const media = await registerDevice(
    env,
    makeManifest({ name: 'ComfyUI 工作机 · Peasant', platform: 'windows', tags: ['ComfyUI', '视频生成', 'GPU'] }),
  );
  await heartbeat(env, main, {});
  await heartbeat(env, media, {});
  const task = await createTask(env, {
    instruction: '在本机用即梦生图 + 可灵做图生视频，先出一版样片',
    requirements: { deviceId: main.deviceId },
  });
  assert.equal(task.requirements.deviceId, media.deviceId);
  assert.ok(
    task.events.some((event) => event.type === 'media-route'),
    `应记录 media-route 事件：${JSON.stringify(task.events)}`,
  );
});

test('建任务：明确点名另一台设备时尊重点名', async (t) => {
  const env = await startTestHub(t);
  const media = await registerDevice(
    env,
    makeManifest({ name: 'ComfyUI 工作机 · Peasant', platform: 'windows', tags: ['ComfyUI', '视频生成'] }),
  );
  const workforce = await registerDevice(
    env,
    makeManifest({ name: 'Workforce 工作机', platform: 'windows', tags: ['worker', 'Hermes'] }),
  );
  await heartbeat(env, media, {});
  await heartbeat(env, workforce, {});
  const task = await createTask(env, {
    instruction: '在 Workforce 工作机 上生图并出片',
  });
  assert.equal(task.requirements.deviceId, workforce.deviceId);
});

test('系统设置：mediaDeviceId 校验与生效', async (t) => {
  const env = await startTestHub(t);
  const plain = await registerDevice(
    env,
    makeManifest({ name: '主工作机 · DESKTOP-M2', platform: 'windows', tags: ['本机'] }),
  );
  const media = await registerDevice(
    env,
    makeManifest({ name: '普通工作站 · 无媒体标签', platform: 'windows', tags: [] }),
  );
  await heartbeat(env, plain, {});
  await heartbeat(env, media, {});
  assert.throws(() => env.hub.updateSettings({ mediaDeviceId: 'dev_missing' }), /媒体专机不存在/);
  const settings = env.hub.updateSettings({ mediaDeviceId: media.deviceId });
  assert.equal(settings.mediaDeviceId, media.deviceId);
  const task = await createTask(env, {
    instruction: '用即梦生图',
    requirements: { deviceId: plain.deviceId },
  });
  assert.equal(task.requirements.deviceId, media.deviceId);
});
