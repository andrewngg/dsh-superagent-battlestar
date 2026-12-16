'use strict';

/**
 * 项目页（Web「项目」分类）回归：
 * 1) hub/lib/projects.js 的聚合逻辑：任务/目标里的 project 归并、统计、按最近活动排序、
 *    仓库内置默认元数据（hub/defaults/projects.json）打底；
 * 2) GET /api/projects 只要管理员令牌，返回项目列表；
 * 3) 前端静态：分类导航与手机「更多」菜单里有项目入口，概览的「家人位置」快速入口已清理。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildProjects, loadRegistry } = require('../lib/projects.js');
const {
  startTestHub,
  request,
  makeManifest,
  registerDevice,
  createTask,
  adminHeaders,
} = require('./_helpers.js');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (relPath) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');

test('buildProjects：按 project 聚合任务与目标，叠加默认展示名并倒序排列', () => {
  const tasks = [
    { status: 'completed', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:10:00Z', requirements: { project: 'malay-practice' }, instruction: '修 L2 场景' },
    { status: 'running', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:20:00Z', requirements: { project: 'malay-practice' }, instruction: '加 FSI 复习' },
    { status: 'failed', createdAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-05T00:30:00Z', requirements: { project: 'ai-corruption' }, instruction: '修榜单' },
    { status: 'queued', createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:40:00Z', requirements: { project: '' }, instruction: '没有项目' },
  ];
  const goals = [
    { project: 'ai-corruption', createdAt: '2026-12-02T00:00:00Z', updatedAt: '2026-12-02T01:00:00Z' },
  ];
  const registry = loadRegistry(path.join(ROOT, 'tmp-no-such-dir'));
  const projects = buildProjects({ tasks, goals, registry });

  const malay = projects.find((project) => project.key === 'malay-practice');
  const corruption = projects.find((project) => project.key === 'ai-corruption');
  assert.ok(malay && corruption, '有任务的项目都应出现');
  assert.ok(
    projects.every((project) => project.key !== ''),
    '没有 project 的任务不应生成空项目',
  );
  assert.ok(
    projects.length > 2,
    '仓库内置默认项目表也会打底列出（新建/历史项目不再只靠任务）',
  );

  const first = malay;
  assert.equal(first.tasks, 2);
  assert.equal(first.active, 1);
  assert.equal(first.completed, 1);
  assert.equal(first.failed, 0);
  assert.equal(first.latest, '加 FSI 复习');
  assert.match(first.name, /MalayPro/, '应使用仓库内置默认展示名');
  const second = corruption;
  assert.equal(second.goals, 1);
  assert.equal(second.active, 0);
  assert.equal(second.failed, 1);
  assert.ok(Date.parse(second.lastAt) >= Date.parse('2026-12-05T00:30:00Z'));
});

test('GET /api/projects：管理员令牌返回项目聚合，设备令牌被拒', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '编码机' }));
  await createTask(env, {
    instruction: '给反腐看板加一个榜单页',
    requirements: { project: 'ai-corruption', deviceId: device.deviceId },
  });
  await createTask(env, {
    instruction: '给反腐看板修导出按钮',
    requirements: { project: 'ai-corruption', deviceId: device.deviceId },
  });

  const ok = await request(env.base, 'GET', '/api/projects', { headers: adminHeaders(env) });
  assert.equal(ok.status, 200);
  assert.ok(Array.isArray(ok.json.projects), '应返回 projects 数组');
  const row = ok.json.projects.find((project) => project.key === 'ai-corruption');
  assert.ok(row, '应聚合出 ai-corruption 项目');
  assert.equal(row.tasks, 2);
  assert.equal(row.name, '反腐AI · 马来西亚版');
  assert.ok(row.repo.includes('ai-corruption-mys-vercel'));
  assert.ok(ok.json.file, '应回传可覆盖的本地 projects.json 路径');

  const denied = await request(env.base, 'GET', '/api/projects', {
    headers: { 'x-butler-device-token': device.deviceToken },
  });
  assert.equal(denied.status, 403);
});

test('前端静态：项目入口已接入桌面分类、手机更多菜单与概览快速入口，家人位置已清理', () => {
  const html = read('hub/web/index.html');
  const app = read('hub/web/assets/app.js');
  const i18n = read('hub/web/assets/i18n.js');
  const css = read('hub/web/assets/style.css');

  assert.match(html, /class="cat-tab" data-tab="projects"/, '桌面分类应有「项目」');
  assert.match(html, /data-cat-view="projects"/, '应有项目分类面板');
  assert.match(html, /id="project-cards"/, '应有项目卡片容器');
  assert.match(html, /data-more-action="projects"/, '手机「更多」菜单应有项目入口');
  assert.match(html, /data-goto="projects"/, '概览快速入口应有项目');
  assert.match(html, /id="i-files"/, '应有项目图标 symbol');

  assert.match(app, /const CATS = \['overview', 'tasks', 'projects'/, 'CATS 应包含 projects');
  assert.match(app, /function renderProjects\(\)/, '应有 renderProjects');
  assert.match(app, /function startProjectTask\(key\)/, '应有从项目创建任务的入口');
  assert.match(app, /closest\('\[data-project-create\]'\)/, '卡片按钮应带 project-create 标记');
  assert.match(app, /ensureProjectsLoaded\(true\);/, '进入项目页应强制刷新聚合');
  assert.match(app, /api\('\/api\/projects'/, '应请求 /api/projects');

  assert.match(css, /\.project-cards \{/, '应有项目卡片样式');

  assert.doesNotMatch(html, /location\.html/, '家人位置页面链接应已移除');
  assert.doesNotMatch(html, /家人位置/, '概览快速入口不应再有家人位置');
  assert.doesNotMatch(html, /quick-nav-ext/, '不应残留 quick-nav-ext 样式类');
  assert.doesNotMatch(i18n, /'家人位置'/, 'i18n 不应再有家人位置短语');
  assert.doesNotMatch(css, /a\.quick-nav-ext/, '样式表不应再有 quick-nav-ext');
  assert.equal(fs.existsSync(path.join(ROOT, 'hub/web/location.html')), false, 'location.html 应删除');
  assert.equal(fs.existsSync(path.join(ROOT, 'hub/web/elder-map')), false, 'elder-map 静态映射应删除');
});

test('新建项目：可创建无任务的新项目、绑定 Git 账号、保存开发文档', async (t) => {
  const env = await startTestHub(t);
  const created = await request(env.base, 'POST', '/api/projects', {
    headers: adminHeaders(env),
    body: {
      key: 'omta-dashboard',
      name: '家人路线图看板',
      desc: '老人定位看板',
      repo: 'https://github.com/andrewngg/elderly-route-map',
      url: 'https://elderly-route-map.vercel.app',
      account: '',
      doc: '# 开发说明\n\nVercel 静态站 + Functions。',
      docName: 'DEV.md',
    },
  });
  assert.equal(created.status, 200);
  const row = created.json.projects.find((project) => project.key === 'omta-dashboard');
  assert.ok(row, '新建项目应立即出现在列表');
  assert.equal(row.name, '家人路线图看板');
  assert.equal(row.desc, '老人定位看板');
  assert.equal(row.account, '');
  assert.equal(row.docName, 'DEV.md');
  assert.equal(row.tasks, 0, '没有任务的项目也应出现');
  assert.equal(row.registered, true);
  assert.ok(Array.isArray(created.json.accounts), '应回传可选 Git 账号数组');

  const listed = await request(env.base, 'GET', '/api/projects', { headers: adminHeaders(env) });
  assert.ok(listed.json.projects.some((project) => project.key === 'omta-dashboard'), '列表应包含新项目');

  const updated = await request(env.base, 'PATCH', '/api/projects/omta-dashboard', {
    headers: adminHeaders(env),
    body: { desc: '看板 + 上报 API', account: '', doc: '更新后的文档' },
  });
  assert.equal(updated.status, 200);
  const after = updated.json.projects.find((project) => project.key === 'omta-dashboard');
  assert.equal(after.desc, '看板 + 上报 API');
  assert.equal(after.account, '');
  assert.equal(after.doc, '更新后的文档');
});

test('新建项目：重复 key 409、非法 key 400、未知 Git 账号 400、设备令牌 403', async (t) => {
  const env = await startTestHub(t);
  const device = await registerDevice(env, makeManifest({ name: '编码机' }));
  const first = await request(env.base, 'POST', '/api/projects', {
    headers: adminHeaders(env),
    body: { key: 'demo', name: '演示' },
  });
  assert.equal(first.status, 200);

  const dup = await request(env.base, 'POST', '/api/projects', {
    headers: adminHeaders(env),
    body: { key: 'demo' },
  });
  assert.equal(dup.status, 409);

  const badKey = await request(env.base, 'POST', '/api/projects', {
    headers: adminHeaders(env),
    body: { key: 'bad key!' },
  });
  assert.equal(badKey.status, 400);

  const badAccount = await request(env.base, 'POST', '/api/projects', {
    headers: adminHeaders(env),
    body: { key: 'demo2', account: 'no-such-account' },
  });
  assert.equal(badAccount.status, 400);

  const missing = await request(env.base, 'PATCH', '/api/projects/nope', {
    headers: adminHeaders(env),
    body: { desc: 'x' },
  });
  assert.equal(missing.status, 404);

  const denied = await request(env.base, 'POST', '/api/projects', {
    headers: { 'x-butler-device-token': device.deviceToken },
    body: { key: 'denied' },
  });
  assert.equal(denied.status, 403);
});

test('前端静态：项目页有新建/编辑表单、上传 md、账号下拉与请求接线', () => {
  const html = read('hub/web/index.html');
  const app = read('hub/web/assets/app.js');
  assert.match(html, /id="project-new"/, '应有新建项目按钮');
  assert.match(html, /id="project-form"/, '应有项目表单');
  assert.match(html, /id="pf-doc-file"/, '应有 .md 上传控件');
  assert.match(html, /id="pf-account"/, '应有 Git 账号下拉');
  assert.match(app, /function openProjectForm\(/, '应有 openProjectForm');
  assert.match(app, /function saveProjectForm\(/, '应有 saveProjectForm');
  assert.match(app, /function previewProjectDoc\(/, '应有开发文档预览');
  assert.match(app, /method: 'PATCH', body: payload/, '编辑项目应 PATCH');
  assert.match(app, /bindProjectForm\(\);/, '启动时应绑定项目表单事件');
});
