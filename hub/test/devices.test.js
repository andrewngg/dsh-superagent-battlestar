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
  deviceHeaders,
  createTask,
  snapshot,
  waitFor,
} = require('./_helpers.js');

test('注册后设备出现在快照中，能力与运行字段按协议规范化', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(
    env,
    makeManifest({
      name: '书房工作站',
      platform: 'windows',
      kind: 'dsh',
      tags: ['书房', '夜间可跑'],
      models: [{ id: 'deepseek-chat', provider: 'deepseek', strengths: ['code'] }],
      skills: [{ id: 'office-docx' }],
      limits: { maxConcurrentTasks: 2 },
    }),
  );

  const snap = await snapshot(env);
  assert.equal(snap.devices.length, 1);
  const dev = snap.devices[0];
  assert.equal(dev.id, device.deviceId);
  assert.equal(dev.name, '书房工作站');
  assert.equal(dev.platform, 'windows');
  assert.equal(dev.kind, 'dsh');
  assert.equal(dev.online, true);
  assert.equal(dev.status, 'idle');
  assert.equal(dev.disabled, false);
  assert.deepEqual(dev.tags, ['书房', '夜间可跑']);
  assert.deepEqual(dev.load, { running: 0, max: 2 });
  assert.ok(Date.parse(dev.registeredAt) > 0);
  assert.ok(Date.parse(dev.lastSeenAt) > 0);
  // 能力规范化：available 缺省 true，limits 保留
  assert.equal(dev.capabilities.models[0].id, 'deepseek-chat');
  assert.equal(dev.capabilities.models[0].available, true);
  assert.deepEqual(dev.capabilities.skills.map((s) => s.id), ['office-docx']);
  assert.equal(dev.capabilities.limits.maxConcurrentTasks, 2);
  // 设备令牌不可泄漏
  assert.equal(dev.deviceToken, undefined);
  assert.equal(dev.token, undefined);
  // 统计
  assert.deepEqual(snap.stats, {
    devicesTotal: 1,
    devicesOnline: 1,
    devicesEncoding: 0,
    devicesAttention: 0,
    tasksQueued: 0,
    tasksAssigned: 0,
    tasksRunning: 0,
    tasksWaiting: 0,
    tasksCompleted: 0,
    tasksFailed: 0,
  });
});

test('心跳刷新 lastSeenAt/metrics/status，命令随心跳下发；上报 load 不覆盖任务负载', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest());

  const before = await request(env.base, 'GET', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
  });
  const firstSeen = before.json.device.lastSeenAt;

  const beat = await heartbeat(env, device, {
    status: 'busy',
    load: { running: 99, max: 8 },
    metrics: { cpuPct: 12, memPct: 48, uptimeSec: 3600 },
  });
  assert.equal(beat.status, 200);
  assert.equal(beat.json.ok, true);
  assert.equal(beat.json.heartbeatIntervalMs, 30000);
  assert.equal(beat.json.ttlSec, 90);
  assert.deepEqual(beat.json.commands, []);

  const after = await request(env.base, 'GET', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
  });
  const dev = after.json.device;
  assert.equal(dev.status, 'busy');
  assert.ok(Date.parse(dev.lastSeenAt) >= Date.parse(firstSeen));
  assert.equal(dev.metrics.cpuPct, 12);
  assert.equal(dev.metrics.memPct, 48);
  assert.equal(dev.metrics.uptimeSec, 3600);
  // load.running 由 Hub 任务生命周期维护，心跳上报只作参考（且被 clamp 到上限）
  assert.equal(dev.load.running, 0);
  assert.equal(dev.load.max, 1);

  // 任务创建后，命令可通过心跳响应直接领取
  const task = await createTask(env, { instruction: '整理文档', requirements: { skills: ['office-docx'] } });
  assert.equal(task.status, 'assigned');
  const beat2 = await heartbeat(env, device, { status: 'idle' });
  assert.equal(beat2.json.commands.length, 1);
  const command = beat2.json.commands[0];
  assert.match(command.id, /^cmd_/);
  assert.equal(command.type, 'run_task');
  assert.equal(command.taskId, task.id);
  assert.equal(command.payload.instruction, '整理文档');
  assert.equal(command.payload.timeoutSec, task.timeoutSec);
  assert.equal(command.payload.context.deviceName, '测试设备');
});

