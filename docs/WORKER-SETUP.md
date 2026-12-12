# 工作机 AI 自动配置指南（WORKER-SETUP）

> **给工作机上的 AI Agent 读的文件。**
> 目标：在本机自动完成「检查环境 → 选择执行器 → 写配置 → 注册到母机 → 验证在线 → 设置自启 → 汇报」。
> 只把本机接入母机；Hub **不需要**知道工作机的 IP 或开放端口。

---

## 0. 先向用户要这几项（只问一次，不要猜）

| 变量 | 必填 | 示例 | 说明 |
| --- | --- | --- | --- |
| `HUB_URL` | 是 | `http://192.168.1.10:7317` | 母机地址，工作机必须能访问 |
| `JOIN_CODE` | 是 | `join_xxxxxxxx` | 母机启动日志里的「加入码」 |
| `ROLE` | 是 | `cli` / `comfyui` / `mika` / `ollama` / `http` | 本机要承担的工作机类型 |
| `DEVICE_NAME` | 否 | `书房工作站` | 默认用主机名 |
| `ADMIN_TOKEN` | 否 | `adm_...` | 仅用于**验证**设备是否上线、发测试任务；保存时不要打印 |
| 本机 IP / 端口 | **不需要** | — | 工作机主动连母机，Hub 不反向连接工作机 |

> 如果用户只给了 `HUB_URL` 和 `JOIN_CODE`，没有 `ADMIN_TOKEN`，也能完成注册；验证步骤改为看代理日志，并请用户在母机控制台确认。

**母机接口**（默认同源，工作机不需要单独配置 API 路径，设备代理已封装）：

| 用途 | 方法与路径 |
| --- | --- |
| 健康检查 | `GET <HUB_URL>/api/health` |
| 注册（首次，带加入码） | `POST <HUB_URL>/api/devices/register` |
| 心跳 | `POST <HUB_URL>/api/devices/:id/heartbeat` |
| 长轮询领命令 | `GET <HUB_URL>/api/devices/:id/commands?waitMs=25000` |
| 回报 ack / progress / result | `POST <HUB_URL>/api/devices/:id/tasks/:taskId/...` |

**不会需要的**：母机对工作机的入站连接、端口映射、工作机公网 IP。只有 Mika 桥需要本机连手机（ADB/Wi-Fi），ComfyUI 需要本机访问 `127.0.0.1:8188`，都与母机无关。

---

## 1. 读取仓库内这些文件

在工作机上的本仓库根目录，先读：

1. `README.md` — 项目与安装总览；
2. `docs/INSTALL.md` — 母机/工作机安装流程；
3. `docs/PROTOCOL.md` §3（manifest 字段）与 §5.2/§5.3（注册、心跳、命令）；
4. `device-agent/README.md` — 代理参数与执行器；
5. 对应执行器的示例配置：
   - CLI：`device-agent/configs/cli-machine.example.json`
   - ComfyUI：`device-agent/configs/comfyui-machine.example.json`
   - Mika：`device-agent/configs/phone-mika.example.json`
   - Ollama / HTTP：`device-agent/config.example.json`
6. 完成后再读 `device-agent/lib/executors.js` 的相关执行器实现（只在排错时读，不要修改）。
   `device-agent/cli-worker.js` 是 CLI 执行器的实际调度器。

---

## 2. 检查本机环境

```powershell
# Windows
node -v
npm -v
Get-Command node | Select-Object Source
Test-Path device-agent/agent.js
Test-Path shared/protocol.js
```

```bash
# Linux / macOS
node -v
test -f device-agent/agent.js && test -f shared/protocol.js && echo repo-ok
```

要求 Node.js ≥ 18。若工作机只复制了部分文件，至少需要：

```
device-agent/
shared/protocol.js
```

推荐复制/克隆整个仓库：

```bash
git clone https://github.com/andrewngg/dsh-superagent-battlestar.git super-butler
cd super-butler
```

---

