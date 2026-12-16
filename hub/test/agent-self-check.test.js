'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTestHub,
  request,
  makeManifest,
  registerDevice,
  heartbeat,
  adminHeaders,
} = require('./_helpers');

const CURRENT = 'a'.repeat(64);
const OLD = 'b'.repeat(64);

test('设备代理版本自检：最新/过期/未上报与 /api/system/self-check', async (t) => {
  const env = await startTestHub(t, { agentFingerprint: CURRENT });
  const latest = await registerDevice(env, makeManifest({ name: '最新机', agentFingerprint: CURRENT }));
  const old = await registerDevice(env, makeManifest({ name: '旧机', agentFingerprint: OLD }));
  const unknown = await registerDevice(env, makeManifest({ name: '旧代理' }));

  const devicesRes = await request(env.base, 'GET', '/api/devices', { headers: adminHeaders(env) });
  assert.equal(devicesRes.status, 200);
  const byId = Object.fromEntries(devicesRes.json.devices.map((d) => [d.id, d]));
  assert.equal(byId[latest.id].agentCheck.status, 'latest');
  assert.equal(byId[latest.id].agentCheck.current, true);
  assert.equal(byId[old.id].agentCheck.status, 'outdated');
  assert.equal(byId[old.id].agentCheck.outdated, true);
  assert.equal(byId[old.id].agentCheck.reportedShort, 'bbbbbbbbbbbb');
  assert.equal(byId[old.id].agentCheck.expectedShort, 'aaaaaaaaaaaa');
  assert.equal(byId[unknown.id].agentCheck.status, 'unknown');

  const checkRes = await request(env.base, 'GET', '/api/system/self-check', { headers: adminHeaders(env) });
  assert.equal(checkRes.status, 200);
  assert.equal(checkRes.json.selfCheck.expectedFingerprint, CURRENT);
  assert.equal(checkRes.json.selfCheck.total, 3);
  assert.equal(checkRes.json.selfCheck.latest, 1);
  assert.equal(checkRes.json.selfCheck.outdated, 1);
  assert.equal(checkRes.json.selfCheck.unknown, 1);
  assert.equal(checkRes.json.selfCheck.allLatest, false);

  const anonymous = await request(env.base, 'GET', '/api/system/self-check', {});
  assert.equal(anonymous.status, 401);
});

test('心跳上报指纹：更新后从过期变最新，快照带自检汇总', async (t) => {
  const env = await startTestHub(t, { agentFingerprint: CURRENT });
  const old = await registerDevice(env, makeManifest({ name: '旧机', agentFingerprint: OLD }));

  const snap1 = env.hub.snapshot(50);
  assert.equal(snap1.agentSelfCheck.outdated, 1);
  assert.equal(snap1.agentSelfCheck.devices[0].status, 'outdated');

  const beat = await heartbeat(env, old, { agentFingerprint: CURRENT });
  assert.equal(beat.status, 200);
  const device = env.hub.devices.get(old.id);
  assert.equal(device.agentFingerprint, CURRENT);
  assert.equal(env.hub.deviceToJson(device).agentCheck.status, 'latest');

  const snap2 = env.hub.snapshot(50);
  assert.equal(snap2.agentSelfCheck.latest, 1);
  assert.equal(snap2.agentSelfCheck.outdated, 0);
  assert.equal(snap2.agentSelfCheck.allLatest, true);
});

test('指纹持久化：serializeState 保存，_restoreDevice 恢复后仍能自检', async (t) => {
  const env = await startTestHub(t, { agentFingerprint: CURRENT });
  const device = await registerDevice(env, makeManifest({ name: '设备', agentFingerprint: OLD }));
  const saved = env.hub.serializeState().devices.find((d) => d.id === device.id);
  assert.equal(saved.agentFingerprint, OLD);
  assert.ok(saved.agentFingerprintAt, '应记录指纹上报时间');
  const restored = env.hub._restoreDevice(saved);
  assert.equal(restored.agentFingerprint, OLD);
  assert.equal(env.hub._deviceAgentCheck(restored).status, 'outdated');
});
