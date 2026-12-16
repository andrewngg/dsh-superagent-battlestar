# 任务流水线（路由规则）

BattleStar 的「路由规则」把一条任务在创建时展开成一条多步流水线：每一步是一台设备上的普通任务，
步与步之间自动串行（第 n 步失败就停在那一步，后续不再执行）。

编码工作流默认是三步：

1. **开发（编码机）**：有 `programmer` 技能的设备（本机 14B/7B 模型）克隆仓库、在 `dev/<sha6>` 分支写代码、跑验证、推送。
2. **本机审查**：`code-review` 技能在同一台编码机上做只读审查（`git diff origin/main...origin/<分支>`），只列必须修的问题。
3. **仓库验收（母机）**：母机主力模型（`deepseek-chat`）拉取分支、按目标验收，PASS 就 `gh pr create` + `gh pr merge --squash` 合并到 `main`；FAIL 保留分支并列出阻塞项。

## 仓库怎么来

规则里的 `pipeline.git.mode`：

| mode | 行为 |
| --- | --- |
| `auto`（默认） | 指令里没有仓库地址时，以 **Hub 机器的 gh 登录账号** 自动创建一个**私有**仓库 `<指令关键词>-<任务号后 6 位>`（中文指令退化成 `battlestar-<6 位>`）；有 `github.com/<owner>/<repo>` 地址则沿用（保持原可见性）。 |
| `existing` | 只接受指令里写明的仓库地址，不会新建。 |
| `none` | 不做仓库准备。 |

`auto` 下每个仓库会生成一把**一次性 ed25519 部署密钥**（写权限），随任务下发给执行设备；流水线结束、被取消或失败后 Hub 自动从仓库删除该密钥。
私钥只在 `/api/tasks/:id?token=...` 里露明文；快照、设备列表、SSE 都只有 `pipeline.git.keySet`/路径。设备上的 `_cleanupGitKey` 在任务结束后也会删本地私钥。

### 凭据：默认用母机的 GitHub token

Hub 默认从**母机的 `gh auth token`** 取一个 token，随 `run_command` 的 `git` payload 一次性下发给编码机（不进任务正文、UI、SSE、state.json）。编码机用 HTTPS + 本仓库的 `credential.helper` 推送，**编码机本身不需要登录 GitHub**：

- 设备代理先克隆仓库并切好 `dev/<sha6>` 分支，再把 `origin` 改回干净地址（token 不留在 `.git/config`），并把 token 写进 `device-agent/.state/git-keys/<task>.token` 供 `git credential store` 使用；
- 任务结束后设备代理删除 token 文件并 unset 仓库的 `credential.helper`；
- Hub 重启后内存里的 token 丢失，会从 `gh auth token` 现取一次，不需要额外的保存步骤。

想回到一次性部署密钥（例如编码机和母机不在同一个信任域）就把规则的 `pipeline.git.auth` 设成 `deploy-key`，此时编码机仍会用 `-c core.sshCommand=...` 的方式克隆/推送：

```
-c core.sshCommand="ssh -i \"<私钥路径>\" -o IdentitiesOnly=yes -o StrictHostKeyChecking=no" \
-c user.name="BattleStar Agent" -c user.email="agent@battlestar.local"
```

并显式 `git push origin <分支>`，因为设备上可能还配着别的 GitHub 身份 / 443 端口 SSH。

## 规则自检（`when` 怎么写才匹配）

规则只在**创建任务时**评估一次：

- `when.instruction`：正则（字符串）。对任务原文做匹配。模板里 `写|改|修|实现…` 这类动词是关键，没命中就不会展开。
- `when.sources`：任务来源子集（`user` / `brain` / `api`）。
- 命中多条规则时有优先级；**流水线子任务不会再被匹配**（避免无限嵌套）。
- 子任务的设备只看步骤的 `requirements`（`skills` / `model` / `deviceId`），指令里点名的设备名、本地文件预检、电脑侧指令守卫都不会把步骤拽到别的机器（`ignoreMention` / `noHostGuard` / `noPreflight`）。

模板变量：`{{instruction}}`、`{{repoWebUrl}}`、`{{repoUrl}}`、`{{repoBranch}}`、`{{repoBaseBranch}}`、`{{repoDir}}`、`{{repoName}}`、`{{repoVisibility}}`、`{{workdir}}`。认不出的变量原样保留并在父任务事件里提示。

## 在界面上改规则

