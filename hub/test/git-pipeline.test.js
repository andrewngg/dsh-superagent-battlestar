'use strict';

/**
 * GitHub 流水线（规则 -> 自动建私有仓库 -> 编码机开发 -> 母机验收合并）：
 * 1. 规则命中且 pipeline.git.mode=auto 时，Hub 建仓库、生成部署私钥、注入仓库模板变量；
 * 2. 派发给设备的 run_task 才携带私钥；任务 JSON / pipeline 视图不带私钥与私钥路径；
 * 3. 流水线结束后撤销远程部署密钥。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gitWorkspace = require('../lib/git-workspace.js');
const routingRules = require('../lib/routing-rules.js');
const {
  startTestHub,
  makeManifest,
  registerDevice,
  createTask,
  ackTask,
  resultTask,
  getTask,
  readStateFile,
  waitFor,
} = require('./_helpers.js');

const GIT_RULE = {
  id: 'coding-pipeline',
  name: '写代码流水线',
  when: { instruction: '(写|实现).*(代码|功能|脚本)' },
  pipeline: {
    git: { mode: 'auto', visibility: 'private', branchPrefix: 'dev' },
    steps: [
      {
        name: '开发',
        instruction: '在 {{repoWebUrl}} 的 {{repoBranch}} 分支开发：{{instruction}}',
        requirements: { skills: ['programmer'] },
        timeoutSec: 300,
      },
      {
        name: '验收',
        instruction: '验收 {{repoFullName}} 的 {{repoBranch}} 分支（目录 {{repoDir}}）。',
        requirements: { model: 'deepseek-chat' },
        timeoutSec: 300,
      },
    ],
  },
};

const DEVICE_MANIFEST = makeManifest({
  skills: [{ id: 'programmer', name: '编程' }],
  models: [{ id: 'deepseek-chat', provider: 'deepseek' }],
});

const KEY_BODY = '-----BEGIN OPENSSH PRIVATE KEY-----\nfake-key-body\n-----END OPENSSH PRIVATE KEY-----\n';

function makeFakeGit() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-git-'));
  const keyPath = path.join(dir, 'deploy.ed25519');
  fs.writeFileSync(keyPath, KEY_BODY);
  const calls = { ensureRepo: [], ensureDeployKey: [], revoke: [] };
  return {
    calls,
    keyPath,
    owner: () => 'andrewngg',
    // 默认没有 token → 走部署密钥分支；token 分支在下面的单独测试里注入。
    token: () => '',
    defaultBranch: () => 'main',
    ensureRepo(input) {
      calls.ensureRepo.push(input);
      return {
        created: true,
        fullName: input.fullName,
        visibility: input.visibility,
        webUrl: `https://github.com/${input.fullName}`,
      };
    },
    ensureDeployKey(input) {
      calls.ensureDeployKey.push(input);
      return { keyPath, keyId: 987654, title: input.title, privateKey: KEY_BODY };
    },
    revokeDeployKey(input) {
      calls.revoke.push(input);
      // 真实实现会删除本地私钥，测试里同样清掉，验证「任务结束后不留私钥」。
      if (fs.existsSync(keyPath)) fs.unlinkSync(keyPath);
      return { revoked: true, removed: true };
    },
  };
}

test('git-workspace：仓库识别与 URL', () => {
  assert.equal(gitWorkspace.detectRepo('在 https://github.com/andrewngg/my-app 里改').fullName, 'andrewngg/my-app');
  assert.equal(gitWorkspace.detectRepo('仓库 andrewngg/demo-repo 加个按钮').fullName, 'andrewngg/demo-repo');
  assert.equal(gitWorkspace.detectRepo('git@github.com:andrewngg/ssh-repo.git').fullName, 'andrewngg/ssh-repo');
  assert.equal(gitWorkspace.detectRepo('写一个导出脚本'), null);
  assert.equal(gitWorkspace.repoUrl('andrewngg/my-app'), 'ssh://git@ssh.github.com:443/andrewngg/my-app.git');
  assert.match(gitWorkspace.slugify('Build a python exporter'), /python|exporter/);
  assert.match(gitWorkspace.slugify('帮我写代码实现一个导出功能'), /^battlestar-[0-9a-f]{6}$/);
});

test('流水线 git：自动建私有仓库、注入变量、私钥只随派发下发、结束后撤销', async (t) => {
  const git = makeFakeGit();
  const env = await startTestHub(t, { routingRules: [GIT_RULE], git });
  const device = await registerDevice(env, DEVICE_MANIFEST);

  const parent = await createTask(env, { instruction: '帮我写代码实现一个导出功能' });
  assert.equal(parent.isPlan, true);
  const pipelineGit = parent.pipeline && parent.pipeline.git;
  assert.ok(pipelineGit, '父任务必须带 pipeline.git');
  assert.match(pipelineGit.fullName, /^andrewngg\/battlestar-[a-z0-9]{6}$/);
  assert.equal(pipelineGit.visibility, 'private');
  assert.equal(pipelineGit.auth, 'deploy-key');
  assert.equal(pipelineGit.created, true);
  assert.match(pipelineGit.branch, /^dev\/[a-z0-9]+$/);
  assert.equal(git.calls.ensureRepo.length, 1);
  assert.equal(git.calls.ensureDeployKey.length, 1);
  assert.equal(parent.pipeline.git.keyPath, undefined, '任务 JSON 不能带私钥路径');
  assert.doesNotMatch(JSON.stringify(parent), /PRIVATE KEY/);

  // 私钥路径只落本地 state.json，用于流水线结束时撤销。
  const state = await waitFor(
    async () => {
      const saved = await readStateFile(env.dataDir);
      return saved && Array.isArray(saved.tasks) && saved.tasks.some((task) => task.id === parent.id)
        ? saved
        : null;
    },
    { label: 'state.json 落盘' },
  );
  const stored = state.tasks.find((task) => task.id === parent.id);
  assert.ok(stored.pipeline.git.keyPath);
  assert.equal(fs.existsSync(stored.pipeline.git.keyPath), true);

  const [step1Id] = parent.childTaskIds;
  const step1 = await waitFor(
    async () => {
      const task = await getTask(env, step1Id);
      return task.status === 'assigned' ? task : null;
    },
    { label: '第一步派发' },
  );
  assert.match(step1.instruction, /https:\/\/github\.com\/andrewngg\/battlestar-/);
  assert.match(step1.instruction, /dev\//);

  const command = env.hub._buildRunCommand(env.hub.tasks.get(step1Id), env.hub.devices.get(device.deviceId));
  assert.equal(command.payload.git.key, KEY_BODY);
  assert.equal(command.payload.git.branch, pipelineGit.branch);
  assert.equal(command.payload.git.url, `ssh://git@ssh.github.com:443/${pipelineGit.fullName}.git`);

  await ackTask(env, device, step1Id);
  const [step2Id] = parent.childTaskIds.slice(1);
  await resultTask(env, device, step1Id, { ok: true, output: { text: '推送了 dev 分支' } });

  const step2 = await waitFor(
    async () => {
      const task = await getTask(env, step2Id);
      return task.status === 'assigned' ? task : null;
    },
    { label: '第二步派发' },
  );
  assert.match(step2.instruction, /baseline|main|battlestar-/);
  assert.match(step2.instruction, new RegExp(pipelineGit.fullName.replace(/[/.]/g, '\\$&')));

  await ackTask(env, device, step2Id);
  await resultTask(env, device, step2Id, { ok: true, output: { text: '验收通过，已合并' } });

  await waitFor(
    async () => {
      const task = await getTask(env, parent.id);
      return task.status === 'completed' ? task : null;
    },
    { label: '父任务完成' },
  );
  assert.equal(git.calls.revoke.length, 1);
  assert.equal(git.calls.revoke[0].keyId, 987654);
  assert.equal(fs.existsSync(git.keyPath), false);

  const finalTask = await getTask(env, parent.id);
  assert.equal(finalTask.pipeline.git.revoked, true);
  assert.equal(finalTask.pipeline.git.keyPath, undefined);
});

test('流水线 git（token 认证）：派发带母机 token、不注册部署密钥、结束后清空', async (t) => {
  const git = makeFakeGit();
  git.token = () => 'ghp_token_for_test';
  const env = await startTestHub(t, { routingRules: [GIT_RULE], git });
  const device = await registerDevice(env, DEVICE_MANIFEST);

  const parent = await createTask(env, { instruction: '帮我写代码实现一个导出功能' });
  const pipelineGit = parent.pipeline && parent.pipeline.git;
  assert.equal(pipelineGit.auth, 'token');
  assert.equal(pipelineGit.httpsUrl, `https://github.com/${pipelineGit.fullName}.git`);
  assert.equal(git.calls.ensureDeployKey.length, 0, 'token 模式不应注册部署密钥');
  // token 不进任务 JSON / UI / 大脑快照
  assert.equal(pipelineGit.token, undefined);
  assert.doesNotMatch(JSON.stringify(parent), /ghp_token_for_test/);

  const [step1Id] = parent.childTaskIds;
  const step1 = await waitFor(
    async () => {
      const task = await getTask(env, step1Id);
      return task.status === 'assigned' ? task : null;
    },
    { label: '第一步派发' },
  );
  const command = env.hub._buildRunCommand(env.hub.tasks.get(step1Id), env.hub.devices.get(device.deviceId));
  assert.equal(command.payload.git.auth, 'token');
  assert.equal(command.payload.git.token, 'ghp_token_for_test');
  assert.equal(command.payload.git.key, null);
  assert.equal(command.payload.git.httpsUrl, `https://github.com/${pipelineGit.fullName}.git`);

  await ackTask(env, device, step1Id);
  const [step2Id] = parent.childTaskIds.slice(1);
  await resultTask(env, device, step1Id, { ok: true, output: { text: '推送了 dev 分支' } });
  const step2 = await waitFor(
    async () => {
      const task = await getTask(env, step2Id);
      return task.status === 'assigned' ? task : null;
    },
    { label: '第二步派发' },
  );
  await ackTask(env, device, step2Id);
  await resultTask(env, device, step2Id, { ok: true, output: { text: '验收通过，已合并' } });
  await waitFor(
    async () => {
      const task = await getTask(env, parent.id);
      return task.status === 'completed' ? task : null;
    },
    { label: '父任务完成' },
  );

  const finalTask = await getTask(env, parent.id);
  assert.equal(finalTask.pipeline.git.revoked, true);
  // 流水线结束后 state.json 里的 token 也要清掉
  const state = await readStateFile(env.dataDir);
  const stored = state.tasks.find((task) => task.id === parent.id);
  assert.equal(stored.pipeline.git.token, undefined, 'token 不落盘');
  assert.equal(
    JSON.stringify(state).includes('ghp_token_for_test'),
    false,
    'state.json 不能长期保存 token',
  );
});

test('流水线子任务超时按步骤声明，不被父任务预算截短', async (t) => {
  const git = makeFakeGit();
  const env = await startTestHub(t, { routingRules: [GIT_RULE], git });
  await registerDevice(env, DEVICE_MANIFEST);

  // 父任务 120s：旧逻辑会把第 1 步（声明 300s）砍成 120s，长开发步骤必然超时。
  const parent = await createTask(env, { instruction: '帮我写代码实现一个导出功能', timeoutSec: 120 });
  assert.equal(parent.isPlan, true);
  const [step1Id, step2Id] = parent.childTaskIds;
  const step1 = await waitFor(
    async () => {
      const task = await getTask(env, step1Id);
      return task.timeoutSec >= 300 ? task : null;
    },
    { label: '第 1 步按声明时长' },
  );
  assert.equal(step1.timeoutSec, 300);
  assert.ok(step1.maxRunSec >= 300, 'maxRunSec 不能低于 timeoutSec');
  const step2 = await getTask(env, step2Id);
  assert.equal(step2.timeoutSec, 300);
});

test('重试旧流水线子任务时按步骤声明恢复被截短的超时', async (t) => {
  const git = makeFakeGit();
  const env = await startTestHub(t, { routingRules: [GIT_RULE], git });
  const device = await registerDevice(env, DEVICE_MANIFEST);
  const parent = await createTask(env, { instruction: '帮我写代码实现一个导出功能', timeoutSec: 120 });
  const [step1Id] = parent.childTaskIds;
  await waitFor(
    async () => {
      const task = await getTask(env, step1Id);
      return task.status === 'assigned' ? task : null;
    },
    { label: '第一步派发' },
  );
  const stored = env.hub.tasks.get(step1Id);
  // 模拟旧版本留下的数据：步骤预算被父任务 120s 截短，重试也用这个短预算。
  stored.timeoutSec = 120;
  stored.maxRunSec = 120;
  stored.attempts = 2;
  env.hub._finishTask(stored, 'failed', { error: '执行超时' });
  const retried = env.hub.retryTask(stored);
  assert.equal(retried.timeoutSec, 300, '重试应恢复流水线第 1 步声明的 300s');
  assert.ok(retried.maxRunSec >= 300, 'maxRunSec 也要跟着抬起来');
});

test('流水线无 Git 配置：三步指令均无占位符且明确无仓库行为', async (t) => {
  // 用内置三步流水线（开发 → 审查 → 验收）的原文，验证无仓库模式下不会残留 git/gh 指令。
  const builtin = routingRules.DEFAULT_RULES[0];
  const NO_GIT_RULE = {
    ...builtin,
    id: 'coding-pipeline-no-git',
    pipeline: {
      ...builtin.pipeline,
      git: null,
    },
  };
  const manifest = makeManifest({
    skills: [
      { id: 'programmer', name: '编程' },
      { id: 'code-review', name: '代码审查' },
    ],
    models: [{ id: 'deepseek-chat', provider: 'deepseek' }],
  });
  const env = await startTestHub(t, { routingRules: [NO_GIT_RULE] });
  await registerDevice(env, manifest);

  const parent = await createTask(env, { instruction: '帮我写代码实现一个导出功能' });
  assert.equal(parent.isPlan, true);
  assert.equal(parent.pipeline.git, null);
  assert.equal(parent.childTaskIds.length, 3, '内置流水线应为三步');
  const gitEvents = (parent.events || []).filter((item) => item.type === 'pipeline.git');
  assert.equal(gitEvents.length, 1, '应记录一条 pipeline.git 事件');
  assert.match(gitEvents[0].message, /未绑定 Git 仓库|无仓库模式/);

  const [step1Id] = parent.childTaskIds;
  await waitFor(
    async () => {
      const task = await getTask(env, step1Id);
      return task.status === 'assigned' ? task : null;
    },
    { label: '第一步派发' },
  );
  const children = await Promise.all(parent.childTaskIds.map((id) => getTask(env, id)));
  const instructions = children.map((child) => child.instruction);

  for (const [index, instruction] of instructions.entries()) {
    const label = `第 ${index + 1} 步指令`;
    assert.equal(instruction.includes('{{'), false, `${label}不能残留未展开的模板占位符`);
    assert.equal(instruction.includes('repoBranch'), false, `${label}不能泄露 repoBranch 占位符`);
    for (const cmd of ['gh pr create', 'gh pr merge', 'git fetch', 'git diff origin/']) {
      assert.equal(instruction.includes(cmd), false, `${label}不能包含可执行命令：${cmd}`);
    }
    for (const line of instruction.split('\n')) {
      if (line.includes('git push') || line.includes('gh pr')) {
        assert.match(line, /不要执行/, `${label}的 git/gh 只能出现在明确的禁止句里`);
      }
    }
    assert.match(instruction, /未绑定仓库/);
    assert.match(instruction, /未绑定分支/);
    assert.match(instruction, /不要执行 git push \/ gh pr/);
  }

  // 第 1 步：在工作目录开发，不提交/推送。
  assert.match(instructions[0], /无仓库模式/);
  assert.match(instructions[0], /工作目录/);
  assert.match(instructions[0], /不要提交或推送/);
  // 第 2 步：审查工作目录文件/本地改动，无法审查时要说明。
  assert.match(instructions[1], /无仓库模式/);
  assert.match(instructions[1], /审查.*工作目录/);
  assert.match(instructions[1], /无法审查/);
  // 第 3 步：在本地工作目录跑测试/证据验收，不做 gh PR 创建/合并。
  assert.match(instructions[2], /无仓库模式/);
  assert.match(instructions[2], /验收/);
  assert.match(instructions[2], /测试/);
  assert.match(instructions[2], /不要创建或合并 PR/);
  assert.match(instructions[2], /PASS 或 FAIL/);
});

test('流水线后续步骤不继承父任务点名的设备', async (t) => {
  const git = makeFakeGit();
  const env = await startTestHub(t, { routingRules: [GIT_RULE], git });
  const coding = await registerDevice(env, DEVICE_MANIFEST);
  const parent = await createTask(env, {
    instruction: '帮我写代码实现一个导出功能',
    requirements: { deviceId: coding.deviceId },
  });
  const children = parent.childTaskIds.map((id) => env.hub.tasks.get(id));
  assert.equal(children[0].requirements.deviceId, coding.deviceId, '第 1 步沿用点名设备');
  assert.equal(children[1].requirements.deviceId, null, '后续步骤按自己的画像路由，不继承编码机');
});
