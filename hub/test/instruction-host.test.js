'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  looksLikePcOnlyInstruction,
  pcOnlyReason,
  pcOnlyCommandReason,
  hasInstructionFileReference,
} = require('../lib/instruction-host.js');
const {
  startTestHub,
  makeManifest,
  registerDevice,
  heartbeat,
  createTask,
  request,
  adminHeaders,
} = require('./_helpers.js');

test('指令主机识别：电脑侧操作判定', () => {
  const pcSamples = [
    '在 C:\\Users\\me\\job_seeker 执行 python applier.py --help',
    'python --version',
    'python applier.py --auto-submit --jobs-count 3',
    '运行 adb devices，确认手机是否在线',
    '执行 adb shell getprop | findstr mika',
    'powershell -File scripts\\recover.ps1',
    '打开 cmd /c dir 看下',
    'node scripts/mika-phone-recovery.js --check',
    '在母机上执行一次修复',
    '能否执行只读Python命令？',
    '通过ADB测试连接',
  ];
  for (const instruction of pcSamples) {
    assert.equal(looksLikePcOnlyInstruction(instruction), true, `应识别为电脑侧：${instruction}`);
  }

  const phoneSamples = [
    '打开求职 App 投递简历',
    '帮我把手机通知清一下',
    '在 Mika 手机上确认 resume.pdf 在不在 Download 文件夹',
    '用mika工作机把 tracking 层的都处理掉',
    '继续上一轮任务',
    '',
  ];
  for (const instruction of phoneSamples) {
    assert.equal(looksLikePcOnlyInstruction(instruction), false, `应识别为手机侧：${instruction}`);
  }

  assert.equal(pcOnlyReason('python --version'), 'python 命令');
  assert.equal(pcOnlyReason(''), null);

  // 「手机任务只带一个本地文件路径」不应被当成电脑命令。
  assert.equal(pcOnlyCommandReason('resume.pdf 路径 C:\\Users\\me\\Downloads\\resume.pdf'), null);
  assert.equal(pcOnlyCommandReason('在 C:\\Users\\me 执行 python applier.py'), 'python 命令');
  // 「Python」也可能只是招聘岗位关键词，不能仅凭这个词判定为电脑命令。
  assert.equal(pcOnlyCommandReason('搜索"Python"或最近匹配的职位，投递 Jobstreet'), null);
  assert.equal(pcOnlyCommandReason('帮我在手机上搜索 Python 岗位并投递'), null);
  assert.equal(looksLikePcOnlyInstruction('能否执行只读Python命令？'), true);
  assert.equal(hasInstructionFileReference('resume.pdf 路径 C:\\Users\\me\\Downloads\\resume.pdf'), true);
  assert.equal(hasInstructionFileReference('打开 C:\\Users\\me\\folder 看看'), false);
  assert.equal(hasInstructionFileReference('继续上一轮任务'), false);
});

async function setupEnv(t) {
  const env = await startTestHub(t);
  const main = await registerDevice(
    env,
    makeManifest({ name: '主工作机 · DESKTOP-DEMO', platform: 'windows', tags: ['本机', '母机'] }),
  );
  const mika = await registerDevice(
    env,
    makeManifest({
      name: 'Mika手机',
      platform: 'android',
      kind: 'mika',
      tags: ['手机', 'Mika'],
      limits: { maxConcurrentTasks: 2 },
    }),
  );
  await heartbeat(env, main, {});
  await heartbeat(env, mika, {});
  return { env, main, mika };
}

test('主机守卫：电脑侧指令即使指定 Mika 也改派母机', async (t) => {
  const { env, main, mika } = await setupEnv(t);
  const task = await createTask(env, {
    instruction: '在 C:\\Users\\me\\job_seeker 执行 python applier.py --help',
    requirements: { deviceId: mika.deviceId },
  });
  assert.equal(task.requirements.deviceId, main.deviceId);
  assert.equal(task.assignedDeviceId, main.deviceId);
  const guard = task.events.find((event) => event.type === 'host-guard');
  assert.ok(guard, `应有 host-guard 事件：${JSON.stringify(task.events)}`);
  assert.match(guard.message, /电脑侧操作/);
  assert.match(guard.message, /改派母机/);
});