Hub 控制台 → **开发** → **开发流水线**：

- 上方列表是最近的流水线任务（仓库链接、分支、密钥状态、每一步的状态）。
- 下方「路由规则」文本框直接编辑 JSON，**重新加载** 取当前生效规则，**保存规则** PUT 到 `/api/routing-rules`（文件 `hub/data/routing-rules.json`）。
- 保存失败会显示具体字段错误（正则写错、模板变量写错、步骤缺 `instruction` 都会拒绝）。

也可以走 API：

```bash
curl -s -H "x-butler-token: $TOKEN" http://127.0.0.1:7317/api/routing-rules
curl -s -X PUT -H "x-butler-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"rules":[ ... ]}' http://127.0.0.1:7317/api/routing-rules
```

内置默认规则随代码发布（`hub/lib/routing-rules.js` 的 `DEFAULT_RULES`）；想恢复默认，删掉 `hub/data/routing-rules.json` 后重启 Hub。

## 多 Git 账号（GitHub / GitLab，可命名）

默认全部走母机的 `gh` 登录；需要在多个账号之间切换时，在 Hub 控制台 **开发 → 开发流水线 → Git 账户** 登记，或直接调 API（文件 `hub/data/git-accounts.json`）：

```bash
# 查看（token 不回显，只给 hasToken）
curl -s -H "x-butler-token: $TOKEN" http://127.0.0.1:7317/api/git/accounts
# 整体保存（token 留空 = 保留原值）
curl -s -X PUT -H "x-butler-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"accounts":[{"name":"主 GitHub","provider":"github.com","owner":"andrewngg","auth":"gh-cli","default":true}]}' \
  http://127.0.0.1:7317/api/git/accounts
```

字段：`name`（路由规则里用的名字）、`provider`（`github.com` / `gitlab.com` / 其它域名）、`owner`（默认归属，留空用母机 gh 的登录用户）、`auth` = `gh-cli`（走母机登录）/ `token`（存明文在本机 data 目录）/ `env`（读 `tokenEnv` 环境变量）、`default`（不写 `pipeline.git.account` 时的默认账号）。

选择顺序：规则里 `pipeline.git.account: "主 GitHub"` → 指令里出现的仓库域名 → 默认账号 → 母机 `gh` 登录。GitLab 账号目前支持「已有仓库 + token 推送」，暂不自动建仓；自动建仓仍限 `github.com`。

### 账号卡片 → 项目一览

开发页的每个 Git 账号是一张卡片，点开后是一个只读的「项目一览」抽屉：按最近推送排序的仓库列表，带可见性（公开/私有/归档/fork）、语言、星标、fork 数、体积、默认分支、最近更新时间、描述与 topics；顶部可搜索仓库名/描述、按语言和可见性筛选、切换排序（最近更新 / 名称 / 星标），每条仓库有「打开仓库」「复制地址」，底部备注是同步时间。

接口（只读，60 秒内存缓存；`refresh=1` 强制刷新，`limit` 默认 100、最多 200）：

```bash
curl -s -H "x-butler-token: $TOKEN" \
  "http://127.0.0.1:7317/api/git/accounts/<账号 id>/repos?limit=100"
```

返回 `{ account, repos: [...], owner, provider, host, fetchedAt, note, cached, at }`。GitHub 走母机 `gh api`（本人 `user/repos?affiliation=owner`，他人先 `users/:owner/repos` 再 `orgs/:owner/repos`）；GitLab 走 `api/v4`（`users/:owner/projects` → `/projects?membership=true` → `groups/:owner/projects`），带 `PRIVATE-TOKEN`。token 只在服务端使用，列表接口不回显；账号没有 token 时私有仓库不会出现，`note` 会说明原因。

### GitLab token 权限（2026-12-14）

GitLab 2025 起默认新建「细粒度（granular）」令牌；勾选不足时 `api/v4` 所有读接口都会返回：

```json
{"error":"insufficient_granular_scope","error_description":"Access denied: This operation requires a fine-grained personal access token with the following user permissions: [Project: Read]."}
```

- **推荐**：到 <https://gitlab.com/-/user_settings/personal_access_tokens> 新建**经典（classic）**令牌，勾选 `api`（要写仓库）或 `read_api` + `read_user`（只读）。
- 若必须用细粒度令牌：勾选 `Project: Read`（列仓库/项目）与 `User: Read`（识别当前账号），否则连 `/user` 都过不去。
- 换好 token 后在控制台 **开发 → 开发流水线 → Git 账户** 保存（token 留空 = 保留原值），或：
  `PUT /api/git/accounts`（整组替换，字段见上）。