## 3. 连通性检查（先于注册）

```powershell
Invoke-RestMethod http://<HUB_URL>/api/health
```

期望：

```json
{"ok":true,"name":"BattleStar","version":"0.1.0","protocol":1}
```

失败时按顺序检查：

- 母机 Hub 是否运行、端口是否为 7317；
- 工作机与母机是否同网段 / 同一 VPN（Tailscale、WireGuard）；
- 母机防火墙是否放行 7317（Windows 专用网络）；
- `HUB_URL` 是否写成了 `127.0.0.1`（工作机上不能用回环地址访问母机）。
- 若母机 IP 变化：代理会自动扫描本机 IPv4 `/24` 网段的 `7317` 端口补连；跨网段/VLAN 仍需 DHCP 固定 IP 或主机名。

---

## 4. 选择角色并写配置

复制对应模板到 `device-agent/configs/worker.json`（或 `<角色>.json`），**所有路径用绝对路径**。

### 4.1 CLI 工作机（Hermes / OpenCode / shell）

```powershell
Copy-Item device-agent/configs/cli-machine.example.json device-agent/configs/worker.json
```

需要修改：

- `name` → `DEVICE_NAME`；
- `executor.cli.workdir` → 任务工作目录（如 `C:/work`）；
- `executor.cli.hermes.home` / `exe` → 本机 Hermes 安装位置（没有就留空/删除）；
- `executor.cli.opencode.exe` → 本机 OpenCode 可执行文件（没有就留空/删除）；
- 是否允许 shell：`allowShell` 默认 `false`；只有用户明确允许本机命令时才改 `true`；
- 不再使用的模型/技能可删除，保留本机真实具备的。

需要人工登录/扫码的网页任务（WhatsApp Web 等）：Hermes 的 `browser_exec` 默认无头且每次新 profile，窗口不可见、登录态不保留。先在本机执行一次补丁脚本（幂等、改前备份）：

```powershell
node scripts/patch-hermes-browser-config.js
```

它会把 `%LOCALAPPDATA%\hermes\config.yaml` 的 `browser.headed` 置 `true`、`browser.user_data_dir` 指向固定 profile（默认 `~/.hermes/browser-profile`）；之后 Hermes 会弹出真实窗口并复用登录。`HERMES_CONFIG` / `HERMES_BROWSER_PROFILE` 可覆盖路径，`--dry-run` 只打印不写文件。

自检：

```powershell
node -e "const {normalizeManifest}=require('./shared/protocol.js'); const c=JSON.parse(require('fs').readFileSync('device-agent/configs/worker.json','utf8')); const r=normalizeManifest(c); console.log(r.errors, r.warnings)"
```

### 4.2 ComfyUI 工作机

```powershell
Copy-Item device-agent/configs/comfyui-machine.example.json device-agent/configs/worker.json
```

需要修改：

- `executor.comfyui.baseUrl` → 本机 ComfyUI（默认 `http://127.0.0.1:8188`）；
- `executor.comfyui.workflowFile` → ComfyUI **API 格式**工作流 JSON 的绝对路径；
- `promptNodeId` / `negativeNodeId` / `seedNodeId` → 工作流 API JSON 里对应节点的键；
- `executor.comfyui.outputDir` → 生成图片保存目录（绝对路径）；
- `name`、`resources` 按实际填写。

先在浏览器/curl 验证 ComfyUI：

```powershell
Invoke-RestMethod http://127.0.0.1:8188/system_stats
```

### 4.3 手机工作机（Mika）

Mika 手机是工作机；本机是「Mika 桥」。先按 `docs/MIKA-PHONE.md` 完成：

```powershell
mika devices --json
mika connect --device <SERIAL> --json
mika doctor --device <SERIAL> --json
```

然后：

```powershell
Copy-Item device-agent/configs/phone-mika.example.json device-agent/configs/worker.json
```

修改：

