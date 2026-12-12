'use strict';

/**
 * 发版后用：POST /api/devices/:id/restart-agent 让在线设备代理重启并加载新代码。
 * 设备在下一拍心跳里拿到 restart_agent 命令；离线设备 409；非管理员 401。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  makeManifest,
  startTestHub,
  registerDevice,
  request,
  adminHeaders,
  heartbeat,
} = require('./_helpers');

test('重启设备代理：管理员可下发 restart_agent，设备心跳取到命令', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest());
  const res = await request(env.base, 'POST', `/api/devices/${device.id}/restart-agent`, {
    headers: adminHeaders(env),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  const beat = await heartbeat(env, device);
  assert.equal(beat.status, 200);
  const commands = beat.json.commands || [];
  assert.ok(commands.some((cmd) => cmd.type === 'restart_agent'), '心跳应带回 restart_agent 命令');
});

test('重启设备代理：设备令牌无权调用', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest());
  const res = await request(env.base, 'POST', `/api/devices/${device.id}/restart-agent`, {
    headers: { 'x-butler-device': device.token },
  });
  assert.equal(res.status, 401);
});

test('重启设备代理：离线设备返回 409', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest());
  env.hub.markDeviceOffline(env.hub.devices.get(device.id), 'test');
  const res = await request(env.base, 'POST', `/api/devices/${device.id}/restart-agent`, {
    headers: adminHeaders(env),
  });
  assert.equal(res.status, 409);
});