test('主机守卫：手机侧指令仍派给 Mika', async (t) => {
  const { env, mika } = await setupEnv(t);
  const task = await createTask(env, {
    instruction: '打开求职 App，把今天的推荐岗位投递一下',
    requirements: { deviceId: mika.deviceId },
  });
  assert.equal(task.requirements.deviceId, mika.deviceId);
  assert.equal(task.assignedDeviceId, mika.deviceId);
  assert.ok(!task.events.some((event) => event.type === 'host-guard'));
});

test('主机守卫：长期目标固定 Mika 时电脑侧指令不锁手机', async (t) => {
  const { env, main, mika } = await setupEnv(t);
  const goalRes = await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: { title: '求职', deviceId: mika.deviceId },
  });
  assert.equal(goalRes.status, 200, JSON.stringify(goalRes.json));
  const goal = goalRes.json.goal;
  assert.equal(goal.deviceId, mika.deviceId);

  const task = await createTask(env, {
    instruction: '运行 adb devices 检查 Mika 手机连接是否正常',
    goalId: goal.id,
    requirements: { deviceId: mika.deviceId },
  });
  assert.equal(task.requirements.deviceId, main.deviceId);
  assert.equal(task.assignedDeviceId, main.deviceId);
  const guard = task.events.find((event) => event.type === 'host-guard');
  assert.ok(guard, `应有 host-guard 事件：${JSON.stringify(task.events)}`);
  assert.match(guard.message, /不适用于电脑侧步骤/);
});

test('主机守卫：手机任务只引用本机文件（resume.pdf 路径）时保留 Mika', async (t) => {
  const { env, mika } = await setupEnv(t);
  const task = await createTask(env, {
    instruction: '用 Mika 手机投递 Jobstreet，resume.pdf 路径：C:\\Users\\me\\Downloads\\resume.pdf',
    requirements: { deviceId: mika.deviceId },
  });
  assert.equal(task.requirements.deviceId, mika.deviceId, '不应因文件路径改派母机');
  assert.equal(task.assignedDeviceId, mika.deviceId);
  const guard = task.events.find((event) => event.type === 'host-guard');
  assert.ok(guard, `应记录 host-guard 说明：${JSON.stringify(task.events)}`);
  assert.match(guard.message, /保留手机执行/);
  assert.match(guard.message, /推到手机 Download/);
});

test('主机守卫：手机任务引用文件且提到「Python」岗位关键词时保留 Mika', async (t) => {
  const { env, mika } = await setupEnv(t);
  const task = await createTask(env, {
    instruction:
      '【Mika手机投递Jobstreet】步骤：搜索"Python"或最近匹配的职位→Apply→'
      + 'web_upload → C:\\Users\\me\\Downloads\\resume.pdf→提交',
    requirements: { deviceId: mika.deviceId },
  });
  assert.equal(task.requirements.deviceId, mika.deviceId, '「Python」只是岗位关键词，不应改派母机');
  assert.equal(task.assignedDeviceId, mika.deviceId);
  const guard = task.events.find((event) => event.type === 'host-guard');
  assert.ok(guard, `应记录 host-guard 说明：${JSON.stringify(task.events)}`);
  assert.match(guard.message, /保留手机执行/);
});

test('主机守卫：手机任务既引用文件又含 python 命令时仍改派母机', async (t) => {
  const { env, main, mika } = await setupEnv(t);
  const task = await createTask(env, {
    instruction: '用 Mika 手机投递，然后执行 python C:\\Users\\me\\applier.py --help',
    requirements: { deviceId: mika.deviceId },
  });
  assert.equal(task.requirements.deviceId, main.deviceId);
  assert.equal(task.assignedDeviceId, main.deviceId);
  const guard = task.events.find((event) => event.type === 'host-guard');
  assert.ok(guard, `应有 host-guard 事件：${JSON.stringify(task.events)}`);
  assert.match(guard.message, /改派母机/);
});