test('超过 TTL 未心跳 → 离线并广播 device.offline；心跳恢复 → device.online', async (t) => {
  const env = await startTestHub(t, { ttlMs: 300 });
  const device = await registerDevice(env, makeManifest());

  const offline = await waitFor(
    async () => {
      const snap = await snapshot(env);
      return snap.devices[0] && snap.devices[0].online === false ? snap : null;
    },
    { label: '设备因心跳超时离线', timeout: 5000 },
  );
  assert.equal(offline.devices[0].status, 'offline');
  assert.ok(
    offline.events.some((event) => event.type === 'device.offline' && event.deviceId === device.deviceId),
    '快照事件中应包含 device.offline',
  );

  const beat = await heartbeat(env, device, { status: 'idle' });
  assert.equal(beat.status, 200);

  const online = await waitFor(
    async () => {
      const snap = await snapshot(env);
      return snap.devices[0] && snap.devices[0].online === true ? snap : null;
    },
    { label: '设备心跳恢复上线', timeout: 3000 },
  );
  assert.equal(online.devices[0].status, 'idle');
  assert.ok(
    online.events.some((event) => event.type === 'device.online' && event.deviceId === device.deviceId),
    '快照事件中应包含 device.online',
  );
});

test('POST /api/devices/:id/manifest 需要设备令牌，能力变化自动重试排队任务', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ skills: [{ id: 'office-xlsx' }] }));

  const task = await createTask(env, {
    instruction: '生成 PDF',
    requirements: { skills: ['office-pdf'] },
  });
  assert.equal(task.status, 'queued');
  assert.match(task.route.reason, /no matching device/);
  assert.match(task.route.excluded[0].reason, /missing skill:office-pdf/);

  const denied = await request(env.base, 'POST', `/api/devices/${device.deviceId}/manifest`, {
    body: makeManifest(),
  });
  assert.equal(denied.status, 401);

  const updated = await request(env.base, 'POST', `/api/devices/${device.deviceId}/manifest`, {
    headers: deviceHeaders(device),
    body: makeManifest({ skills: [{ id: 'office-pdf', name: 'PDF' }] }),
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.ok, true);
  assert.deepEqual(updated.json.device.capabilities.skills.map((s) => s.id), ['office-pdf']);

  const routed = await waitFor(
    async () => {
      const snap = await snapshot(env);
      const found = snap.tasks.find((item) => item.id === task.id);
      return found && found.status === 'assigned' ? found : null;
    },
    { label: 'manifest 更新后任务自动路由', timeout: 3000 },
  );
  assert.equal(routed.assignedDeviceId, device.deviceId);
  assert.equal(routed.attempts, 1);
});

test('命令长轮询：已有命令立即返回，空队列等待后返回空数组，挂起时可被新命令唤醒', async (t) => {
  const env = await startTestHub(t);
  // 两个任务会同时派发（长轮询测试不讨论并发排队），给 2 个槽位。
  const device = await registerDevice(env, makeManifest({ limits: { maxConcurrentTasks: 2 } }));

  const task1 = await createTask(env, {
    instruction: '任务一',
    requirements: { deviceId: device.deviceId },
  });
  assert.equal(task1.status, 'assigned');

  const poll1 = await request(
    env.base,
    'GET',
    `/api/devices/${device.deviceId}/commands?waitMs=2000&limit=5`,
    { headers: deviceHeaders(device) },
  );
  assert.equal(poll1.status, 200);
  assert.equal(poll1.json.commands.length, 1);
  assert.equal(poll1.json.commands[0].taskId, task1.id);

  const emptyStart = Date.now();
  const poll2 = await request(
    env.base,
    'GET',
    `/api/devices/${device.deviceId}/commands?waitMs=150&limit=5`,
    { headers: deviceHeaders(device) },
  );
  const elapsed = Date.now() - emptyStart;
  assert.equal(poll2.status, 200);
  assert.deepEqual(poll2.json.commands, []);
  assert.ok(elapsed >= 100, `长轮询应至少等待约 150ms，实际 ${elapsed}ms`);

  // 挂起中的长轮询应被新命令唤醒
  const pending = request(
    env.base,
    'GET',
    `/api/devices/${device.deviceId}/commands?waitMs=5000&limit=5`,
    { headers: deviceHeaders(device) },
  );
  await new Promise((resolve) => setTimeout(resolve, 80));
  const task2 = await createTask(env, {
    instruction: '任务二',
    requirements: { deviceId: device.deviceId },
  });
  const woke = await pending;
  assert.equal(woke.status, 200);
  assert.equal(woke.json.commands.length, 1);
  assert.equal(woke.json.commands[0].taskId, task2.id);
});