- `executor.mika.device` → ADB serial（USB 模式）；
- 或 `executor.mika.url` + `executor.mika.tokenFile`（Wi-Fi 模式）；
- 如果只用 Mika 仓库里的脚本：`command: "py"`, `commandArgs: ["-3", "C:\\path\\to\\mika_cli.py"]`；
- `name` 改成手机名，如 `手机工作机 · Pixel`。

### 4.4 Ollama / HTTP

- Ollama：`executor.type = "ollama"`，代理会自动探测 `http://127.0.0.1:11434/api/tags`；
- 已有本地 Agent 服务：`executor.type = "http"`，`url` 指向本机服务；
- 配置写法参考 `device-agent/config.example.json`。

---

## 5. 注册到母机

> 注册是工作机发起的出站 HTTP 请求：`POST <HUB_URL>/api/devices/register`，携带加入码。
> Hub 不会连接工作机。

```powershell
# 前台启动（先验证）
node device-agent/agent.js `
  --hub "<HUB_URL>" `
  --join-code "<JOIN_CODE>" `
  --config device-agent/configs/worker.json `
  --state-dir device-agent/.state/worker
```

成功日志应包含：

```
设备已注册：<设备名>（deviceId=dev_...，令牌保存至 ...）
已连接 Hub <HUB_URL>｜心跳 30000ms｜长轮询 25000ms｜并发上限 ...
```

首次注册后，设备令牌保存在 `device-agent/.state/worker/`；重启会复用，不会重复占号。

### 加入码轮换与自动同步

母机在控制台「设置 → 设备加入码」点「轮换加入码」（或调 `POST /api/admin/join-code`）后，旧码立即作废，但**已注册工作机不受影响**：

- Hub 会在注册 / manifest / 心跳响应里带上当前 `joinCode`，在线工作机在下一次心跳自动同步，并写入 `device-agent/.state/...` 的状态文件；
- 工作机启动时若**没有**显式传 `--join-code`（也没有 `config.joinCode` / `BUTLER_JOIN_CODE`），会优先使用状态文件里同步下来的最新加入码，重启或令牌失效后可直接重注册，无需逐台改启动参数；
- 显式传入的 `--join-code` 优先级最高（人工救援用）；两边都有时以启动参数为准。
- 轮换只挡住「新设备加入」。要彻底撤销某台工作机，请在控制台设备列表删除该设备（`DELETE /api/devices/:id`），并清理它本地的 `device-agent/.state/` 目录。

### 保持运行（推荐）

- Windows：`Start-Process node -ArgumentList ... -WindowStyle Hidden`，或任务计划程序；
- Linux：systemd 服务（见 `docs/INSTALL.md`）；
- 验证阶段可先放前台；确认后再设置自启。

### 看门狗：代理静默退出后自动拉起（Windows 母机）

启动脚本 `worker-workspace\start-workers.ps1` 只在登录时跑一次；代理如果在运行中被关闭、崩溃或系统休眠后丢失，设备会一直显示离线。仓库内附带一个轻量看门狗：

| 文件 | 用途 |
| --- | --- |
| `worker-workspace\watch-workers.ps1` | 每 45 秒检查 Hub `/api/health` 与各设备代理进程（按 `--state-dir` 命令行匹配），缺失时重跑启动器补起；日志写 `worker-workspace\logs\watchdog.log`（超过 2MB 自动轮转） |
| `worker-workspace\watch-workers.vbs` | 无窗口启动看门狗（放进 `shell:startup` 即可开机常驻） |
| `worker-workspace\watch-workers.cmd` | 前台手动运行（关闭窗口即停止，便于观察日志） |

常用命令：

```powershell
# 诊断一次，不启动任何东西
powershell -NoProfile -ExecutionPolicy Bypass -File worker-workspace\watch-workers.ps1 -Once -DryRun

# 常驻（前台观察）
powershell -NoProfile -ExecutionPolicy Bypass -File worker-workspace\watch-workers.ps1

# 开机自启：把 watch-workers.vbs 的快捷方式放进 shell:startup
```

