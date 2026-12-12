'use strict';

/**
 * 「在设备上打开可见浏览器」（扫码登录）链路。
 *
 * 背景：Hermes 的 browser_exec 默认无头（browser.headed 未开），任务里让 CLI
 * 「打开 web whatsapp 等主人扫码」时用户永远看不到窗口，任务空转后被取消
 * （task_hpc6t4pv）。修复方式是让主人在控制台设备详情里，把网址下发到设备
 * 自己的可见浏览器打开——这条测试锁住 Hub 接口、命令下发与前端入口。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  startTestHub,
  request,
  makeManifest,
  registerDevice,
  heartbeat,
  adminHeaders,
} = require('./_helpers.js');

const ROOT = path.resolve(__dirname, '..', '..');

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

async function onlineDevice(env, manifest) {
  const device = await registerDevice(env, manifest);
  const hb = await heartbeat(env, device, {});
  assert.equal(hb.status, 200);
  return device;
}

test('管理员可以把网址下发到在线设备，下一次心跳取到 open_url 命令', async (t) => {
  const env = await startTestHub(t);
  const device = await onlineDevice(env, makeManifest({ name: '书房工作站', platform: 'windows' }));

  const res = await request(env.base, 'POST', `/api/devices/${device.deviceId}/open-url`, {
    headers: adminHeaders(env),
    body: { url: 'https://web.whatsapp.com' },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.match(res.json.commandId, /^cmd_/, '应返回命令 id');

  const hb = await heartbeat(env, device, {});
  assert.equal(hb.status, 200);
  const commands = hb.json.commands || [];
  const openCmd = commands.find((cmd) => cmd.type === 'open_url');
  assert.ok(openCmd, '设备心跳应取到 open_url 命令');
  assert.equal(openCmd.payload.url, 'https://web.whatsapp.com');
  assert.equal(openCmd.id, res.json.commandId, '命令 id 应与下发时一致');
});

test('只接受 http/https 网址，其它协议 400', async (t) => {
  const env = await startTestHub(t);
  const device = await onlineDevice(env, makeManifest({ platform: 'windows' }));

  for (const url of ['javascript:alert(1)', 'file:///C:/Windows', 'web.whatsapp.com', '']) {
    const res = await request(env.base, 'POST', `/api/devices/${device.deviceId}/open-url`, {
      headers: adminHeaders(env),
      body: { url },
    });
    assert.equal(res.status, 400, `非法网址应被拒绝：${url}`);
  }

  const longUrl = `https://example.com/${'a'.repeat(2100)}`;
  const longRes = await request(env.base, 'POST', `/api/devices/${device.deviceId}/open-url`, {
    headers: adminHeaders(env),
    body: { url: longUrl },
  });
  assert.equal(longRes.status, 400, '超长网址应被拒绝');
});

test('只有 Windows/macOS/Linux 设备支持打开网页，手机 409', async (t) => {
  const env = await startTestHub(t);
  const phone = await onlineDevice(env, makeManifest({ name: '手机', platform: 'android' }));

  const res = await request(env.base, 'POST', `/api/devices/${phone.deviceId}/open-url`, {
    headers: adminHeaders(env),
    body: { url: 'https://web.whatsapp.com' },
  });
  assert.equal(res.status, 409, res.text);
  assert.match(JSON.stringify(res.json), /Windows\/macOS\/Linux/);
});

test('离线设备拒绝下发 409，且需要管理员令牌', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ platform: 'windows' }));
  const internal = env.hub.devices.get(device.deviceId);
  assert.ok(internal, 'Hub 应保存设备');
  env.hub.markDeviceOffline(internal, '测试：模拟离线');
  assert.equal(internal.online, false);

  const offlineRes = await request(env.base, 'POST', `/api/devices/${device.deviceId}/open-url`, {
    headers: adminHeaders(env),
    body: { url: 'https://web.whatsapp.com' },
  });
  assert.equal(offlineRes.status, 409, '离线设备应拒绝下发');

  const anonymous = await request(env.base, 'POST', `/api/devices/${device.deviceId}/open-url`, {
    body: { url: 'https://web.whatsapp.com' },
  });
  assert.equal(anonymous.status, 401, '没有管理员令牌应 401');

  const heartbeatFirst = await heartbeat(env, device, {});
  assert.equal(heartbeatFirst.status, 200);
  const asDevice = await request(env.base, 'POST', `/api/devices/${device.deviceId}/open-url`, {
    headers: { 'x-butler-device-token': device.deviceToken },
    body: { url: 'https://web.whatsapp.com' },
  });
  assert.equal(asDevice.status, 403, '设备令牌不能调用管理员接口');
});

test('前端与文档入口齐全：设备详情表单、命令处理与提示文案', () => {
  const app = read('hub/web/assets/app.js');
  assert.match(app, /function openUrlOnRemoteDevice\(device, url\)/, '应有 openUrlOnRemoteDevice');
  assert.match(app, /function openUrlOnDevice\(device, form\)/, '应有表单提交处理器');
  assert.match(app, /devices\/\$\{encodeURIComponent\(device\.id\)\}\/open-url/, '应调用 open-url 接口');
  assert.match(app, /data-role="device-open-url"/, '设备抽屉应有网址输入框');
  assert.match(app, /在设备上打开可见浏览器/, '设备抽屉应有说明文字');

  const i18n = read('hub/web/assets/i18n.js');
  for (const phrase of [
    '在设备上打开可见浏览器（扫码/登录）',
    '在设备上打开',
    '网址',
    '只支持 http/https 网址',
  ]) {
    assert.ok(i18n.includes(`'${phrase}'`), `i18n 应包含英文词条：${phrase}`);
  }

  const http = read('hub/lib/http.js');
  assert.match(http, /rest === 'open-url'/, 'HTTP 层应暴露 open-url 路由');
  assert.match(http, /hub\.openUrlOnDevice\(device, body\.url\)/, 'HTTP 层应调用 Hub 方法');

  const hub = read('hub/lib/hub.js');
  assert.match(hub, /openUrlOnDevice\(device, url\)/, 'Hub 应实现 openUrlOnDevice');
  assert.match(hub, /type: 'open_url'/, '命令类型应为 open_url');

  const agent = read('device-agent/agent.js');
  assert.match(agent, /type === 'open_url'/, '设备代理应处理 open_url 命令');
  assert.match(agent, /_openVisibleUrl\(url\)/, '设备代理应启动可见浏览器');
  assert.match(agent, /url\.dll,FileProtocolHandler/, 'Windows 应经 rundll32 打开默认浏览器');

  const worker = read('device-agent/cli-worker.js');
  assert.match(worker, /【登录\/扫码守则】/, 'CLI 提示应注入登录/扫码守则');
  assert.match(worker, /browser\.headed/, '守则应提示有头浏览器开关');
});
