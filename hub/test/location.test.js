'use strict';

/**
 * 位置上报（老年定位）：设备以普通 BattleStar 设备身份注册，周期性
 * POST /api/devices/:id/location 上报经纬度/WiFi/电量；控制台读最新位置与轨迹，
 * 并可下发 request_location 命令让设备「立即报一次」。本用例覆盖鉴权、
 * 参数校验、SSE 广播与持久化恢复。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  startTestHub,
  startHubAt,
  makeTempDir,
  request,
  adminHeaders,
  deviceHeaders,
  registerDevice,
  openSse,
  readStateFile,
} = require('./_helpers.js');

async function makeReporter(env) {
  return registerDevice(env, {
    name: '爸妈的手机',
    platform: 'android',
    kind: 'android',
    agentVersion: '0.1.0',
    tags: ['location-reporter'],
    capabilities: { location: true },
  });
}

const SAMPLE = {
  lat: 3.139,
  lng: 101.687,
  accuracy: 25,
  battery: 68,
  wifi: [{ ssid: 'HOME-5G', rssi: -55, bssid: 'aa:bb:cc:dd:ee:ff' }],
  at: '2026-12-13T10:00:00Z',
};

test('位置上报：设备令牌上报 + 管理端读取 + 参数校验', async (t) => {
  const env = await startTestHub(t);
  const device = await makeReporter(env);

  // 设备令牌上报
  const posted = await request(
    env.base,
    'POST',
    `/api/devices/${device.deviceId}/location`,
    { headers: deviceHeaders(device), body: SAMPLE },
  );
  assert.equal(posted.status, 200);
  assert.equal(posted.json.ok, true);
  assert.ok(posted.json.location.id);
  assert.equal(posted.json.location.lat, 3.139);

  // 管理端读取
  const read = await request(
    env.base,
    'GET',
    `/api/devices/${device.deviceId}/location`,
    { headers: adminHeaders(env) },
  );
  assert.equal(read.status, 200);
  assert.equal(read.json.latest.lat, 3.139);
  assert.equal(read.json.history.length, 1);
  assert.equal(read.json.latest.wifi[0].ssid, 'HOME-5G');

  // 总览
  const list = await request(env.base, 'GET', '/api/location', { headers: adminHeaders(env) });
  assert.equal(list.status, 200);
  assert.equal(list.json.locations.length, 1);
  assert.equal(list.json.locations[0].deviceId, device.deviceId);
  assert.equal(list.json.locations[0].latest.lng, 101.687);

  // 缺经纬度 → 400
  const bad = await request(
    env.base,
    'POST',
    `/api/devices/${device.deviceId}/location`,
    { headers: deviceHeaders(device), body: { battery: 50 } },
  );
  assert.equal(bad.status, 400);

  // 未知设备 → 404
  const missing = await request(
    env.base,
    'GET',
    '/api/devices/nope/location',
    { headers: adminHeaders(env) },
  );
  assert.equal(missing.status, 404);

  // 无鉴权 → 401/403
  const noAuth = await request(env.base, 'GET', `/api/devices/${device.deviceId}/location`, {});
  assert.ok([401, 403].includes(noAuth.status), `无令牌应被拒绝，实际 ${noAuth.status}`);
});

test('位置上报：非法经纬度被拒绝、Wi-Fi 字段被归一化', async (t) => {
  const env = await startTestHub(t);
  const device = await makeReporter(env);

  const badLat = await request(
    env.base,
    'POST',
    `/api/devices/${device.deviceId}/location`,
    { headers: deviceHeaders(device), body: { lat: 'not-a-number', lng: 1 } },
  );
  assert.equal(badLat.status, 400);

  // 越界经纬度被夹取到合法范围
  const clamped = await request(
    env.base,
    'POST',
    `/api/devices/${device.deviceId}/location`,
    { headers: deviceHeaders(device), body: { lat: 120, lng: -500, wifi: 'oops' } },
  );
  assert.equal(clamped.status, 200);
  assert.equal(clamped.json.location.lat, 90);
  assert.equal(clamped.json.location.lng, -180);
  assert.deepEqual(clamped.json.location.wifi, []);
});

test('位置上报：history 按上限裁剪', async (t) => {
  const env = await startTestHub(t, { locationHistoryCap: 5 });
  const device = await makeReporter(env);

  for (let i = 0; i < 9; i += 1) {
    const res = await request(
      env.base,
      'POST',
      `/api/devices/${device.deviceId}/location`,
      { headers: deviceHeaders(device), body: { lat: 1 + i, lng: 2 + i, at: `2026-12-13T1${i % 10}:00:00Z` } },
    );
    assert.equal(res.status, 200);
  }
  const read = await request(
    env.base,
    'GET',
    `/api/devices/${device.deviceId}/location`,
    { headers: adminHeaders(env) },
  );
  assert.equal(read.json.history.length, 5);
  assert.equal(read.json.latest.lat, 9); // 最后一条（i=8 → lat 9）
});

test('位置上报：request_location 命令下发给设备', async (t) => {
  const env = await startTestHub(t);
  const device = await makeReporter(env);

  // 设备先保持在线（心跳一次）
  await request(
    env.base,
    'POST',
    `/api/devices/${device.deviceId}/heartbeat`,
    { headers: deviceHeaders(device), body: {} },
  );

  const ping = await request(
    env.base,
    'POST',
    `/api/devices/${device.deviceId}/location/ping`,
    { headers: adminHeaders(env), body: {} },
  );
  assert.equal(ping.status, 200);
  assert.ok(ping.json.commandId);

  // 设备长轮询应取到该命令
  const cmds = await request(
    env.base,
    'GET',
    `/api/devices/${device.deviceId}/commands?waitMs=500&limit=5`,
    { headers: deviceHeaders(device) },
  );
  assert.equal(cmds.status, 200);
  const hit = (cmds.json.commands || []).find((c) => c.type === 'request_location');
  assert.ok(hit, '应取到 request_location 命令');

  // ping 非管理员 → 拒绝
  const noAuth = await request(
    env.base,
    'POST',
    `/api/devices/${device.deviceId}/location/ping`,
    { headers: {}, body: {} },
  );
  assert.ok([401, 403].includes(noAuth.status), `非管理员不应能 ping，实际 ${noAuth.status}`);
});

test('位置上报：SSE 广播 location 事件', async (t) => {
  const env = await startTestHub(t);
  const device = await makeReporter(env);

  const sse = openSse(env);
  await sse.ready;
  await sse.waitForEvent('snapshot');

  const posted = await request(
    env.base,
    'POST',
    `/api/devices/${device.deviceId}/location`,
    { headers: deviceHeaders(device), body: SAMPLE },
  );
  assert.equal(posted.status, 200);

  const event = await sse.waitForEvent('location', {
    predicate: (data) => data && data.deviceId === device.deviceId,
  });
  assert.equal(event.data.location.lat, 3.139);
  sse.close();
});

test('位置上报：随 state.json 持久化并在重启后恢复', async (t) => {
  const dataDir = await makeTempDir('butler-hub-loc-');
  const close = () => {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* 忽略 */
    }
  };
  t.after(close);

  const env1 = await startHubAt(dataDir, { locationHistoryCap: 50 });
  const device = await makeReporter(env1);
  const posted = await request(
    env1.base,
    'POST',
    `/api/devices/${device.deviceId}/location`,
    { headers: deviceHeaders(device), body: SAMPLE },
  );
  assert.equal(posted.status, 200);
  await env1.close();

  const state = await readStateFile(dataDir);
  assert.ok(Array.isArray(state.locations), 'state.json 应包含 locations');
  assert.equal(state.locations.length, 1);
  assert.equal(state.locations[0].deviceId, device.deviceId);

  // 重启后恢复（同一 dataDir，设备 token 也随 state 恢复）
  const env2 = await startHubAt(dataDir, { locationHistoryCap: 50 });
  try {
    const read = await request(
      env2.base,
      'GET',
      `/api/devices/${device.deviceId}/location`,
      { headers: adminHeaders(env2) },
    );
    assert.equal(read.status, 200);
    assert.equal(read.json.latest.lat, 3.139);
    assert.equal(read.json.latest.wifi[0].ssid, 'HOME-5G');
    assert.equal(read.json.history.length, 1);
  } finally {
    await env2.close();
  }
});