注意：看门狗和被它拉起的代理必须在**普通用户会话**里运行（沙箱内启动的代理无法访问 adb/Mika 与 `%LOCALAPPDATA%\hermes`）；`watch-workers.ps1` 会做同样的沙箱自检并拒绝启动，`-DryRun` 不受限。

### 代理自检：在跑但跑不了 adb

只看进程存在会漏掉一种情况：代理在受限沙箱里启动，心跳正常、状态显示在线，但每次 spawn `adb`/`py` 都是 `EPERM`，任务必然失败（日志里是「执行器自检失败 / spawnSync adb EPERM」）。

- Mika 代理（`phone-mika`）启动时会执行一次 `<adb> version` 探测，把结果写进 `device-agent\.state\phone-mika\capability.json`（`{at, pid, adb, ok, code, error}`）。
- 看门狗读取该文件：进程存在但 `ok=false`（且 `pid` 与活进程一致，避免读到上一次的旧文件）时，判定为「在跑但不可用」，先 `Stop-Process` 杀掉这个受限代理，再重跑启动器在普通会话里重拉；日志写 `worker unusable: phone-mika (adb probe failed: EPERM ...)` 与 `worker recovered: ...`。
- 复检：普通会话里启动代理后，`capability.json` 应为 `"ok": true`；沙箱里用 `node device-agent\test\capability.test.js` 验证探测逻辑，用 `watch-workers.ps1 -SelfTest` 验证看门狗判定（11 项断言）。

---

## 6. 验证

### 有 ADMIN_TOKEN 时

```powershell
$headers = @{ 'X-Butler-Token' = '<ADMIN_TOKEN>' }
$devices = Invoke-RestMethod "<HUB_URL>/api/devices" -Headers $headers
$devices.devices | Select-Object name, online, kind, platform, @{n='models';e={$_.capabilities.models.Count}}, @{n='skills';e={$_.capabilities.skills.Count}}
```

应看到本设备 `online: true`，且 models / profiles / gateways / skills 与配置一致。

发一条烟雾任务：

```powershell
$body = @{
  instruction = "回复：worker online"
  requirements = @{ skills = @("<本机真实技能，例如 cli-exec>") }
  timeoutSec = 60
} | ConvertTo-Json -Depth 5
Invoke-RestMethod "<HUB_URL>/api/tasks" -Method POST -Headers $headers -ContentType 'application/json' -Body $body
```

### 没有 ADMIN_TOKEN 时

- 代理前台日志出现「设备已注册」+「已连接 Hub」即可；
- 请用户在母机控制台 / `/api/devices` 确认在线；
- 不要为了验证去猜测或索要管理员令牌。

### 常见故障：Hermes CLI 退出码 1（无输出）

- 现象：任务 1~2 秒内失败，错误只有「Hermes CLI 退出码 1」，Hermes 日志无新增；`hermes --version` 也立即退出 1。
- 根因：设备代理被启动在受限沙箱（如 DSH workspace-write）里，子进程无法访问 `%LOCALAPPDATA%\hermes`（state.db/auth/日志），Hermes 启动即退出。
- 处理：在**普通用户会话**里重启整套服务：双击 `worker-workspace\restart-butler.cmd`，或运行
  `powershell -NoProfile -ExecutionPolicy Bypass -File "<仓库>\worker-workspace\start-workers.ps1" -Restart`。
  启动器会先做沙箱自检（不通过则拒绝启动并写入 `worker-workspace/logs/launcher.warnings.log`），再拉起重启后的 Hub/代理。
- 代理启动时若检测到 `HERMES_HOME` 不可写，也会在日志里打印同样的告警，`cli-worker` 的错误信息会附带可读原因。

---

## 7. 汇报格式（完成后发给用户）