- 本机自检（不打印 token，验证身份/权限/可读项目数）：
  `node scripts/check-gitlab-token.js`（默认读 `hub/data/git-accounts.json` 的 gitlab 账号；也可 `GITLAB_TOKEN=… node scripts/check-gitlab-token.js`）。
- Hub 侧的 403 提示已区分「细粒度权限不足」与「token 无效/可见范围」，不会再笼统地说「检查 token」。

## 技能包（uiux-design / coding-standards）

Hub 会按任务内容自动给 Hermes 设备注入技能包（2026-12-12 起）：

| 命中内容 | 注入的技能 | 说明 |
| --- | --- | --- |
| UI/UX/界面/页面/布局/排版/样式/配色/字体/动效/交互设计/设计稿/响应式/登录页/注册页/落地页/首页/landing/dashboard/视觉 | `uiux-design` + `coding-standards` | 页面设计类任务必须同时带编码规范 |
| 实现/编写/新增/修复/重构/调试/排查/优化/代码/脚本/函数/接口/模块/bug/缺陷/测试/命令行/算法 | `coding-standards` | 纯编码类任务 |
| 都不命中 | 不注入 | 避免让 Hermes 遇到未安装的技能 |

- 合并规则：用户/规则显式给的 `requirements.skills` 在前，检测到的追加在后（上限 10）；任务事件里会有 `skills` 一条说明。
- **软要求**：自动注入的技能不会把任务饿死。派发时如果没有任何在线设备声明该技能，会自动降级为 `requirements.hint`（事件里写「没有在线设备支持，已降级为提示」），任务照常派发；设备真正声明了技能（manifest 里带 id）时按硬能力匹配。
- 技能包本体在 `hub/web/skills/<name>/SKILL.md`，Hub 直接静态服务：`http://<hub>:7317/skills/<name>/SKILL.md`（无鉴权，供工作机 `hermes skills install` 拉取）。
- 流水线：只有第 1 步（开发步）合并检测到的技能；第 2/3 步沿用步骤自己声明的技能。
- 运维/系统任务想跳过规则展开：`POST /api/tasks` 时带 `"pipeline": false`（只影响本次创建，不写状态）；指令里不要出现「写/实现…代码/脚本」这类会被规则命中的措辞更稳妥。
- 已落地实例（G.Designer，2026-12-12）：`hermes skills list` 显示 coding 组 `karpathy-guidelines` / `be-delusional` / `coding-standards`、design 组 `impeccable` / `taste-skill` / `ui-ux-pro-max` / `uiux-design` 等 7 项 local+enabled（另装 design-system、ui-styling、taste-skill-v1）；技能目录 `%LOCALAPPDATA%\hermes\skills`，设备代理配置 `device-agent\configs\comfyui-hermes.json` 备份为 `comfyui-hermes.json.bak-20261212`。设备 manifest 未声明这些技能时派发仍会带上（降级为 hint，但 `_buildRunCommand` 把注入技能并回 payload），Hermes 遇到 unknown_skill 自动重试去掉未知项。

## 排查

| 现象 | 原因 / 处理 |
| --- | --- |
| 任务没有展开成流水线 | `when.instruction` 正则没命中；或规则 `enabled:false`；或该任务本身是流水线子任务。`GET /api/routing-rules` 看 `source` 与规则列表。 |
| 任务停在「开发」这步 `queued` | 没有在线设备满足 `requirements.skills`（如 `programmer`）。`GET /api/devices` 看 capabilities；设备 tag 只是软过滤。 |
| 仓库没自动创建 | Hub 机器的 `gh auth status` 未登录或没有 `repo` scope；`auto` 模式只建私有仓库。事件里会有「仓库准备失败」说明。 |
| 推送 403 | 部署密钥被撤销（流水线已结束）或没有写权限；检查任务 JSON 的 `pipeline.git.revoked`。 |
| 母机验收合并失败 | `gh` 未登录、PR 有冲突、或分支有保护规则；设备输出里会有 `gh pr merge` 的原始报错。 |
| 想删掉自动建的测试仓库 | `gh repo delete <owner>/<repo> --yes`（需要 token 带 `delete_repo` scope，`gh auth refresh -h github.com -s delete_repo`）。 |