test('开发任务路由：手机端/电脑端是开发术语不算点名 Mika，按技能派给开发机', async (t) => {
  const env = await startTestHub(t);
  const main = await registerDevice(
    env,
    makeManifest({ name: '主工作机 · DESKTOP-DEMO', platform: 'windows', tags: ['本机', '第一工作机'] }),
  );
  const mika = await registerDevice(
    env,
    makeManifest({
      name: '手机工作机 · Phone X',
      platform: 'android',
      kind: 'mika',
      tags: ['手机', 'Mika'],
    }),
  );
  const coder = await registerDevice(
    env,
    makeManifest({
      name: '编码机 · PC-DEV',
      platform: 'windows',
      tags: ['程序员'],
      skills: [{ id: 'programmer' }, { id: 'uiux-design' }, { id: 'coding-standards' }],
    }),
  );
  await heartbeat(env, main, {});
  await heartbeat(env, mika, {});
  await heartbeat(env, coder, {});

  const task = await createTask(env, {
    instruction: [
      '开发 meeting-ai-android 和 meeting-ai-desktop 两个项目。',
      '## 手机端 meeting-ai-android',
      '实现手机端设置页 UI。',
      '## 电脑端 meeting-ai-desktop',
      '仓库在：C:\\Users\\me\\meeting-ai-desktop\\ 和 C:\\Users\\me\\meeting-ai-android\\',
    ].join('\n'),
  });
  assert.ok(
    !task.events.some((event) => event.type === 'routing' && /手机/.test(event.message)),
    `不应点名 Mika：${JSON.stringify(task.events)}`,
  );
  assert.equal(task.requirements.deviceId, coder.deviceId, JSON.stringify(task.route));
  assert.equal(task.assignedDeviceId, coder.deviceId);
  const guard = task.events.find((event) => event.type === 'host-guard');
  assert.ok(guard, `应有 host-guard 事件：${JSON.stringify(task.events)}`);
  assert.match(guard.message, /改派母机「编码机/);
});

test('开发任务路由：已钉在缺技能设备上的开发任务改派到能承载技能的电脑', async (t) => {
  const env = await startTestHub(t);
  const main = await registerDevice(
    env,
    makeManifest({ name: '主工作机 · DESKTOP-DEMO', platform: 'windows', tags: ['本机', '第一工作机'] }),
  );
  const coder = await registerDevice(
    env,
    makeManifest({
      name: '编码机 · PC-DEV',
      platform: 'windows',
      tags: ['程序员'],
      skills: [{ id: 'programmer' }, { id: 'uiux-design' }, { id: 'coding-standards' }],
    }),
  );
  await heartbeat(env, main, {});
  await heartbeat(env, coder, {});

  const task = await createTask(env, {
    instruction: '修复设置页 UI 的布局问题，改完贴一下结果',
    requirements: { deviceId: main.deviceId },
  });
  assert.equal(task.requirements.deviceId, coder.deviceId, JSON.stringify(task.route));
  assert.equal(task.assignedDeviceId, coder.deviceId);
  const devRoute = task.events.find((event) => event.type === 'dev-route');
  assert.ok(devRoute, `应有 dev-route 事件：${JSON.stringify(task.events)}`);
  assert.match(devRoute.message, /开发任务核实/);
});

test('主机守卫：长期目标固定 Mika 且只引用本机文件时保留 Mika', async (t) => {
  const { env, mika } = await setupEnv(t);
  const goalRes = await request(env.base, 'POST', '/api/goals', {
    headers: adminHeaders(env),
    body: { title: '求职', deviceId: mika.deviceId },
  });
  assert.equal(goalRes.status, 200, JSON.stringify(goalRes.json));
  const goal = goalRes.json.goal;

  const task = await createTask(env, {
    instruction: '用 Mika 手机投递 Jobstreet，resume.pdf 路径：C:\\Users\\me\\Downloads\\resume.pdf',
    goalId: goal.id,
    requirements: { deviceId: mika.deviceId },
  });
  assert.equal(task.requirements.deviceId, mika.deviceId);
  assert.equal(task.assignedDeviceId, mika.deviceId);
  const guard = task.events.find((event) => event.type === 'host-guard');
  assert.ok(guard, `应记录 host-guard 说明：${JSON.stringify(task.events)}`);
  assert.match(guard.message, /保留手机执行/);
});
