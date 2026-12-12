'use strict';

/**
 * 目标绑定 / 目标守卫 / 一致性告警（方案 1-4）的单元与集成测试。
 * - target 归一化：URL、端口、目录、验收命令、期望标记、禁碰目录
 * - 指导文本与绑定的冲突检测（端口/URL/目录/父目标）
 * - 检查任务指令注入「交付目标（硬性绑定）」「验收结果」要求
 * - Hub 侧守卫探测：可达 → PASS、不可达 → 未通过（不得换项目）
 * - 验收结论解析：PASS / FAIL
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

const { adminHeaders, request, startTestHub } = require('./_helpers.js');
const {
  normalizeGoalTarget,
  extractTargets,
  detectTargetConflicts,
  describeTargetLines,
  describeGuardLines,
  parseVerificationVerdict,
  pathWithin,
} = require('../lib/goal-target.js');
const {
  buildGoalCheckInstruction,
} = require('../lib/goals.js');
const systemMap = require('../lib/system-map.js');

test('target 归一化：URL/端口/目录/验收命令/禁碰目录', () => {
  const ok = normalizeGoalTarget({
    url: 'http://127.0.0.1:8090/',
    app: '反腐采购风险看板',
    workspace: 'C:\\Users\\me\\Documents\\super ai\\super-butler\\worker-workspace\\mys\\',
    verifyCmd: 'curl -sS http://127.0.0.1:8090/ | Select-String -Pattern opening',
    marker: '/static/opening/app.js',
    forbidden: ['C:\\Users\\me\\Documents\\ai-corruption', '端口 8000'],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.port, 8090);
  assert.equal(ok.value.workspace.endsWith('\\mys'), true);
  assert.deepEqual(ok.value.forbidden.length, 2);

  // 未写端口时按 URL 推导
  assert.equal(normalizeGoalTarget({ url: 'http://127.0.0.1:7317/' }).value.port, 7317);

  // 非法输入
  assert.equal(normalizeGoalTarget({ url: 'ftp://127.0.0.1/' }).ok, false);
  assert.equal(normalizeGoalTarget({ url: 'not-a-url' }).ok, false);
  assert.equal(normalizeGoalTarget({ port: 70000 }).ok, false);
  assert.equal(normalizeGoalTarget({ workspace: 'relative\\dir' }).ok, false);
  assert.equal(normalizeGoalTarget({ verifyCmd: 'a\nb' }).ok, false);

  // 清除绑定
  assert.equal(normalizeGoalTarget(null).value, null);
  assert.equal(normalizeGoalTarget('').value, null);
});

test('从自由文本提取 URL / 端口 / 目录', () => {
  const found = extractTargets(
    '把 http://127.0.0.1:8000/opening/ 的动画整合到 http://127.0.0.1:8090/，'
    + '目录 C:\\Users\\me\\Documents\\ai-corruption，端口：7317',
  );
  assert.deepEqual(found.ports.sort((a, b) => a - b), [7317, 8000, 8090]);
  assert.equal(found.urls.length, 2);
  assert.equal(found.paths.length, 1);
  assert.equal(pathWithin('C:\\Users\\a\\b', 'C:\\Users\\a'), true);
});

test('一致性告警：绑定 8090 后指导提到 8000 → conflict', () => {
  const goal = {
    target: { url: 'http://127.0.0.1:8090/', port: 8090, workspace: 'C:\\Users\\me\\Documents\\super ai\\super-butler\\worker-workspace\\mys' },
    description: '',
    guidance: [],
  };
  // 明确的漂移指令：直接要求检查别的端口 → conflict
  const drift = detectTargetConflicts({
    goal,
    text: '顺便也检查一下 http://127.0.0.1:8000/ 那个应用。',
  });
  assert.ok(drift.some((item) => item.code === 'port-mismatch' && item.level === 'conflict'));

  // 迁移描述 / 下禁令：只是背景，不算目标漂移
  const migration = detectTargetConflicts({
    goal,
    text: '把 http://127.0.0.1:8000/opening/ 的动画整合到 8090，不要动 8000。',
  });
  assert.equal(migration.some((item) => item.code === 'port-mismatch'), false);
  assert.equal(migration.some((item) => item.code === 'url-mismatch'), false);

  // 提到绑定端口本身不告警
  const aligned = detectTargetConflicts({ goal, text: '只检查 http://127.0.0.1:8090/ 的 opening。' });
  assert.equal(aligned.some((item) => item.code === 'port-mismatch'), false);

  // 未绑定却出现具体目标 → 建议拆目标/补 target
  const unbound = detectTargetConflicts({ goal: { description: '', guidance: [] }, text: '整合到 http://127.0.0.1:8090/' });
  assert.ok(unbound.some((item) => item.code === 'suggest-target-binding'));
});

test('指令注入：交付目标块、验收命令、守卫结果与验收结论要求', () => {
  const goal = {
    title: 'opening 集成',
    schedule: { type: 'daily', time: '09:00' },
    checks: [],
    target: {
      url: 'http://127.0.0.1:8090/',
      port: 8090,
      app: '看板',
      workspace: 'C:\\Users\\x\\mys',
      verifyCmd: 'curl -sS http://127.0.0.1:8090/ | Select-String opening',
      marker: '/static/opening/app.js',
      forbidden: ['C:\\Users\\me\\Documents\\ai-corruption'],
    },
    targetHealth: {
      checked: true,
      at: '2026-12-06T00:00:00.000Z',
      ok: false,
      markerChecked: true,
      probe: { ok: false, httpStatus: null, markerOk: false, elapsedMs: 12, error: 'Connection refused' },
      mapping: { port: 8090, app: '看板' },
      mappingOk: true,
      drift: [],
    },
  };
  const instruction = buildGoalCheckInstruction(goal);
  assert.match(instruction, /交付目标（硬性绑定/);
  assert.match(instruction, /验收命令/);
  assert.match(instruction, /目标守卫：未通过/);
  assert.match(instruction, /验收结论/);
  assert.match(instruction, /不得擅自改去其它端口或目录/);

  // 无绑定目标的旧指令保持精简
  const plain = buildGoalCheckInstruction({ title: '普通目标', schedule: { type: 'daily', time: '09:00' }, checks: [] });
  assert.doesNotMatch(plain, /交付目标（硬性绑定/);

  const lines = describeTargetLines(goal.target);
  assert.ok(lines.join('\n').includes('禁止触碰'));
  assert.ok(describeGuardLines(goal.targetHealth, goal.target).join('\n').includes('未通过'));
});

test('验收结论解析：PASS / FAIL', () => {
  assert.equal(parseVerificationVerdict('验收结论：PASS'), 'pass');
  assert.equal(parseVerificationVerdict('验收结论: 未通过'), 'fail');
  assert.equal(parseVerificationVerdict('验收命令执行后输出 ... verdict FAIL'), 'fail');
  assert.equal(parseVerificationVerdict('一切正常，没有验收结论'), null);
});

test('登记表包含 8090 → mys 应用及 8000 素材源', () => {
  const entries = systemMap.list();
  const mys = entries.find((entry) => entry.port === 8090);
  assert.ok(mys);
  assert.match(mys.app, /mys/);
  assert.equal(mys.marker, '/static/opening/app.js');
  assert.ok(systemMap.lookup({ url: 'http://127.0.0.1:8000/' }));
});

/** 在独立进程里起一个返回 marker 的 HTTP 服务（同步 curl 探测会阻塞本进程事件循环）。 */
async function startMarkerServer(t, marker) {
  const script = `
    const http = require('node:http');
    const marker = process.env.MARKER || '';
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>' + marker + '</body></html>');
    });
    server.listen(0, '127.0.0.1', () => console.log('PORT=' + server.address().port));
  `;
  const child = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, MARKER: marker },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => {
    try { child.kill(); } catch { /* ignore */ }
  });
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('marker server 启动超时')), 10000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const match = buffer.match(/PORT=(\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve(Number(match[1]));
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

test('集成：带 target 的目标跟进会探测目标并注入验收要求', async (t) => {
  const port = await startMarkerServer(t, 'OPENING_MARKER');
  const env = await startTestHub(t);
  try {
    const createRes = await request(env.base, 'POST', '/api/goals', {
      headers: adminHeaders(env),
      body: {
        title: '目标绑定集成测试',
        description: '把 opening 集成到目标端口',
        target: {
          url: `http://127.0.0.1:${port}/`,
          app: '测试应用',
          marker: 'OPENING_MARKER',
          verifyCmd: `curl -sS http://127.0.0.1:${port}/`,
        },
      },
    });
    assert.equal(createRes.status, 200, createRes.text);
    const goal = createRes.json.goal;
    assert.equal(goal.target.port, port);
    assert.equal(goal.target.marker, 'OPENING_MARKER');

    // 指导与绑定端口不一致 → 告警但不阻止写入
    const guidanceRes = await request(env.base, 'POST', `/api/goals/${goal.id}/guidance`, {
      headers: adminHeaders(env),
      body: { text: '顺便也检查一下 http://127.0.0.1:65530/ 的那个应用' },
    });
    assert.equal(guidanceRes.status, 200, guidanceRes.text);
    assert.ok(guidanceRes.json.warnings.some((item) => item.code === 'port-mismatch'));

    // 手动跟进：Hub 先探测目标，可达且标记命中 → targetHealth.ok
    const checkRes = await request(env.base, 'POST', `/api/goals/${goal.id}/check`, {
      headers: adminHeaders(env),
      body: {},
    });
    assert.equal(checkRes.status, 200, checkRes.text);
    const checked = await request(env.base, 'GET', `/api/goals/${goal.id}`, { headers: adminHeaders(env) });
    assert.equal(checked.status, 200, checked.text);
    assert.equal(checked.json.goal.targetHealth.ok, true);
    assert.equal(checked.json.goal.targetHealth.probe.markerOk, true);
    assert.ok(checked.json.goal.targetWarnings.length >= 1);

    const task = env.hub.tasks.get(checkRes.json.task.id);
    assert.match(task.instruction, /交付目标（硬性绑定/);
    assert.match(task.instruction, /目标守卫：通过/);
    assert.match(task.instruction, /验收结论/);

    // 目标改到一个不可达端口 → 守卫未通过，指令要求报告漂移而不是换项目
    const patched = await request(env.base, 'PATCH', `/api/goals/${goal.id}`, {
      headers: adminHeaders(env),
      body: { target: { url: 'http://127.0.0.1:1/', marker: 'nope' } },
    });
    assert.equal(patched.status, 200, patched.text);
    // 先结束上一次跟进任务，避免并发冲突
    const firstTask = env.hub.tasks.get(checkRes.json.task.id);
    env.hub._finishTask(firstTask, 'failed', { error: 'test cleanup' });
    const second = await request(env.base, 'POST', `/api/goals/${goal.id}/check`, {
      headers: adminHeaders(env),
      body: {},
    });
    assert.equal(second.status, 200, second.text);
    const secondTask = env.hub.tasks.get(second.json.task.id);
    assert.match(secondTask.instruction, /目标守卫：未通过/);
    const after = await request(env.base, 'GET', `/api/goals/${goal.id}`, { headers: adminHeaders(env) });
    assert.equal(after.json.goal.targetHealth.ok, false);
  } finally {
    await env.close();
  }
});