```text
工作机配置完成
- 设备名：<DEVICE_NAME>
- deviceId：dev_...
- 角色/执行器：cli|comfyui|mika|ollama|http
- Hub：<HUB_URL>
- 能力：models=... / profiles=... / gateways=... / skills=...
- 配置：device-agent/configs/worker.json
- 状态文件：device-agent/.state/worker/
- 启动方式：前台已验证 / 已设置自启
- 验证：日志已连接 / API 显示 online / 测试任务 completed
- 未完成/需要用户操作：<如有>
```

---

## 8. 完成标准

- [ ] `HUB_URL` 的 `/api/health` 返回 ok；
- [ ] `worker.json` 通过 `normalizeManifest` 校验（errors 为空）；
- [ ] 代理日志显示注册成功并保持心跳；
- 设备心跳默认 30s（intervalMs，可用 --interval 或配置文件覆盖；Hub 在注册/心跳响应里下发的 heartbeatIntervalMs 会覆盖本地默认，控制台「设置 → 设备心跳」调 5–300s）；离线判定 TTL 默认=心跳间隔×3，所以 30s 心跳下设备约 90s 无心跳才判离线。
- [ ] 母机 `/api/devices` 显示设备在线且能力正确；
- [ ] 至少一条测试任务完成；
- [ ] 需要时已设置开机自启；
- [ ] 没有把 `hub/data`、`.state/`、API Key、加入码写入仓库或日志。

---

## 9. 不要做的事

- 不要让工作机暴露入站端口给 Hub；Hub 只通过工作机主动发起的连接通信；
- 不要把 `JOIN_CODE`、管理员令牌、模型 API Key 写进 README、截图或提交到 Git；
- 不要默认打开 `allowShell` 或 Hermes `--yolo`；需要时由用户明确同意；
- 不要用 `simulate` 冒充真实执行器做验收；
- 不要在未确认 ComfyUI 工作流节点 ID 的情况下直接发图任务。

---

## 10. 工作机直推 GitHub（由主电脑发放凭据）

工作机（如 Peasant / G.Designer）不需要手工配置 GitHub 凭据：

1. 主电脑（Hub 所在机器）在 `super-butler/.env` 里配置 `BUTLER_GITHUB_TOKEN=<GitHub token>`（`BUTLER_GITHUB_LOGIN` 可选，默认 `x-access-token`）。`.env` 已被 `.gitignore` 忽略，token 不会进仓库。
2. 设备代理启动并连上 Hub 后，会自动 `GET /api/devices/:id/github-credential`（只允许该设备自己的设备令牌或管理员令牌读取），把凭据注入本进程派生的 git 子进程环境（`GIT_CONFIG_COUNT` + `http.extraheader`），因此该机上任何 `git clone/push` 都能直接认证。
3. 凭据只在内存环境变量里，不落盘、不进任务文本、不进日志；主电脑未配置时设备代理会记一条「本机暂不能直推仓库」，不影响其它任务。

可用管理员令牌自查：`GET /api/devices/<设备id>/github-credential` 返回 `login/token` 即配置成功（不要把返回内容贴到任何地方）。

---

## 11. 新项目仓库策略

- 每个新项目开一个独立仓库，不要混进 `dsh-superagent-battlestar` 等现有仓库；
- 用户没有明确说「公开」时，新建仓库一律用私有（GitHub 新建仓库默认 private），需要公开再单独确认；
- 仓库迁移时先在新仓库提交可追溯的版本，再从旧仓库移除相关内容，避免两边同时改动。

---

## 12. 复制给 AI 的启动提示

```text
读取本仓库的 docs/WORKER-SETUP.md，把本机配置成BattleStar的「工作机」并自动注册到母机。
母机：http://<HUB_IP>:7317
加入码：<JOIN_CODE>
角色：cli（或 comfyui / mika / ollama / http）
设备名：<DEVICE_NAME>
可选管理员令牌（仅用于验证）：<ADMIN_TOKEN 或留空>
按文件里的步骤执行，完成后按第 7 节格式汇报。
```