test('PATCH / DELETE / unregister 设备', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '旧名', tags: ['旧标签'] }));

  const patched = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
    body: { name: '新名', tags: ['书房', '书房', '夜间'], disabled: false },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.device.name, '新名');
  assert.deepEqual(patched.json.device.tags, ['书房', '夜间']);

  const badPatch = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
    body: { name: '   ' },
  });
  assert.equal(badPatch.status, 400);

  const disabled = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
    body: { disabled: true },
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.device.disabled, true);

  const deleted = await request(env.base, 'DELETE', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.ok, true);

  const gone = await request(env.base, 'GET', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
  });
  assert.equal(gone.status, 404);

  const second = await registerDevice(env, makeManifest({ name: '待注销' }));
  const unregister = await request(env.base, 'POST', `/api/devices/${second.deviceId}/unregister`, {
    headers: deviceHeaders(second),
    body: {},
  });
  assert.equal(unregister.status, 200);
  assert.equal(unregister.json.ok, true);
  const list = await request(env.base, 'GET', '/api/devices', { headers: adminHeaders(env) });
  assert.deepEqual(list.json.devices, []);

  const unknown = await request(env.base, 'POST', '/api/devices/dev_missing/heartbeat', {
    headers: adminHeaders(env),
    body: {},
  });
  assert.equal(unknown.status, 404);
});

test('设备昵称：可设置/清除、超长拒绝、设备重报 manifest 不覆盖、任务展示名用昵称', async (t) => {
  const env = await startTestHub(t);
  // 前后两个任务都要同时派发以检查展示名，给 2 个槽位。
  const device = await registerDevice(env, makeManifest({ name: '自报机器名', limits: { maxConcurrentTasks: 2 } }));

  const named = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
    body: { nickname: '  书房的主力机  ' },
  });
  assert.equal(named.status, 200);
  assert.equal(named.json.device.nickname, '书房的主力机');
  // 昵称与设备自报名称互不影响
  assert.equal(named.json.device.name, '自报机器名');

  const tooLong = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
    body: { nickname: 'x'.repeat(41) },
  });
  assert.equal(tooLong.status, 400);

  // 设备重新上报 manifest（带新 name）不应覆盖用户设置的昵称
  // 注意：manifest 全量重报会把 limits 一并覆盖，这里保持 2 个槽位供后续两个任务同时派发。
  const updated = await request(env.base, 'POST', `/api/devices/${device.deviceId}/manifest`, {
    headers: deviceHeaders(device),
    body: makeManifest({ name: '改名后的自报机器名', limits: { maxConcurrentTasks: 2 } }),
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.device.name, '改名后的自报机器名');
  assert.equal(updated.json.device.nickname, '书房的主力机');

  // 任务记录里的设备展示名用昵称
  const task = await createTask(env, {
    instruction: '按昵称派发',
    requirements: { deviceId: device.deviceId },
  });
  assert.equal(task.assignedDeviceName, '书房的主力机');

  // 传空字符串清除昵称，展示名回退到设备自报名称
  const cleared = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, {
    headers: adminHeaders(env),
    body: { nickname: '' },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.device.nickname, '');

  const fallback = await createTask(env, {
    instruction: '清除昵称后派发',
    requirements: { deviceId: device.deviceId },
  });
  assert.equal(fallback.assignedDeviceName, '改名后的自报机器名');
});

test('设备来源 IP 与网页服务：注册记录 IP，PATCH 保存服务并持久化，非法服务 400', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest());
  const admin = adminHeaders(env);

  const got = await request(env.base, 'GET', `/api/devices/${device.deviceId}`, { headers: admin });
  assert.equal(got.status, 200);
  // 本机注册：::1/::ffff:127.0.0.1 都归一化成 127.0.0.1
  assert.equal(got.json.device.remoteAddress, '127.0.0.1');
  assert.deepEqual(got.json.device.services, []);

  const saved = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, {
    headers: admin,
    body: {
      services: [
        { name: 'DSH Web', port: 53032 },
        { name: 'ComfyUI', port: 8188, path: 'ui' },
      ],
    },
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.device.services, [
    { name: 'DSH Web', port: 53032, scheme: 'http', path: '', source: 'manual' },
    { name: 'ComfyUI', port: 8188, scheme: 'http', path: '/ui', source: 'manual' },
  ]);

  const snap = await snapshot(env);
  assert.equal(snap.devices[0].remoteAddress, '127.0.0.1');
  assert.deepEqual(snap.devices[0].services.map((service) => service.name), ['DSH Web', 'ComfyUI']);

  // 序列化（写盘）与恢复（重启）都保留两个字段
  const persisted = env.hub.serializeState();
  assert.equal(persisted.devices[0].remoteAddress, '127.0.0.1');
  assert.deepEqual(persisted.devices[0].services.map((service) => service.name), ['DSH Web', 'ComfyUI']);
  const restored = env.hub._restoreDevice(persisted.devices[0]);
  assert.equal(restored.remoteAddress, '127.0.0.1');
  assert.deepEqual(restored.services, [
    { name: 'DSH Web', port: 53032, scheme: 'http', path: '' },
    { name: 'ComfyUI', port: 8188, scheme: 'http', path: '/ui' },
  ]);

  const invalid = [
    { services: 'nope' },
    { services: [{ name: '', port: 80 }] },
    { services: [{ name: 'x', port: 0 }] },
    { services: [{ name: 'x', port: 65536 }] },
    { services: [{ name: 'x', port: 80, scheme: 'ftp' }] },
    { services: Array.from({ length: 13 }, (_, index) => ({ name: `s${index}`, port: 8000 + index })) },
  ];
  for (const body of invalid) {
    const res = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, { headers: admin, body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }

  // 非法请求不能破坏已保存的服务
  const after = await request(env.base, 'GET', `/api/devices/${device.deviceId}`, { headers: admin });
  assert.deepEqual(after.json.device.services.map((service) => service.name), ['DSH Web', 'ComfyUI']);
});

