# 仓库历史脱敏与重写（运维说明）

适用场景：本仓库（以及从它拆分出去的公开/私有仓库）在推送或转公开前，需要把**工作树与提交历史**里的本机身份信息替换成占位符。
本文记录标准流程、这次实际执行的重写规则，以及 GitHub 对已删除历史对象的保留策略。

> 原则：**敏感值只存在于日志/临时文件里，绝不写进文档、commit message 或仓库内任何跟踪文件。** 文档只描述「替换成什么占位符」，不记录「原值是什么」。

## 1. 敏感项清单（扫描目标）

| 类别 | 例子（占位描述） | 处理方式 |
| --- | --- | --- |
| 本机用户名 / 家目录片段 | 用户名出现在路径、注释、测试数据中 | 统一替换为 `me`；代码里用 `os.homedir()` / `path.resolve(__dirname, ...)` 推导 |
| 设备 ID | `dev_` 开头的真实设备标识 | 测试与文档里改为不存在的占位 ID（如 `dev_testdev1`） |
| 内网 / 虚拟网 IP | 家庭局域网、Tailscale 地址 | 文档示例统一用 `192.168.1.10`；真实地址只写在 gitignore 的私密文档 |
| 作者 / 提交者邮箱 | 个人 QQ/163 邮箱 | 用 `--mailmap` 映射到 GitHub noreply 邮箱 |
| 私密文件 | `.env`、`hub/data/`、`docs/FIRST-MACHINE.md`、`docs/RESUME-DESIGN.md`、`device-agent/configs/first-machine.json` | 确认在 `.gitignore` 中，且从未被跟踪 |
| 凭证 | PAT / token / keystore 密码 | 一律不读取、不输出；历史里如出现真 token 必须**轮换**，不能只靠删历史 |

扫描命令（只列命中，不打印原文）：

```bash
git grep -n -E '<规则1>|<规则2>' $(git rev-list --all) -- ':!*.md'
# 或者导出全历史 diff 后用脚本计数：
git log --all -p > history.txt
```

## 2. 标准流程

### 步骤 0：备份（必做，仓库外）

```bash
git bundle create <仓库外目录>/pre-rewrite.bundle --all
```

- bundle 放在仓库**外面**（如 `%USERPROFILE%\Documents\` 下），绝不提交；`.gitignore` 也已忽略 `*.bundle`。
- 重写前的分支/tag 不需要额外打 tag 备份——`git-filter-repo` 会把 tag 一起改写，tag 不再指向旧历史，**只有 bundle 才是真正的回退点**。

### 步骤 1：工作树脱敏（先改当前 HEAD）

- 路径一律推导：`path.resolve(__dirname, '..')`、`os.homedir()`，不写死 `C:\Users\<用户名>`。
- 文档/测试里的真实 IP、设备 ID 换成文档网段与占位 ID。
- 跑相关测试（至少 `node hub/test/static.test.js`、`node hub/test/i18n-coverage.test.js`、被改模块的单测）。
- 单独一个 `chore: 全仓库脱敏` 提交，便于审阅。

### 步骤 2：安装 git-filter-repo

```bash
pip install git-filter-repo
# 或下载官方单文件脚本（沙箱内 pip/curl 受限时）：
# https://raw.githubusercontent.com/newren/git-filter-repo/main/git-filter-repo
```

### 步骤 3：准备替换规则（临时文件，不入库）

`replacements.txt`（同时用于 `--replace-text` 与 `--replace-message`，格式 `原值==>占位符`）：

```
<本机用户名>==>me
<真实设备ID-1>==>dev_testdev1
<真实设备ID-2>==>dev_ab12cd34
<真实内网IP>==>192.168.1.10
```

`mailmap.txt`（作者/提交者邮箱统一到 noreply）：

```
<显示名> <邮箱@users.noreply.github.com> <旧个人邮箱>
```

> 这两个文件包含原值，必须放在仓库外或写完后立即删除，不能 `git add`。

### 步骤 4：执行重写

```bash
python git-filter-repo --force \
  --replace-text replacements.txt \
  --replace-message replacements.txt \
  --mailmap mailmap.txt
```

- `--force` 用于非 fresh clone；会重写所有提交、把 `origin` remote 移除。
- 完成后 `git remote add origin <仓库地址>` 重新挂回。

### 步骤 5：验证（必须全 0 命中）

```bash
git log --all -p > history-after.txt   # 用步骤 1 的规则重新计数
git rev-list --count master            # 提交数保持不变
git status --short                     # 应为空
git ls-remote origin                   # 推送后核对 HEAD 与分支
```

### 步骤 6：force push 与通知

```bash
git push --force origin master
```

- 协作者与其它工作机需要**重新 clone**（旧 clone 不能直接 pull 重写后的历史）。
- 所有 `hub`/`worker` 上的旧 clone 如果还要用，删掉重来最省事。

### 回退

```bash
git fetch <备份>/pre-rewrite.bundle 'refs/heads/*:refs/heads/restore/*'
git reset --hard restore/master
```

## 3. GitHub 的保留说明（重要）

- force push 只改变分支指向；**旧提交对象在 GitHub 侧仍会保留一段时间**（通常数周，随 GC 清理），期间可通过「直接 SHA 的 URL」访问，例如 `https://github.com/<owner>/<repo>/commit/<旧SHA>`。
- 因此：
  - 真 token / 密码泄露时，**第一动作是轮换凭证**，而不是只删历史；
  - 需要「物理清除」旧对象时，联系 GitHub Support 申请 purge（或删除仓库后重建——重建会丢失 issue/PR/star）。
- 私有仓库在改私有一瞬间的可见性以 GitHub API 为准（`GET /repos/<owner>/<repo>` 的 `private` 字段），不要只看页面缓存。

## 4. 本次执行记录（2026-12-13）

- 备份：仓库外 `backup-battlestar-pre-rewrite.bundle`（`--all`），未入库。
- 重写：72 个提交；规则为「本机用户名→`me`、两个真实设备 ID→`dev_testdev1`/`dev_ab12cd34`、真实内网 IP→`192.168.1.10`、个人邮箱→GitHub noreply」。
- 验证：全历史重扫 0 命中；提交数 72；工作树干净。
- 推送：`git push --force origin master`，远端 `HEAD` 与 `refs/heads/master` 指向同一新提交，无残留分支/标签。
- 旧历史对象已在本地 prune；GitHub 侧按上节保留策略处理。

## 5. 相关文档

- 部署与网络：[DEPLOY.md](DEPLOY.md)
- 工作机搭建：[WORKER-SETUP.md](WORKER-SETUP.md)
- 私密文件清单：[.gitignore](../.gitignore)