test('设备自动申报网页服务：心跳 webServices 与手动清单合并，自动项只读、重启保留', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '母机' }));
  const admin = adminHeaders(env);

  const patched = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, {
    headers: admin,
    body: { services: [{ name: 'DSH Web', port: 53032 }] },
  });
  assert.equal(patched.status, 200);

  // 心跳上报自动发现结果：非法条目丢弃，与手动项按 scheme:port 去重（手动优先）
  const hb = await heartbeat(env, device, {
    status: 'idle',
    webServices: [
      { name: 'DSH Web（自动）', port: 53032 },
      { name: 'ComfyUI', port: 8188, path: 'ui' },
      { name: 'bad port', port: 70000 },
      { name: '', port: 1234 },
    ],
  });
  assert.equal(hb.status, 200);

  const got = await request(env.base, 'GET', `/api/devices/${device.deviceId}`, { headers: admin });
  assert.deepEqual(got.json.device.services, [
    { name: 'DSH Web', port: 53032, scheme: 'http', path: '', source: 'manual' },
    { name: 'ComfyUI', port: 8188, scheme: 'http', path: '/ui', source: 'auto' },
  ]);

  // 清空手动清单不能影响自动申报项
  const cleared = await request(env.base, 'PATCH', `/api/devices/${device.deviceId}`, {
    headers: admin,
    body: { services: [] },
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual(
    cleared.json.device.services.map((service) => [service.name, service.source]),
    [['DSH Web（自动）', 'auto'], ['ComfyUI', 'auto']],
  );

  // 写盘与重启恢复都保留自动清单
  const persisted = env.hub.serializeState();
  assert.deepEqual(
    persisted.devices[0].autoServices.map((service) => service.name),
    ['DSH Web（自动）', 'ComfyUI'],
  );
  const restored = env.hub._restoreDevice(persisted.devices[0]);
  assert.deepEqual(restored.autoServices.map((service) => service.name), ['DSH Web（自动）', 'ComfyUI']);

  // 老设备/未发现时心跳不带 webServices：保留已有自动项，而不是清空
  await heartbeat(env, device, { status: 'idle' });
  const after = await request(env.base, 'GET', `/api/devices/${device.deviceId}`, { headers: admin });
  assert.deepEqual(after.json.device.services.map((service) => service.source), ['auto', 'auto']);
});

test('设备自动申报网页服务：手机等非桌面设备不接受，桥接代理不会把母机服务算到手机上', async (t) => {
  const env = await startTestHub(t);
  const phone = await registerDevice(env, makeManifest({ name: 'Mika手机', platform: 'android' }));
  const admin = adminHeaders(env);

  const hb = await heartbeat(env, phone, {
    status: 'idle',
    webServices: [{ name: 'DSH Web', port: 53032 }, { name: 'ComfyUI', port: 8188, path: 'ui' }],
  });
  assert.equal(hb.status, 200);
  const got = await request(env.base, 'GET', `/api/devices/${phone.deviceId}`, { headers: admin });
  assert.deepEqual(got.json.device.services, []);

  // 旧数据里残留的自动项也要在非桌面设备心跳后清掉
  env.hub.devices.get(phone.deviceId).autoServices = [
    { name: '残留服务', port: 8080, scheme: 'http', path: '' },
  ];
  await heartbeat(env, phone, { status: 'idle' });
  const after = await request(env.base, 'GET', `/api/devices/${phone.deviceId}`, { headers: admin });
  assert.deepEqual(after.json.device.services, []);
});
