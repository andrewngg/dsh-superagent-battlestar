# BattleStar · 架构设计

> BattleStar 把「一个管家 + 多台家里的 AI 设备」组织成一个可观测、可指挥的私有集群。
> 设计概念参考 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（目标—授权—执行—回报），
> 手机端交互参考 [dsh-Go](https://github.com/ccch1mneyyy/dsh-Go)（掌上查看与控制）。

## 1. 设计目标

1. **设备即能力**：每台设备接入时申报自己有什么模型（models）、哪些 DSH profile、哪些 gateway、哪些 skills、多少并发与资源。
2. **管家即编排**：用户只写一句自然语言指令；管家根据能力、在线状态、负载与优先级选择设备，并解释“为什么选它”。
3. **状态透明**：在线/离线、空闲/忙碌、负载、心跳时间、任务队列在桌面与手机上实时可见。
4. **手机可指挥**：Android APK 通过家庭内网直连 Hub，看设备、发指令、看进度、取消/重试。
5. **零依赖、可自托管**：Hub 与设备代理都是 Node.js 单进程、零 npm 依赖；数据落本地 JSON；一条命令起 demo。

## 2. 总体架构

```mermaid
flowchart LR
  subgraph Phone["手机 / 平板"]
    APK["BattleStar APK<br/>WebView + JS Bridge"]
    WEB["移动 Web / PWA<br/>/m?token=..."]
  end

  subgraph HubBox["常开设备（NAS / 小主机 / 旧笔记本）"]
    HUB["Hub 中枢<br/>Node.js 零依赖"]
    STORE[("state.json<br/>设备·任务·令牌")]
    CONSOLE["桌面控制台<br/>/ ?token=..."]
    HUB --- STORE
    HUB --- CONSOLE
  end

  subgraph Home["家庭内网设备"]
    D1["书房工作站<br/>DSH · deepseek-chat<br/>office skills"]
    D2["客厅媒体中心<br/>Ollama · qwen2.5<br/>home skills"]
    D3["旧笔记本 / 手机<br/>DSH · 轻量任务"]
  end

  APK -- "REST + SSE" --> HUB
  WEB -- "REST + SSE" --> HUB
  HUB -- "注册 / 心跳 / 长轮询 / 结果" --> D1
  HUB -- "注册 / 心跳 / 长轮询 / 结果" --> D2
  HUB -- "注册 / 心跳 / 长轮询 / 结果" --> D3
```

### 组件职责

| 组件 | 路径 | 职责 |
| --- | --- | --- |
| **Hub 中枢** | `hub/` | 设备注册表、能力清单、TTL 在线检测、任务队列与路由、SSE 事件流、Web 控制台、本地持久化 |
| **共享协议** | `shared/protocol.js` | manifest 规范化、需求匹配、评分、ID/限制常量（Hub 与设备代理共用，保证语义一致） |
| **设备代理** | `device-agent/` | 能力探测（DSH/Ollama/配置覆盖）、注册与心跳、命令领取、可插拔执行器、回报进度与结果 |
| **Web/手机控制台** | `hub/web/` | 设备状态、能力 chips、指令编排、任务时间线、SSE 实时刷新；响应式适配手机 |
| **Android APK** | `android/`、`dist/` | 原生 WebView 壳 + 首次连接配置 + JS Bridge，加载 Hub 的 `/m` |
| **演示与验收** | `scripts/` | 一键 demo（3 台模拟设备）、端到端 smoke test、截图 |

## 3. 关键流程

### 3.1 设备接入与能力申报

```mermaid
sequenceDiagram
  participant A as Device Agent
  participant H as Hub
  A->>A: 探测 DSH profiles / models / gateways / skills / Ollama
  A->>H: POST /api/devices/register (X-Butler-Join-Code, manifest)
  H->>H: 规范化 manifest、分配 deviceId/deviceToken
  H-->>A: { deviceId, deviceToken, heartbeatIntervalMs, ttlSec }
  A->>A: 保存 ~/.super-butler/<device>.json
  loop 每 10s
    A->>H: POST /api/devices/:id/heartbeat {status, load, metrics}
    H-->>A: { commands: [...] }
  end
  A->>H: GET /api/devices/:id/commands?waitMs=25000（空闲长轮询）
```

能力清单是**可更新的**：设备热插拔模型、重启 DSH、装上新的 skill 后，调用 `POST /api/devices/:id/manifest` 即可，Hub 会立即用新能力重试排队中的任务。

### 3.2 在线 / 离线检测

- 心跳间隔默认 30s，可在控制台「设置 → 设备心跳」调 5–300s（`heartbeatIntervalMs`；启动参数 `--heartbeat-interval-ms <毫秒>` 或环境变量 `BUTLER_HEARTBEAT_INTERVAL_MS` 可覆盖）；离线判定 TTL = `max(ttlMs, 心跳间隔×3)`（默认 30s×3=90s），显式传 `--ttl-ms` 时按显式值。
- Hub 为每个设备维护 `lastSeenAt`；超过 TTL 标记 `online:false` 并广播 `device.offline`，同时把该设备 `assigned/running` 的任务重新编排（`maxAttempts` 内）或标记失败。
- 设备重启后凭本地 `deviceId + deviceToken` 恢复注册，不重复占号；Hub 立即广播 `device.online`。
- “在线但忙碌”不会被误判离线：心跳里的 `status` 与 `load` 单独展示。

### 3.3 任务路由

```mermaid
flowchart TD
  T[用户指令] --> R[规范化 requirements<br/>model / skills / profile / gateway / tags / deviceId]
  R --> F{过滤设备}
  F -->|离线 / 禁用 / 满载 / 缺能力| X[excluded + 原因]
  F -->|候选| S[评分]
  S --> |100 - 20×负载率 + 指定设备 15 + 能力标签 5 + 新鲜度 3| P[最高分]
  P --> A[下发 run_task 命令<br/>assigned]
  A --> ACK{设备 ack?}
  ACK -->|30s 超时| F
  ACK -->|是| RUN[running + 进度]
  RUN --> RES{result}
  RES -->|ok| DONE[completed]
  RES -->|失败| FAIL[failed]
  RES -->|超时| TO[timeout]
  F -->|无候选| Q[queued，记录原因]
  Q -. 设备上线 / 能力变化 .-> F
```

评分公式（实现见 `shared/protocol.js#scoreDevice`）：

```
score = 100
      - 20 × (running / max)
      + 15  若显式指定 deviceId
      + 5   若 model.strengths 命中 requirements.hint
      + 3…1 按心跳新鲜度递减
```

每次路由都写入 `task.route = { reason, candidates[], excluded[] }`，手机和控制台会直接展示，方便排查“为什么没派给我的设备”。

#### 3.3.0 指令点名设备（确定性）

用户经常在指令里直接写「用 mika 工作机」「交给手机跑」。Hub 在 `createTask` 路由前用 `hub/lib/device-mention.js#resolveDeviceMention` 识别这类点名，命中后把 `requirements.deviceId` 改成该设备并写一条 `routing` 事件（「指令点名「Mika」→ 锁定 Mika手机」），因此：

- 指令点名的优先级高于 Web 输入框的下拉选择器，也高于跟进任务继承的 `requirements.deviceId`：`createFollowUp` 命中点名时不再继承源任务的设备/模型/技能硬约束，只带本步骤显式需求 + 项目上下文；
- 别名来自设备 `id`、昵称、名称及名称片段（按 `· / | （）` 等切分）、tags，且必须唯一映射到一台设备；只有一台 Android 设备时「手机」「安卓」可用。别名同时指向多台设备时不自动派发（保守回退选择器）；
- 只认有路由语境的点名（前面是「用/交给/改用/让…」或后面是「工作机/电脑/上…」），并跳过「不要用/别用/不用」等否定语境：「mika 的简历核对一下」这种普通提及不会改路由；
- 点名设备离线/禁用时任务保持 `queued`，`route.reason` 与事件写明「指定设备「Mika手机」离线，已排队等待上线」，上线后自动派发；
- 计划子任务已由父任务/规划器定好设备时不做二次点名覆盖，避免子任务文案里的「在另一台机器上…」把用户显式指定的设备冲掉。

长期目标还可以设置「固定工作机」（`goal.deviceId`，见 3.6）：归属该目标的任务在 `createTask` 里最后统一改写到目标设备，因此优先级最高——**长期目标固定工作机 > 指令点名 > 用户显式 deviceId > 其它路由依据**；改派会写一条 `goal-device` 事件，任务照常受设备并发/离线排队约束。

#### 3.3.0.1 主机感知守卫：电脑侧指令不派给手机

大脑曾把「执行 `python applier.py --help`」「`adb devices`」这类电脑侧任务派给 Mika 手机（`requirements.deviceId` 也指向手机），任务必然失败。`createTask` 现在在路由前用 `hub/lib/instruction-host.js` 做最后一道保底判定：命中 Windows 路径、adb 命令、python/py 脚本、PowerShell/cmd、node 脚本、`.exe/.ps1/.bat/.cmd`、「母机上执行」类措辞时：

- 若任务当前 `deviceId` 为空或指向手机（Android/iOS/HarmonyOS），改派 `_primaryPcDeviceId()`（主设备 → tags 含「本机」→ 在线非手机 → 任意非手机），并写 `host-guard` 事件（「指令含电脑侧操作（python 命令），不能派给手机「Mika手机」→ 改派母机「主工作机」执行」）；
- 长期目标固定工作机是手机时，电脑侧步骤不锁手机：`goal-device` 不强制改写，`host-guard` 事件注明「不适用于电脑侧步骤」；
- 没有可用电脑设备时写警告事件，任务可能继续排队等设备；
- 手机侧指令（打开 App、点按钮、读手机通知、确认手机文件）不受影响。

它解决的是「母机先执行 adb 修复/脚本准备，再把手机操作指令发给 Mika」这类分步编排被单条混合指令绕过的问题；提示词侧也要求大脑按主机拆分 `create_task`，不要把电脑命令和手机操作混进同一条指令。

#### 3.3.1 路由提示：本地文件预检（A）+ 规划器设备指派（C）

路由评分只认识 `requirements`，不认识“这条指令要改的文件在哪台机器上”。A+C 在路由之前补上这层理解，并把依据写进可审计字段 `task.routingAdvice`：

**A. 本地文件预检（确定性，默认开启）**：任务创建时若用户没有显式指定设备，Hub 扫描指令里出现的本地文件/路径（`hub/lib/preflight.js`：Windows/UNC 绝对路径、带分隔符的相对路径、扩展名白名单的裸文件名；先剔除 URL 与邮箱），在 Hub 宿主的当前工作目录、仓库根、`Downloads`、`Documents`、`Desktop`、用户 home 下查找（默认深度 3、索引预算 150ms、总预算 250ms）。
命中即把 `requirements.deviceId` 固定到「本机」设备（优先 `BUTLER_LOCAL_DEVICE_ID`，否则 tags 含「本机」的设备，否则名称含主机名者），并把依据写入 `task.routingAdvice.preflight`、`task.route.reason` 前缀（「本地文件预检：…」）、任务事件与任务记录的「## 路由提示」章节。显式 `deviceId` 优先，不被覆盖；`createTask`/`createPlanTask` 的自动重试与 follow-up 同样继承/重算该提示。关闭方式：Hub 选项 `preflight:false` 或环境变量 `BUTLER_PREFLIGHT=0`。

**C. 设备感知的 Agnes 规划器指派**：长任务拆分时，Hub 把未禁用设备清单（id/名称/平台/tags/是否本机/skills/models，`deviceInventory()`）传给 planner；子任务可额外返回可选 `deviceId`、`tags`。Hub 负责校验：`deviceId` 必须存在于注册设备且未禁用，`tags` 必须至少存在于一台设备，非法值丢弃并回退自动路由。优先级为：长期目标固定工作机 > 指令点名设备 > 用户显式 `deviceId` > 子任务指令自身命中的本地文件预检 > 规划器指派 > 父任务预检 pin > 自动路由；规划器指派还必须满足用户的其他要求（model/skills/tags），不满足则忽略。规划器指派写入子任务 `routingAdvice.planner` 与 `route.reason` 前缀（「Agnes 指派：…」）。

**审计与持久化**：`task.routingAdvice = { preflight?, planner? }` 会随任务一起写入 `state.json` 并在重启后恢复，同时展示在任务记录中，因此“为什么派到这台机器”在控制台、手机和 Markdown 记录里都可追溯。

**D. 执行计划（并行组 / 依赖 / 卡点）**：规划器在拆分时还要判断“哪些子任务能同时做、哪些必须按顺序、卡住了怎么办”，并把结论放进 `execution = { strategy: "parallel" | "sequential" | "mixed", groups: [{ name, mode, subtaskIndexes }], blockerPolicy: "stop-and-ask" | "continue" }`；每个子任务可带 `dependsOn`（只允许指向更早的序号，Hub 校验并去环）与 `parallelGroup`。Hub 把它落到父任务的 `plan`（strategy/blockerPolicy/groups）和子任务的 `planStep / planGroup / planDependsOn / planDependsOnTaskIds`，并在路由前加一道依赖闸门（`_planDependencyGate`）：

- 依赖还没完成：子任务保持 `queued`，`route.reason` 显示「等待前置子任务：第 N 步…」，不会提前占用设备。
- 前序子任务失败/超时/取消：依赖它的子任务显示「卡点：…等待确认（重试该子任务或取消本计划）」，父任务 `progress.blocked = true` 并追加 `blocked` 事件，控制台/手机显示「卡点」标记。
- 默认 `blockerPolicy = "stop-and-ask"`：卡住后不自动跳过，等用户决定；用户重试失败子任务、或回答等待中的问题后，`_updateParentTask → _advancePlan` 会自动放行后续依赖子任务。
- 取消某个子任务会级联取消依赖它的后续排队子任务，避免悬空依赖。
- 依赖子任务被回收站彻底清理（依赖 ID 已不存在）时不再永久卡住：闸门返回 `missingOnly`，任务记录一次「前置子任务已不存在（N 个），已忽略缺失依赖并继续」提示并正常派发；仍存在但未完成的依赖继续等待。

**排队与 Mika 单并发**：设备名额按“真实占用”计算（`assigned` / `running` / `waiting`，含已下发但尚未 ack 的任务），不是只看 `load.running`，避免单并发设备（如 Mika 手机 `limits.maxConcurrentTasks = 1`）在 ack 前被并行塞入多个任务。超出容量的任务保持 `queued`，每次任务结束、失败子任务重试、依赖满足都会触发 `_advancePlan` + `retryQueuedTasks` 重新派发。规划器 prompt 会收到每台设备的并发上限，并明确建议：需要 Mika 手机的子任务超过 2 个时用 `dependsOn` 串行排队。

**并发**：母机 `first-machine` 的 `limits.maxConcurrentTasks` 现为 4；超出容量的任务保持 `queued`，槽位释放后由 Hub 自动重派，拆分出的子任务不会因为一台机器满载就失败。

**队列治理**：排队任务不再无限堆积。① `queued` 超过 `queuedTtlMs`（默认 6h，`BUTLER_QUEUED_TTL_MS`，0=关闭）仍没有设备可派时，`_expireStaleQueuedTasks` 在每轮 `sweepOffline` 里把它标记 `failed`，`error` 与事件写明「排队超时（超过 Nh 没有可用设备）」和最后一次路由排除原因；被依赖闸门挡住（等前置子任务）的计划子任务不在此列。② `retryQueuedTasks` 带预算：非显式预算时每次最多派 `min(redispatchBudget, 空闲槽位)` 条（默认 2，`BUTLER_REDISPATCH_BUDGET`），避免某台设备上线/重启时把历史排队任务一次性灌满；自重启恢复只把 `running` 重新排队（`retryQueuedTasks('startup', 0)`），不在启动瞬间重派历史 `queued`。③ 自主大脑 `create_task` 增加同目标并发闸（该目标下已有在途任务 → 只允许 `retry_task`/`resume_thread` 推进）和去重升级（归一化空白/标点/大小写后前 60 字互相包含，或同目标字符二元组 Jaccard ≥ 0.6 即判 `duplicate`）。测试：`hub/test/queue-governance.test.js`。

**路由软化与队列健康（P1–P5）**：① `routeTask` 前先跑 `_softenRoutingRequirements(task)`：把 `requirements.tags` 里没有任何设备声明的标签从硬匹配项降级为 `requirements.hint`（`tags` 保留为空数组，不删除字段），并写一条 `warning` 事件「标签 X 没有设备支持，已降级为提示（不阻塞派发）」；这样大脑写入自造标签（如「反腐AI」「验证」）时任务仍能派给有对应 `project` 上下文的设备，而不会被永久卡在 `queued`。② 排队超过 `queueStuckMs`（默认 2h，0=关闭）时，`_oldestStuckQueuedTask` 让自主大脑本轮跳过 `create_task`，`skippedReason` 提示先 `update_task` 补需求或 `retry_task` 重派。③ 任务需求可改：`hub.updateTask(task, patch)` 支持未结束任务的 `requirements`/`priority`/`timeoutSec`，`PATCH/PUT /api/tasks/:id` 暴露给控制台与外部；排队任务改完立即 `routeTask`。大脑对应新增 `update_task` 动作（`BRAIN_ACTIONS` 中排在 `create_task` 之后），控制台排队任务行有「改需求」按钮。④ 补派排序按 `_effectivePriority(task)`：声明优先级 + 排队小时数（每小时 +1，封顶 +3），避免低优先级任务永远饿死。⑤ 同目标串行：`_goalActiveBlocker` 只对 `context.brain === true` 且有 `goalId` 的顶层任务生效，同目标已有在途任务时新任务保持 `queued`，`route.reason` 写「同目标串行：…（per-goal 并发 1）」；计划子任务与人工创建的任务不受影响。⑥ 动作命中率：自主大脑提示词注入最近 12 轮决策的 executed/skipped 统计与主要跳过原因，帮助它换做法而不是重复被拒的动作。测试：`hub/test/queue-governance.test.js`（13 项）与 `hub/test/auto-tags.test.js`。

**僵尸任务对账与长步骤看门狗（2026-12-12）**：① 设备在心跳里自报 `status=idle`、`load.running=0` 且 `taskIds` 不包含某任务时，Hub 的 `_reconcileLostDeviceTasks` 会把这个「已 ack 但设备已不在执行」的任务判为执行丢失：`startedAt` 超过 `taskLostGraceMs`（默认 90s，`BUTLER_TASK_LOST_GRACE_MS`）后按 `_retryStalledTask` 自动重排并释放槽位，而不是继续占着并发位直到 `maxRunSec` 超时（单并发设备会因此把新任务挤到别的主机）。老版本代理心跳不带 `taskIds` 时不做对账，避免误杀。② 本机 CLI 的无进度看门狗：任务预算 >10 分钟时阈值放大到 `max(配置值, 预算/4)`，上限 30 分钟，避免「安静下载 SDK / 构建 APK」被 5 分钟默认阈值误杀；短任务行为不变。③ 流水线步骤的时长档由步骤声明的 `timeoutSec` 推导：≥1800s 记 `long`（`maxRunSec` 7200），否则 `quick`，父任务的 600s 不再截短子步骤。④ 发版后用 `POST /api/devices/:id/restart-agent`（管理员）下发 `restart_agent`，设备代理重启加载 `device-agent/*` 新代码。测试：`hub/test/task-lost-reconcile.test.js`、`hub/test/device-restart-agent.test.js`、`device-agent/test/executors.test.js`。

#### 3.3.2 派发亲和：母机 / 项目 / 线程（`routing-affinity`）

路由评分只比较“当前谁更空/更新鲜”，不理解“这台机器有没有这个项目的上下文”。派发亲和在评分之前加一层软锁定，目标是把同一件事留在知道上下文的机器上：

- **优先级**：显式 `requirements.deviceId`（硬锁，只在指定设备评分）> `task.affinity.deviceId`（任务首次派发或重试沿用）> 同 `(threadId||id)` 线程上次执行的主机 > `requirements.project` 的项目亲和（成功完成后 `projectAffinity.set(project, deviceId)`，随 `state.routing.projectAffinity` 持久化，上限 200 条）> 母机（`settings.mainDeviceId`，为空时 `_localDevice()`：`BUTLER_LOCAL_DEVICE_ID` > tags 含「本机」> 名称含主机名）> 常规评分。
- **等待而不换机**：首选设备离线、或真实占用（assigned/running/waiting）达到 `limits.maxConcurrentTasks` 时，任务保持 `queued` 并写 `route.reason = "…亲和等待：<原因>"`，只在 reason 变化时广播/落盘；设备上线、槽位释放（`retryQueuedTasks`）后自动派回。设备不存在/禁用/缺能力才回退普通评分，并在 `route.reason` 注明「回退普通路由」。
- **计划子任务特例**：`parentTaskId` 非空的子任务若因线程亲和指向的设备离线/并发满，直接回退自动路由（并行子任务不能被单并发设备卡住）；显式 deviceId 与任务原主机不受影响。
- **失败语义**：`_finishTask(completed)` 记录项目亲和；任务内容层失败保留 `task.affinity`，手动重试回到原主机；`_dispatchFailure`（ack 超时/设备掉线，任务未真正执行）清空 `task.affinity` 并按 `_avoidDeviceIds` 重派，避免把“机器没跑起来”误判成“项目上下文不匹配”。
- **自动标签**：设备 manifest 的 `tags` 之外，Hub 按「该设备成功执行过哪些项目」推导 `autoTags`（项目名 + 项目别名；`deviceToJson` 下发、`_capabilitiesForMatch` 合并进路由匹配）；任务 `requirements.project` 出现过的标签写入 `state.routing.projectTags` 作为项目别名，大脑写错的项目标签因此能自动匹配；显式 `deviceId` 钉住的设备只缺标签时按无 tags 需求评分派发，缺 model/skills/profile/gateway 仍排除；测试 `hub/test/auto-tags.test.js`。
- **设置**：`PATCH /api/settings {mainDeviceId}`（空串=本机自动识别；非空必须已注册，未知返回 400「主设备不存在：…」），`state.json` 的 `routing = { projectAffinity, projectTags, mainDeviceId }`；同一接口还接受 `language` 与 `taskSoundEnabled`（APK 任务提示音开关，随 snapshot 下发）；控制台「设置 → 派发与母机」提供下拉选择、「设置 → 任务提示音」提供开关。
- **测试**：`hub/test/routing-affinity.test.js` 覆盖母机优先、线程/项目亲和（含重启恢复）、容量/离线等待、硬 deviceId、失败重试粘性、设置校验；`plan-devices.test.js` 覆盖子任务线程亲和回退。

#### 3.3.3 生图/生视频集中到媒体专机（`media-routing`，2026-12-14）

任务里出现「即梦 / 可灵 / ComfyUI / 文生图 / 图生视频 / text-to-video」等媒体生成意图时，即使指令写了「在本机 …」（`device-mention` 会把泛称「本机」当成点名锁到母机），也统一改派到媒体专机，避免把 GPU 生图任务压到母机的 CPU 上跑：

- **挑选顺序**：`settings.mediaDeviceId`（显式指定）> 按标签自动挑（`ComfyUI` 权重 6、「视频生成 / 生图 / GPU」5 / 3，排除 Android/iOS，在线优先，分数 ≥5）；挑不到就保持原路由，不硬塞。
- **只让位给具体点名**：指令点名某一台具体设备（如「在 Workforce 工作机生图」）时不覆盖；点名的是「本机 / 这台电脑」这类泛称、或没有点名时，媒体意图优先。
- **实现**：`hub/lib/media-routing.js`（`isMediaGenerationInstruction` / `isGenericDeviceAlias` / `pickMediaDevice`）；`createTask` 在目标固定之后、host-guard 之前落地，写 `media-route` 事件（「生图/生视频任务改派媒体专机「Peasant」（系统设置指定）」/「（按 ComfyUI/GPU 标签挑选）」），`internal.ignoreMediaRouting` 可跳过（拆分/咨询等内部任务）。
- **设置**：`PATCH /api/settings {mediaDeviceId}`（空串=自动挑选；非空必须已注册，未知返回 400「媒体专机不存在：…」），控制台「设置 → 派发与母机 → 媒体专机」提供下拉；`state.json` 的 `settings.mediaDeviceId` 持久化。
- **测试**：`hub/test/media-routing.test.js` 覆盖意图/泛称识别、专机挑选（忽略手机与普通电脑）、「本机生图」改派、点名尊重、设置校验与生效。


### 3.4 命令与执行

- Hub 不执行任何用户代码；它只把 `run_task` 命令交给设备代理。
- 设备代理收到命令后先 `ack`（assigned→running），再交给执行器，定期 `progress`（执行期间额外发 `keepalive` 续期超时窗口），最终 `result`。
- 执行器可插拔：`simulate`（演示）、`cli`（本机 Hermes / OpenCode / shell）、`dsh-cli`（命令模板调用 DSH）、`shell`、`http`（设备本地服务）、`ollama`。
- 本机 CLI 的实时步骤：`cli` 执行器默认用 `hermes chat -q "<指令>" --format stream-json` 执行，逐行解析 `tool_use` / `tool_result` 事件，把「正在执行：工具」「子任务：…」「执行步骤：…」写入临时进度文件；设备代理每 500ms 轮询并转成 `progress` 上报（不占用子进程管道，Windows 沙箱安全）。任务卡片显示最新步骤，详情抽屉的事件时间线保留历史步骤；旧版 Hermes 不支持 `stream-json` 时自动回退 `-z` 一次性调用，只有粗粒度进度。
- 本机 CLI 卡死治理（A+B）：执行前「正在执行本机 CLI」进度用 `force` 绕过 800ms 节流，OpenCode 的 `--format json` JSONL 输出增量解析为步骤进度，执行期间每 15s 至少一次「执行中（已 Xs）」心跳（心跳不更新“真实进度”时间）；连续 `stallTimeoutMs`（默认 5 分钟）无真实进度则 watchdog 终止子进程并回报 `stalled`，失败文案带「本机 CLI 硬上限」建议拆分；CLI 超时取 `max(cli.timeoutMs, task.timeoutSec)`（5 秒–1 小时），Hub 即使收到 keepalive 也在 `max(30 分钟, timeoutSec×6)` 后按超时处理；设备上报 `stalled/无进度/执行超时` 类失败时，Hub 在 `maxAttempts` 内自动重排一次并保留 `task.affinity`（普通内容错误不自动重排）。控制台任务详情新增执行器/后端/模型与「已运行」时长，超时失败追加拆分建议；自主大脑提示词要求把「多仓库/发布/部署/迁移/全量验证」类工作拆成 2–3 个 15 分钟内可完成的任务。实现细节：cli-worker 的心跳进度行带 `silent:true`（`@@BUTLER_PROGRESS@@ {…,"silent":true}`），`executors` 的进度文件 tailer 把 `silent` 透传给 `progress()`，`silent` 行不刷新 `lastProgressAt`——否则 OpenCode 的 bash 工具被常驻服务（如 `Start-Process python mys/serve.py`）挂住时，心跳会永久续命、watchdog 与 Hub 静默超时全部失效，只能干等 900s 硬上限；此外 `cli` 执行器在指令末尾追加【运行约束】（禁止起常驻服务/后台服务器，确需后台进程必须真正分离并立即返回），从源头降低挂死概率。
- 设备端限制并发（`limits.maxConcurrentTasks`）；Hub 的单任务超时按“最后一次设备活动”计时（keepalive 续期），设备失联/卡死才超时，实际时长由执行器 `timeoutMs` 约束；超时后设备主动回报失败，Hub 可按需重试或改派。
- ADB 授权守则（2026-12-10 起）：母机（Mainframe，`dev_ab12cd34`）上的 `cli` 任务是唯一能直接跑 `adb` 的执行路径，手机必须在母机上批准过一次 USB 调试 RSA 授权（`adb devices` 显示 `device`）。未授权时 `adb install` 会一直挂到 `stallTimeoutMs`（300s）被判 stalled——`task_uhj6nbnr / task_35978s2o / task_t0c0cew2` 三连失败都是这个原因。防护：① `cli-worker.baseEnv()` 自动把 `%LOCALAPPDATA%\Android\platform-tools`（或 `ADB_HOME / ANDROID_HOME / ANDROID_SDK_ROOT` 下的 platform-tools）补进子进程 `PATH`，任务里直接写 `adb` 即可；② 指令里出现 `adb` 时 `withRuntimeGuard()` 追加【ADB 授权守则】：先 `adb devices` 确认是 `device`，看到 `unauthorized` 立刻停止并提示「手机未授权 USB 调试：请在手机上点『允许』后重新发任务」，禁止反复 `adb install` 把任务拖到超时。
- 重试任务的排队寿命：`task.queuedAt` 在创建和手动 `POST /api/tasks/:id/retry` 时写入/重置，`_expireStaleQueuedTasks` 用它（而不是 `createdAt`）计算 `queuedTtlMs`；否则几天前的老任务一重试就会被立刻判「排队超时」（`task_0p8ioupl` 事故）。
- 需要人工登录/扫码的网页任务：本机 `cli` 执行器走 Hermes，`browser_exec` 的无头/有头与登录态复用只由 `%LOCALAPPDATA%\hermes\config.yaml` 的 `browser:` 段决定（`browser/session_cloud.py` 只读配置：`headed` → 是否 `--headless=new`，`user_data_dir` → 是否复用固定 profile，缺省每会话新 profile 不会保留登录）。`task_hpc6t4pv` 就是 `headed` 未开、窗口不可见、二维码无人能扫，空转后被取消。现已补齐三层：
  ① **配置补丁脚本** `node scripts/patch-hermes-browser-config.js`：幂等地把 `browser.headed` 置 true、补 `browser.user_data_dir`（默认 `~/.hermes/browser-profile`，`HERMES_CONFIG` / `HERMES_BROWSER_PROFILE` 可覆盖），改前备份 `config.yaml.bak-<时间戳>`，支持 `--dry-run`；主工作机的 Hermes 配置是仓库外文件，由任务/代理执行该脚本（见 `hub/test/hermes-browser-config.test.js`）。
  ② **登录/扫码守则**（`cli-worker.withRuntimeGuard()`）：指令命中 登录/扫码/二维码/验证码/whatsapp/oauth/sign-in/log-in 时追加条件式守则——可见（有头）就置前窗口、提示主人扫码、每 20–30 秒 `page_info`/截图确认、最多等 15 分钟、登录后继续；不可见（无头）就停止并提示主人用控制台「设备详情 → 在设备上打开可见浏览器」或先开 `browser.headed`；两种情况都禁止 try/except 循环重开页面。
  ③ **在设备上打开可见浏览器**（兜底）：控制台设备详情「网络与网页服务」下方的管理员接口 `POST /api/devices/:id/open-url {url}` → Hub 下发 `open_url` 命令 → 设备代理用系统默认浏览器打开（Windows `rundll32 url.dll,FileProtocolHandler`，macOS `open`，Linux `xdg-open`），只有 Windows/macOS/Linux 在线设备可用；网址仅接受 http/https、≤2000 字符。2026-12-10 实测：配置补丁 + 强制 `requirements.profile=hermes`（指令含 `.js`/`node` 会被 `CODE_RE` 判成代码任务走 OpenCode）后，`task_tq9ni51d` 在母机弹出 Chrome 窗口、复用 profile 里已登录的 WhatsApp Web，未再要求扫码。
- 自动重试：运行超时在 `maxAttempts` 内由 Hub 自动重新排队（先下发 `cancel_task`），不需要人工点「重试」。
- 系统自重启：`POST /api/system/restart`（或控制台「设置 → 系统维护 → 重启整套系统」）先给在线设备下发 `restart_agent`，各代理拉起新进程后优雅退出，随后 Hub 自身 re-exec；自重启恢复时运行中的任务自动重新排队，不占用重试次数。
- 任务执行记录（backtrace）：Hub 每次任务变更都会落一份 Markdown 到 `BUTLER_RECORD_DIR`（默认 `<仓库>/task-records/`，gitignored），含指令/输出/事件时间线（带事件间隔）/耗时分解/路由/相关日志，并维护 `index.md` 总索引；关闭/自重启前强制落盘，也可用 `scripts/export-task-records.js` 离线补导。
- 控制台：顶栏「执行记录」抽屉通过 `GET /api/records` / `/api/records/:id` 浏览 Markdown（搜索、状态筛选、复制、下载、父子任务互跳）；设置页「系统默认语言」写入 `hub/data/settings.json`（默认 zh-CN，可切 en），前端 `assets/i18n.js` 负责界面本地化（任务数据保持原文）。

### 3.5 手机端

- APK 启动：首次进入配置页（Hub 地址 + 管理员令牌）→ 保存到 SharedPreferences → WebView 加载 `<hub>/m?token=...`。
- 之后每次启动自动直连；加载失败显示本地错误页，可重试或改配置。
- 页面通过 SSE 接收增量事件，断线自动重连；无法建立 SSE 时降级为 5 秒轮询快照。
- 手机与 Hub 必须处于同一内网（或通过 WireGuard/Tailscale 等组网）；不建议把 7317 端口直接暴露公网。

### 3.6 长期目标（Goals）

```mermaid
flowchart TD
  G[目标 active + schedule] -->|Hub 每 30s 扫描| D{nextCheckAt 到点?}
  D -->|否| W[等待]
  D -->|是| A[createTask: goalId + 进度/风险/建议指令<br/>自主运行，无需批准]
  T[createTask: goalId + 进度/风险/建议指令] --> H[普通路由与执行]
  A --> H
  H --> F[任务结束]
  F --> S[回写 lastSummary/checks<br/>重排 nextCheckAt]
  S --> G
  U[用户立即跟进 check] --> T
  U2[暂停/恢复/停止] --> G
  SK[跳过下一次 skip<br/>nextCheckAt +1 周期<br/>清空旧版 pendingApproval] --> G
  GD[追加指导指令 guidance<br/>注入下一次跟进] --> T
  PZ[暂停到指定时间 pausedUntil] --> R[Hub tick 到点自动恢复 active<br/>重排 nextCheckAt] --> G
```

- 目标到点自主运行：调度器到点直接创建跟进任务，不再生成 `pendingApproval`、不再等待用户批准；只有决策性事项（大脑提问、任务提问、需要授权的自主动作）才进入收件箱。旧版遗留的 `pendingApproval` 会在重启或到点时被清理。`POST /api/goals/:id/check` 仍可手动立即跟进。
- 「暂停止」：`skip` 保持 `active`，把 `nextCheckAt` 推进一个计划周期并清空旧版待确认提案；`pausedUntil` 记录暂停截止时间，调度器每个 tick 先调用 `_resumeExpiredGoalPauses` 把到点目标恢复为 `active` 并按计划重排（暂停期间不自动派发，手动 `check` 仍可用）；`paused` 且 `pausedUntil=null` 表示一直暂停，等手动恢复。最长暂停 366 天。
- 「恢复自动跟进」：`paused` 或 `stopped` 的目标都可恢复——`updateGoal` 在 `status=active` 分支清空 `stoppedAt/pausedUntil`、从当前时间重排 `nextCheckAt`、清空旧版 `pendingApproval`；`completed` 的「重新激活」共用该分支。
- 「新的指导指令」：`POST /api/goals/:id/guidance` 把一条 ≤2000 字的指导追加到 `goal.guidance`（最多 20 条）；`buildGoalCheckInstruction` 每次构建跟进指令时注入最近 6 条（按时间顺序、越靠后越新），若仍有旧版 `pendingApproval` 会同步重建其 `instruction`。
- 「固定工作机（硬性指向）」：目标可带 `deviceId`（`POST/PATCH /api/goals`，必须是已注册设备，否则 400；`null` 清除）。设置后：① 跟进任务的 `requirements.deviceId` 锁定该设备，指令里写明「固定工作机（硬性规矩）：<名称>（id）——本次跟进必须在该设备上执行」；② 任何 `createTask` 里带 `goalId` 的任务（含大脑为该目标创建的任务）在路由前被强制改写到该设备，并写一条 `goal-device` 事件；③ 大脑提示词在目标行显示固定工作机并要求 `create_task` 带上它。计划子任务只带 `context.goalId`，不强制重写，保留规划器按步骤分派的能力。设备离线时任务排队等待上线，不会被静默改派。
- 目标不是新任务类型：每次跟进就是一条普通任务，通过 `task.goalId` 关联，复用路由/并发/重试/记录全套机制；优先级手动 7、定时 4。
- 调度由 Hub 内置定时器完成（`BUTLER_GOAL_TICK_MS`，默认 30000ms），无需外部 cron；Hub 停机期间错过的检查不补跑，恢复后按计划排下一次。
- 同一个目标同时只允许一条跟进任务（`runningTaskId` 防重），避免目标检查自我叠加。
- 目标持久化在 `state.json` 的 `goals` 字段；任务结束回调 `_goalTaskFinished` 写入 `checks`（最多 20 条）与 `lastSummary`，并通过 SSE `goal.updated` 实时推给控制台。
- 目标进度条：新建/编辑目标可填「拆分步骤」（多行文本，一行一步，最多 12 步、每步 ≤80 字），控制台卡片显示分段进度条与「第 k/N 步」；目标详情新增「拆分步骤」区，逐项勾选后 `PATCH /api/goals/:id {stages}` 整体回传。`_goalJson` 在 `goalToJson` 上附带 `progress`（拆分步骤 → 子目标达成数 → 关联计划完成数依次回退，`none` 表示不显示）；循环目标额外显示「已跟进 N 次」+ 下次执行时间（`checks.length`）。步骤只由主人手动勾选，跟进任务提示词只读注入勾选状态。
- 任务关联：`POST /api/goals/:id/link` / `POST /api/goals/:id/unlink` 维护双向关联（`task.goalId` ↔ `goal.taskIds`，各最多 50 条）；关联执行中任务会占位 `goal.runningTaskId`，取消关联时清空该占位并同步解除计划子任务的 `context.goalId`。`GET /api/goals/:id` 返回 `{goal,tasks,linkedStats,hubTime}`，其中 `tasks` 只列顶层任务（计划子任务折叠进 `childProgress`），`linkedStats` 实时汇总 `{total,running,completed,failed,waiting,planTotal,planCompleted}`。
- 关联计划：计划父任务关联目标时，子任务同步写入 `context.goalId`（子任务本身不带 `goalId`，仍以继承父任务目标为准）；通过 `POST /api/tasks {goalId}` 创建普通/计划任务，或对已关联任务「继续此任务」创建跟进任务，新任务都会自动继承并登记到目标 `taskIds`。
- 回写去重：`_goalTaskFinished` 按 `taskId` 去重 `checks`（同一条任务的失败→重试→成功只保留一条并更新状态）；计划父任务无输出时用子任务进度生成合成摘要（`计划「…」共 N 步：完成 X，失败 Y（失败步骤：…）`），并仅在「没有其他关联任务在执行」时清空 `runningTaskId/pendingApproval`。
- 每晚总结（Nightly Review）：Hub 每天本地时间 `nightlyReviewTime`（默认 22:00，可用构造参数、`BUTLER_NIGHTLY_REVIEW_TIME` 或 `BUTLER_NIGHTLY_REVIEW=0` 控制）创建一条普通任务，汇总所有目标、最近 24 小时任务与子任务进度，输出 Markdown：目标进度 / 任务复盘 / 明天工作方向 / 需要确认事项 / 目标下一步细节；状态与全文保存在 `state.json` 的 `nightlyReview` 字段，控制台通过 `nightly.review.updated` 实时展示，也可用 `POST /api/nightly-review/run` 手动强制生成。

### 3.7 提醒（Reminders）

- 提醒是「到点通知」的纯数据：`{title, note, dueAt, repeat, notifyStyle, enabled}` 保存在 `state.json` 的 `reminders` 字段；Hub 负责 CRUD、排序与 SSE 广播，**不做轮询、不发通知**。
- 通知只在 Android APK：
  - 页面加载/增删改/启停后，Web 控制台通过 JS Bridge `ButlerBridge.syncReminders(json)` 把提醒列表交给原生 `ReminderScheduler`；
  - `ReminderScheduler` 用 `AlarmManager` 排程（Android 12+ 有 `SCHEDULE_EXACT_ALARM` 时 `setExactAndAllowWhileIdle`，否则回退 `setAndAllowWhileIdle`）；到点 `ReminderReceiver` 按每条提醒的 `notifyStyle` 选择通知渠道：`gentle` → `butler_reminders`（普通系统提示音），`alarm` → `butler_reminders_alarm`（`AudioAttributes.USAGE_ALARM` 闹钟音 + 长震动 + `CATEGORY_ALARM`）；通知 id 从 7500 起，避开任务通知 7300/常驻通知 7400；
  - Receiver 本地推进重复提醒（daily +1d / weekly +7d，none 置为停用），然后 `POST /api/reminders/:id/fire` 回写 Hub；失败静默，等下次快照/页面同步校正；
  - App 被系统杀死或重启不影响已排闹钟；`BOOT_COMPLETED` / `MY_PACKAGE_REPLACED` 后 `BootReceiver` 从 SharedPreferences 缓存重排；
  - 前台服务每 5s 轮询 `/api/snapshot` 时也会同步 `reminders`，作为后台兜底。
- 浏览器只管理、不弹通知；控制台提醒页展示提示条说明这一点。多台手机各自排程，回写以 Hub 为准（同一提醒会在多台手机上同时响）。

### 3.8 自主大脑（Brain）

- 模块 `hub/lib/brain.js` + Hub 内置定时器：`brainTickMs`（默认 30s）检查是否到点，`brain.intervalSec`（默认 180s）是模型思考间隔；两者互不代替，思考间隔可在 60–3600s 之间调整。
- 每次思考读取当前快照（长期目标、可行动任务 + 最近完成、最近 3 条决策、待确认提案、设备负载），要求模型输出严格 JSON：`{assessment, summary, actions:[{action,taskId?,goalId?,instruction?,reason,confidence}]}`，无效/越界的动作会被归一化或丢弃。快照只喂 `assigned/running/waiting/queued/failed/timeout`（最多 24 条）与 24h 内最近完成（最多 8 条），`cancelled` 与已归档任务不进入；任务行带相对时间（完成/排队/更新 N 分钟前），最近 3 条决策带执行/跳过原因，避免模型重复无效动作。
- 动作白名单：`retry_task`（重试失败/超时/已取消任务，受 `maxAttempts` 限制）、`resume_thread`（对已结束任务开新线程继续）、`create_task`（新建普通任务，可选挂到目标）、`link_task`（把已有任务关联到目标）、`none`；大脑只能调用白名单动作，不执行设备命令或任意代码。
- 两种模式：`auto`（默认）自动执行动作，单轮最多 `maxActions` 个（默认 2，最多 3），置信度低于 `0.6` 的动作只记录为 `low-confidence` 不执行；`suggest` 只记录建议（`executed:false`），不改任务。
- 决策与错误持久化在 `state.json` 的 `brain` 字段，`decisions` 保留最近 30 条（触发方式 manual/schedule、耗时、动作、执行结果/跳过原因/错误，以及六步 `assessment` 与 `ownerAsk`）；`lastError` 只在下一次成功思考后清空，思考失败不会向调用方抛错，也不阻断目标跟进。
- HTTP：`GET /api/brain`（`?decisions=1..30` 取历史，默认 20）、`PATCH /api/brain`（校验 `enabled/mode/intervalSec/maxActions/model/adaptive/ownerAskAck`）、`POST /api/brain/think`（立即思考，返回 `{decision,brain,hubTime}`；模型未配置时 400，模型调用失败 502）。事件流通过 `brain.updated` 推送最新决策。
- 模型配置：`BRAIN_API_KEY`（或 `AGNES_API_KEY` / `BUTLER_AGNES_API_KEY`）、`BRAIN_BASE_URL`、`BRAIN_MODEL`、`BRAIN_TIMEOUT_MS`；未配置 Key 时自动思考跳过并记录 `lastError`，不影响手动的任务/目标功能。

#### 自适应节律（`adaptive`，省 token）

- 目标：没有实质工作时降低思考频次，减少模型调用与 token 消耗；一旦有活，自动回到基准间隔。
- 新字段：`adaptive`（默认 `true`）、`idleStreak`（连续空闲思考次数，0–20）、`effectiveIntervalSec`、`nextThinkAt`、`skippedCycles`、`consecutiveFailures`（0–6）。adaptive 开启时有效间隔按 `min(intervalSec × 2^max(idleStreak,consecutiveFailures), idleIntervalCapSec(intervalSec))` 退避，`idleIntervalCapSec = min(max(1800, 4×intervalSec), 6h)`（基准 1800s → 封顶 7200s）；`nextThinkAt` 显式保存时优先于推导值。
- `runBrainCycle()` 只在同时满足「adaptive 开启、已真实思考过（decisions 非空）、当前无繁忙工作、`lastThinkAt` 之后无新信号」时跳过模型调用：`skippedCycles+1`、`idleStreak+1`（封顶 20）、按新间隔重排、广播 `brain.updated`（payload 带 `skipped:true`），本轮不产生决策。每轮只计算一次 workload 并透传给后续步骤。
- 工作判定 `_brainWorkload()`：存在进行中/等待任务、可重试的失败任务（failed/timeout 且 attempts < maxAttempts；`cancelled` 不算，避免取消一次就让大脑整天保持 busy）、待用户确认的提案、临近到期的目标跟进，或「有排队任务且设备在线」即视为 busy。新信号 `_brainHasNewSignalsSince(lastThinkAt)`：任务、目标、提案、非 `thought` 心路条目、头脑风暴会话的更新时间。
- 真实思考结束后 `_brainUpdateCadence()` 更新节律：失败 → `consecutiveFailures+1`（封顶 6）且 `idleStreak=0`；成功且 busy 或实际执行了动作 → `idleStreak=0`（回到基准间隔）；成功但依旧空闲 → `idleStreak+1`；每次真实思考都会清零 `skippedCycles`。连续失败按指数退避重试（封顶 6h），成功一次即清零。手动思考（`POST /api/brain/think`）不受跳过规则限制，但同样更新节律；`PATCH /api/brain` 修改 `adaptive/intervalSec` 后从当前时间重新排期（`_rescheduleBrainFromNow`）。

#### 六步思考协议

- 提示词要求模型按「目标 → 进度 → 更好的工作方式 → 要改进哪里 → 我能做什么 → 是否提醒主人做什么」六步思考，并在严格 JSON 中多输出 `assessment` 对象：`{goals,progress,betterWay,improvement,myMove,ownerAsk}`（每项最长 400 字；`ownerAsk` 可为字符串或 `{text,at,goalId}`，归一化后正文最长 500 字）。
- 解析：`parseBrainReply` 返回 `{summary,actions,assessment,ownerAsk}`；`assessment` 全空时为 `null`，顶层字符串 `ownerAsk` 也兼容。决策记录新增 `assessment` 与 `ownerAsk`，并同步到大脑状态 `lastAssessment/ownerAsk`。
- 管家心路：思考条目正文按六步分行（`- 目标：…`、`- 进度：…`、`- 更好的方式：…`、`- 要改进：…`、`- 我来推进：…`、`- 需要主人：…`），`meta.ownerAsk` 保存提醒文案；低价值思考（摘要为「无需/暂不/无动作/保持观察」一类且无执行动作、无错误、无 `ownerAsk`）不记录，连续失败只记第一次（避免刷屏）。
- 回执：`PATCH /api/brain {ownerAskAck:true}` 清空 `brain.ownerAsk`（控制台「已知悉」），非布尔值/其他非法值返回 400；`GET /api/brain` 输出 `effectiveIntervalSec/nextThinkAt/skippedCycles/lastAssessment/ownerAsk` 等新字段。

### 3.9 管家心路（Journal）

- 模块 `hub/lib/journal.js`（纯函数）+ Hub 集成：把「管家思考」与「工作结果」按天记成时间线，并在每天 `summaryTime`（默认 23:30，本地时区）自动生成《每日总结》；数据持久化在 `state.json` 的 `journal` 字段（结构见 4.7），控制台「管家心路」页展示。
- 条目类型 `JOURNAL_KINDS`：`thought`（大脑思考）、`work`（任务/目标/计划结果）、`milestone`（计划卡点等里程碑）、`daily`（每日总结）。条目形如 `{id,at,date,kind,title,text,refs:{taskId?,goalId?,decisionId?},meta}`，按本地日期 `date` 分组，最多 800 条、保留 180 天。
- 自动记录 hook：`_runBrainThink` 结束后记录思考（标题为摘要截断，正文列每个动作及已执行/跳过原因；失败记 `思考失败：<error>`；纯「无需动作」且无错误不记）；`_finishTask` 在终态记录任务结果（标题 `任务完成/任务失败/任务超时/任务已取消：<指令>`，正文含输出/错误、设备与计划进度）；`_reconcileParent` 首次出现卡点时记录里程碑（`计划卡点：…`）；`_goalTaskFinished` 记录目标跟进；`linkGoalTask` / `unlinkGoalTask` 记录关联/取消关联。`journal.enabled=false` 时所有 hook 直接跳过（手动生成总结仍可用）。每日总结本身也作为 `daily` 条目追加。
- 每日总结：`runJournalCycle` 复用 `_goalTimer` 每个 tick 检查（禁用、今天已总结、未到 `summaryTime` 时跳过）；`generateJournalSummary({date,force})` 汇总当天条目、目标与任务，复用自主大脑的模型配置与 `createBrainThinker` 生成 Markdown 总结与 `highlights/verdict/stats`。模型未配置或调用失败时降级为本地确定性汇总（`fallbackDailySummary`），错误写入 `day.error`，不抛错、不阻断任务与目标功能。
- 首次升级回填：`_seedJournalFromHistory` 在日志为空时，把当天已完成任务与最近大脑决策回填为条目（`meta.seeded=true`），避免新功能上线后当天时间线空白。
- HTTP：`GET /api/journal?days=1..180&entries=1..800&date=YYYY-MM-DD` 返回 `{journal,entries,hubTime}`（`journal` 含 `enabled/summaryTime/lastSummaryDate/timeZone/today/nowTime/days[]`）；`PATCH /api/journal` 调整 `{enabled,summaryTime}`（校验失败 400）；`POST /api/journal/summary` 手动或强制生成（`{date,force}`，模型不可用仍返回 200 并带 `day.error`）。条目写入与总结保存产生的 `journal.updated` SSE 事件只推送、不写入常规事件列表（`record:false`），控制台据此刷新。
- 模型与自主大脑共用 `BRAIN_API_KEY` / `AGNES_API_KEY` / `BUTLER_AGNES_API_KEY`、`BRAIN_BASE_URL`、`BRAIN_MODEL`、`BRAIN_TIMEOUT_MS`（见 3.8）。

### 3.10 头脑风暴（Brainstorm，对话大脑）

- 模块 `hub/lib/brainstorm.js`（纯函数，无 I/O）+ Hub 集成：控制台「头脑风暴」页与自主大脑多轮对话，用来梳理方向、拆解目标、评估取舍；会话持久化在 `state.json` 的 `brainstorm` 字段（结构见 4.8），最多 30 个会话、每会话 200 条消息、单条正文 8000 字。
- 数据流：`chatBrainstorm({sessionId?,message})` 校验请求 → 无会话则新建（`createBrainstormSession`，标题「新对话」）→ 追加 user 消息（首条用户消息自动生成标题：取首行、去 Markdown 装饰、截断 40 字）→ 组装上下文（活跃/暂停目标、进行中/失败任务、最近 3 天管家心路总结、待确认提案）→ `buildBrainstormPrompt`（system 要求中文 Markdown、区分事实与假设、给 2–3 个方案并推荐一个、结尾给「下一步」，不要求 JSON；user 含上述上下文与最近 12 条对话）→ 复用自主大脑的模型配置调用模型 → 追加 assistant 消息（失败时消息带 `error`、正文为「（大脑暂时无法回答：…）」）→ `broadcast('brainstorm.updated',{session,activeId},{record:false})` → 持久化，返回 `{session,reply,error}`。
- 模型失败/未配置不抛给调用方：HTTP 仍返回 200，`reply=null`、`error` 说明原因，用户消息与失败回复都已落盘，可继续追问；未配置模型时错误为 `未配置自主大脑模型（BRAIN_API_KEY / AGNES_API_KEY）`。空回复按失败处理（`大脑返回了空回复`）。
- 转任务：`brainstormMessageToTask({sessionId,messageId,goalId?})` 只接受 assistant 消息，用正文作为任务指令（`priority:6`、`context:{brainstorm:true,sessionId,messageId}`），`goalId` 存在时走 `_registerGoalTask` 自动关联到长期目标并出现在目标详情的任务列表里。
- 会话管理：`getBrainstorm({messages=100,sessionId})` 返回会话摘要列表（最近更新在前）与指定会话最近 N 条消息；`createBrainstormSession()`、`deleteBrainstormSession(id)`、`listBrainstormSessions()`；`activeId` 指向最近使用的会话，删除后回落到剩余最近会话或 `null`。
- HTTP：`GET /api/brainstorm?messages=1..200&session=<id>` → `{brainstorm:{activeId,sessions},session,hubTime}`；`POST /api/brainstorm/chat` `{sessionId?,message}` → `{session,reply,error,hubTime}`（参数非法 400）；`POST /api/brainstorm/sessions` → `{session,brainstorm,hubTime}`；`DELETE /api/brainstorm/sessions/:id` → `{ok:true,brainstorm,hubTime}`（不存在 404）；`POST /api/brainstorm/to-task` `{sessionId,messageId,goalId?}` → `{task,session,hubTime}`（消息不存在 404、非 assistant 消息 400）。
- 事件：仅 SSE `brainstorm.updated`（`record:false`，不写入常规事件列表），payload 含 `session` 摘要与 `activeId`；删除时额外带 `removedId`。
- 模型配置与自主大脑/管家心路共用 `BRAIN_API_KEY` / `AGNES_API_KEY` / `BUTLER_AGNES_API_KEY`、`BRAIN_BASE_URL`、`BRAIN_MODEL`、`BRAIN_TIMEOUT_MS`（见 3.8），不新增配置项。

### 3.11 心智（Soul / Skill）

- 模块 `hub/lib/soul.js`（纯函数）+ `hub/lib/soul-defaults.js`（由 `docs/soul.default.md`、`docs/skill.default.md` 自动生成的默认文本，不要手改）：给自主大脑一段稳定的「灵魂」（个性、价值观、语气、面对不确定与失败的态度、与主人的关系，上限 6000 字）和一份可迭代的「工作方法」（观察 → 抓主要矛盾 → 评估方案 → 小步执行 → 复盘 → 请示的步骤化流程，上限 12000 字）。两者在每次大脑思考时注入提示词，控制台「心智」页可编辑与恢复默认；持久化在 `state.json` 的 `mind` 字段（结构见 4.9）。
- 数据流：`GET /api/mind` → `hub.getMind()`（`mindToJson`：`soul/skill/updatedAt/soulIsDefault/skillIsDefault/soulChars/skillChars/defaults/limits`，已内置默认值与上限）→ 控制台渲染两张编辑卡。`PATCH /api/mind`（`PUT` 等价）body `{soul?,skill?,resetSoul?,resetSkill?}` → `normalizeMindPatch` 校验（非字符串、空/空白文本、超长均为 400，错误一次性汇总）→ `hub.updateMind` 应用并写 `updatedAt=nowIso` → `broadcast('mind.updated',{mind,at},{record:false})` → `schedulePersist()`，返回 `{mind,hubTime}`。显式文本优先于同名 `reset`；`resetSoul/resetSkill=true` 恢复对应默认文本。
- 提示词注入：`_runBrainThink` 用 `buildBrainPrompt(snapshot, {mind: this.mind})`，在身份、严格 JSON 与六步协议之后插入 `## 你的灵魂（个性与价值观）`、`## 你的工作方法（思考与行动流程）` 与衔接句「先按上面的灵魂与工作方法推进判断，再把它压缩进六步 assessment；输出仍然必须是下面的严格 JSON 结构。」，再跟随动作白名单与保守原则；按上述上限截断，无 `mind` 时提示词保持原样（向后兼容）。
- 恢复：构造参数 `options.mind` 与 `state.json` 的 `mind` 都经 `restoreMind` 容错恢复（非对象/空文本回退默认、超长截断、非法 `updatedAt` 置 `null`）；`serializeState()` 始终写出 `{soul,skill,updatedAt}`。
- 事件：`mind.updated` 与 `journal.updated` / `brainstorm.updated` 一致，只推送 SSE、不写入常规事件列表（`record:false`）。模型调用本身沿用自主大脑的 `BRAIN_*` / `AGNES_*` 环境变量，不新增配置项。

### 3.12 任务回收站（Trash）

- 数据模型：任务新增 `trashedAt`（ISO 字符串或 `null`，随 `state.json` 持久化）与计算字段 `trashed = Boolean(trashedAt)`，`taskToJson` 同时输出两者。只有终态任务（`completed / failed / timeout / cancelled`）可回收；`queued/assigned/running/waiting` 调用 `trashTask` 返回 400「只能回收已结束的任务」。
- 回收（trash）：`hub.trashTask(task)` 按线程生效——任务本身 + 同 `threadId` 的任务 + 计划子任务（`parentTaskId`/`childTaskIds`）一起写入 `trashedAt`，其中非终态成员跳过并记日志；同时清掉 `archived/archivedAt`（归档与回收站互斥）；广播 `task.updated`，任务事件 `trashed`「任务移入回收站」；重复回收幂等。回收不删除任何任务数据、事件或执行记录。
- 隐藏规则：`listTasks()` 默认同时排除已归档与回收站任务（`includeTrashed:true` 才返回）；`stats()`、`_brainWorkload()`、`_brainHasNewSignalsSince()`、`_brainSnapshot()` 以及目标进度统计都排除回收站任务（不参与路由与统计）；`snapshot()` 返回的 `tasks` 仍包含回收站任务，供控制台垃圾桶视图使用。
- 恢复（restore）：`hub.restoreTask(task)` 把任务与同线程/计划子任务一起清空 `trashedAt`，广播 `task.updated`，任务事件 `restored`「任务已恢复」；恢复后保持未归档。不在回收站 → 400「任务不在回收站中」。
- 彻底删除（purge）：`hub.purgeTask(task)` 仅允许回收站中的任务（否则 400「只能彻底删除回收站中的任务」）；删除任务本身、同线程任务与计划子任务；清理长期目标引用（`goal.taskIds` / `goal.runningTaskId` / `goal.lastTaskId`，并广播 `goal.updated`）；尽力删除 `task-records/<date>/<taskId>.md` 并刷新索引；逐个广播 `task.deleted`（`{taskId}`）；返回 `{taskId, deleted:[...]}`。
- HTTP：`POST /api/tasks/:id/trash|restore|purge` 与 `GET /api/tasks?includeTrashed=1`（均需管理员令牌；任务不存在 → 404「任务不存在」）。控制台任务筛选新增「垃圾桶」chip，失败视图支持「回收全部失败任务」。

### 3.13 自主授权（Policy / Mandate）与注意力收件箱（Attention）

这一节是 P0 的第一个增量：把原型（dsh-superagent-prototype）里「版本化 Policy + Mandate + 只显示需要人处理的事 + Report 七态」四条承诺，后向兼容地接进 BattleStar 已有的 owner 驱动链路。BattleStar 仍然没有 Source/Trigger/Eval/Subscription（那是 P2 才考虑的事件驱动部分），这里的「授权」只约束大脑/目标/续做等**自主发起**的动作，不改变人工指令的语义。

> 与原型逐条对照（概念对照表、18 条一致性清单打分、P0 前后差异、P1/P2 缺口）见 [`SUPERAGENT-DIFF.md`](SUPERAGENT-DIFF.md)。

- **Policy（版本化自主策略，`hub/lib/policy.js`，纯函数零依赖）**：回答「这件事现在允许自动做吗」，与 `brain.js` 的 `BRAIN_ACTIONS`（回答「能做什么」）分开。数据结构 `{ version, updatedAt, mode, rules:[{id,action,enabled,mode,note}], history }`；`mode` 取 `auto`（自动执行）或 `observe`（只记录、不执行），**全局模式是上限**：全局 `observe` 时，即使某条规则是 `auto` 也只观察；规则再按动作收窄。每次真正变化的 `PATCH /api/policy` 才 `version + 1` 并写一条 `history`（`{version,at,by,mode,changed}`），决策与任务授权都记录当时的 `policyVersion`，便于事后审计「当时为什么允许」。
- **Mandate（自主任务授权，`task.mandate`）**：任务新增 `mandate` 字段，记录这次自主执行的授权来源与强度：`{ origin, action, strength: 'explicit'|'inferred', ruleId, policyVersion, createdAt, hold, holdReason, hand:{policyVersion,ruleId,action,allowedAt,revalidatedAt,bypass} }`。`origin` 取值：`owner`（主人直接在控制台/手机下令）、`goal-approval`（目标跟进=主人批准过）、`brain`（大脑 create_task）、`brain-plan`、`brain-followup`（续做线程）、`brain-consult`（只读咨询）。人工来源记 `explicit`；大脑来源记 `inferred`，必须过 Policy 评估。
- **授权闸门**：`createTask` 创建时盖章（`_buildMandate` + `_applyMandatePolicy`）；`routeTask` 派发前复核一次（策略可能在排队期间被收紧）；`updatePolicy` 时对**排队中的**自主任务重新裁定（`_applyMandatePolicy`），被扣下的任务置 `hold:true` 并停在 `queued`，`route.reason` 写成「自主授权待确认：…」，任务事件 `mandate.hold`；已派发/执行中的任务不打断（继续按派发时记录的 `hand` 版本执行）。`POST /api/tasks/:id/authorize { allowed }` 是人在收件箱里的明确放行（`hold=false`、`strength='explicit'`、`hand.bypass=true`，事件 `mandate.allowed`）；`allowed:false` 等价取消任务。`observe` 模式下大脑照常评估，只是 `_applyBrainActions` 把动作记成 skipped（`skippedReason` 为策略原因），不会落地。
- **Report 七态（`hub/lib/attention.js`）**：任务新增 `report: {status,note,at}`，`status ∈ progress|waiting|ready|blocked|failed|dropped`，描述「这件工作结果如何」，与任务状态机分离。Hub 在终态推导（`completed→ready`、`failed/timeout→failed`、`cancelled→dropped`、`waiting→waiting`），设备可以在 `progress`/`result`/`external-result` 里携带显式 `report` 覆盖推导（例如 `blocked`：被上游卡住，不是失败）。原则：Hub 绝不伪造 `progress`，只有能确证的状态才推导。
- **注意力收件箱**：`GET /api/attention` 聚合五类「需要你」：`approval`（旧版目标到点待确认，通常为空；目标已改为到点自主运行）、`question`（任务等待回答）、`owner_ask`（管家提问）、`blocked`（策略扣下的自主任务、计划依赖卡住超过 5 分钟、执行者显式报告 blocked）、`failed`（24h 内、重试用尽的顶层任务失败）。条目带稳定的 `id`、`kind`、`title/detail/at`、`taskId/goalId` 与可执行按钮；`POST /api/attention/dismiss {id}` 可暂时忽略，条件消失后自动失效。健康时收件箱为空并整块隐藏，不占首屏。
- **控制台**：总览首屏顶部是收件箱（有内容才显示）；设置页新增「自主策略」分块（全局模式 + 每个动作的启用/模式，带风险标记与最近历史，保存后立即生效）；任务卡片显示「报告：可验收/失败/卡住了」与「自主执行待授权 / 自主推断授权」标记，并在卡上直接「允许执行」。
- **与原型的关系**：本增量对齐了原型的 Policy 版本化、Mandate 强度与失效复核、Report 七态、面板只呈现需要人的事；尚未实现的是 Source/Trigger/Eval/Ticket/Assignment/Subscription 那条事件驱动准入链（多设备调度、Goal、soul/skill、提醒、回收站是 BattleStar 自己的增量，不打算抄掉）。

### 3.14 编码机实时健康（device.health）

编码机（打「程序员 / 编码 / 开发 / dev / code」标签的设备）最容易出现「派了任务但机器其实没在跑」：设备离线了、任务卡住了、或者设备自报空闲但 Hub 里任务还是 running。这一节把这些状态统一算成一个只读视图，随每次快照 / SSE 下发。

- **计算位置**：`hub/lib/hub.js` 的 `_deviceHealth(device)` + `_deviceCodingRole(device)`，由 `deviceToJson()` 附加到 `device.health / device.codingRole`，所以 `GET /api/devices`、`/api/devices/:id`、`/api/snapshot` 都自带，不需要额外接口。
- **判定口径**（全部基于 Hub 已有事实，不新增设备端上报）：
  - `capacity = { reported: 设备自报在跑数, max: 并发上限, hubActive: Hub 记录的在跑任务数 }`；
  - 当前任务取该设备最近开始的 `assigned/running` 任务，带 `elapsedSec`、`progressAgeSec`、`progressText`、`stallSec`、`stallInSec`；
  - `stallSec` 与设备端 `device-agent/lib/executors.js` 的看门狗同一公式：预算 `max(timeoutSec, maxRunSec)` ≤10 分钟时为 300s，否则按预算 25% 放大、封顶 1800s；
  - `risk`：`offline`（离线/停用）、`idle`（在线且无任务）、`ok`、`warn`（进度停滞 ≥60% 阈值）、`critical`（≥阈值，设备端即将终止重试）、`ghost`（Hub 里任务 running >90s，但设备自报 0 个在跑 —— 典型的僵尸占用，Hub 会按 `taskLostGraceMs` 对账回收）。
- **告警**：`_syncDeviceHealthNotice()` 在每次心跳后检查，进入 `ghost/critical` 的编码机（或正在跑任务的机器）写一条 `source=hub-health`、`key=device-health:<id>`、`tab=devices`、1 小时过期的系统提醒；恢复后自动删除，且同一设备只保留一条（心跳只更新详情，不刷屏）。
- **控制台**：设备卡片显示健康行（风险点 + 进度多久前 + 看门狗还剩多久），设备详情抽屉多一块「编码机实时健康」（任务状态 / 已运行 / 最近进度 / 看门狗 / 容量，ghost 与 critical 带解释）；「设备」页标题会显示「N 台需关注」。数据随心跳的 SSE 快照刷新。
- **命令行监控**：`node scripts/watch-coding-machine.js`（默认 5s，`--interval` / `--all` / `--json` / `--hub` / `--token`），把编码机状态打成一行一台，异常高亮；令牌默认读 `hub/data/state.json` 的 `adminToken` 或 `BUTLER_ADMIN_TOKEN`。

### 3.15 任务自主报备（self-report，2026-12-13 起）

问题：任务执行中 Agent 只能通过 progress 告诉 Hub「最近一条步骤」，执行器一旦静默（长下载、大模型思考、工具卡住），母机侧就只能等超时，分不清「在跑 / 卡住 / 进程已经死了」。3.15 让每台设备代理自己维护任务状态，随心跳上报。

- **设备侧**：`device-agent/lib/task-reporter.js` 的 `TaskReporter`（`createTaskReporter`）按任务记录 `phase`（accepted / working / waiting_input / completed / failed / cancelled）、最近真实活动时间（静默心跳不算）、本机 CLI 子进程 pid 与存活、软停滞标记；`snapshot()` 每个心跳返回最多 20 条 `taskReports`，终态保留 10 分钟（`finalTtlMs`）便于母机确认「设备侧已经结束」。
- **接线**：`agent.js` 的 `_runCommand` 里 `begin()`，progress 包装器 / requestAnswer / 超时 / 取消 / 结果各路径调 `activity/phase/end`，`executors.js` 的 CLI 执行器通过 `ctx.onProcessSpawn(pid) / onProcessExit(code)` 上报子进程；心跳 payload 增加 `taskReports`（非空才带）。
- **Hub 侧**：`hub/lib/hub.js` 的 `_applyTaskReports(device, reports)` 校验设备归属与 attempt（旧尝试忽略），写入 `task.selfReport`，阶段变化记一条 `self-report` 事件；`taskToJson` 带 `selfReport`（含中文 `label`），`_restoreTask` 持久化；`_deviceHealth()` 把 15 分钟内的自报挂到 `health.currentTask.selfReport`，并新增 `risk=lost`：设备自报「已完成/失败/取消」而 Hub 仍记 running，或自报 CLI 已退出，都会在设备卡片/抽屉里显示并写入 `device-health:<id>` 提醒。
- **控制台**：任务卡进度条下多一行「自报：执行中 · 活动 12s 前 · CLI 运行中」；任务详情抽屉多一块「设备自报」（阶段 / 最近活动 / CLI 进程 / 停滞 / 报备时间 / 说明）；设备详情抽屉的健康 kv 里也带「设备自报」与「CLI 进程」。
- **测试**：`hub/test/task-report.test.js`（落库 / 事件去重 / 旧 attempt 忽略 / lost 健康判定）与 `device-agent/test/task-reporter.test.js`（阶段流转 / 静默 / waiting_input / 子进程 / 终态 TTL / 上限）。

### 3.16 项目登记表与新建项目（`/api/projects`，2026-12-14 起）

问题：项目页原来只能从历史任务的 `requirements.project` 反推项目，无法「起一个新项目」——没有任务的项目根本不存在，也无法把项目与 Git 托管账号挂钩、保存开发文档。

- **登记表**：`hub/data/projects.json`（本机数据，不入库）按项目 key 存 `{ name, desc, repo, url, account, doc, docName, createdAt, updatedAt }`；`hub/defaults/projects.json` 作为仓库内置的默认展示名打底。`hub/lib/projects.js` 的 `loadRegistry(dataDir)` 合并两者，`buildProjects()` 先播种登记表（`registered: true`，空项目也出现），再合并 tasks/goals 的统计与最近活动。
- **接口**：`GET /api/projects` 返回 `{ projects, accounts, file }`（`accounts` 供表单下拉选 Git 账号）；`POST /api/projects` 新建（重复 key → 409、非法 key → 400、未知账号 → 400）；`PATCH|PUT /api/projects/:key` 更新描述 / 账号 / 仓库 / 预览地址 / 开发文档（`doc` 上限 20000 字符）；两者都只接受管理员令牌。
- **控制台**：项目页右上「新建项目」，卡片上「开发文档」「编辑」；表单字段 = 项目标识、显示名称、项目描述、Git 账号下拉（可不绑定）、仓库地址、预览地址、开发文档（Markdown，可直接粘贴或上传 `.md`，前端限 20000 字符）；文档用抽屉预览渲染。
- **与 Git 账号的关系**：只存 `account` id（对应控制台的「Git 账户管理」），不复制 token；改绑/解绑只改登记表。任务侧仍用 `requirements.project` 文本匹配项目 key。
- **测试**：`hub/test/projects-view.test.js`（聚合、空项目、创建 / 更新 / 409 / 400 / 403、前端静态接线）。

### 3.17 Worker 主动报备模式（reportingMode=worker，2026-12-16 起）

问题：任务是否完成以「设备主动上报结果」为准，但旧模式下 Hub 仍按自己的计时器检查执行超时、对账丢失、设备离线重排，worker 明明还在干活就被判失败或重试，造成「表面失败、其实已完成」。

- **协议**：设备在 `manifest.reportingMode` 和心跳 `reportingMode` 声明 `worker`；设备端新增 `POST /api/devices/:id/task-reports`（身体 `{ reports: [...] }`），除心跳外可在阶段变化时主动推送。任务对象持久化 `reportingMode`（`taskToJson` / `_restoreTask` / `serializeState` 设备字段同步）。
- **设备侧**：`TaskReporter` 把任务状态持久化到 `device-agent/.state/task-reports.json`，入队即 `accept()`，代理重启时把未完成记录收敛为 failed；终态带 `output` / `error`；阶段变化通过 `agent.js` 的 `_scheduleTaskReportPush` 主动推送，心跳仍带上快照兜底。代理声明与 Hub 更新必须同时到位，旧代理不声明 `worker`，继续走旧逻辑。
- **Hub 侧**：派发时若设备是 worker，则 `_refreshTaskTimeout` 不设计时器（仅保留 ack 计时器）；`_reconcileLostDeviceTasks`、心跳超时 `handleDeviceLost` 不对 worker 任务触发重排/失败；`applyTaskReports` / `_applyTaskReports` 按阶段 `accepted|working → running`、`waiting_input → waiting`、`completed / failed / cancelled → 终态（带 output/error）` 主动更新状态并广播；worker 任务失败不触发 Hub 自动重排。
- **兼容**：未声明 `reportingMode=worker` 的设备/任务行为完全不变。
- **测试**：`hub/test/worker-reporting.test.js`（HTTP / 心跳报备驱动状态、心跳超时不终止、空闲对账跳过、失败不重排、旧设备行为不变）与 `device-agent/test/task-reporter.test.js`（持久化、重启收敛、终态输出）、`device-agent/test/agent-flow.test.js`（心跳声明与主动推送）。

## 4. 数据模型

### 4.1 设备（Device）

```jsonc
{
  "id": "dev_ab12cd34",
  "name": "书房工作站",
  "nickname": "主力开发机（写代码）",
  "platform": "windows",
  "kind": "dsh",
  "online": true,
  "status": "idle",
  "lastSeenAt": "2026-11-05T08:00:10.000Z",
  "load": { "running": 0, "max": 2 },
  "capabilities": {
    "models": [{ "id": "deepseek-chat", "provider": "deepseek", "strengths": ["code"], "available": true }],
    "profiles": [{ "id": "desktop", "name": "DSH Desktop", "plugins": [] }],
    "gateways": [{ "id": "openai-gateway", "kind": "openai-compatible", "baseUrl": "..." }],
    "skills": [{ "id": "office-docx", "name": "Word 文档" }],
    "resources": { "cpuCores": 16, "memoryGB": 32, "gpu": "RTX 4070" },
    "limits": { "maxConcurrentTasks": 2 }
  }
}
```

`name` 是设备自报的机器名（每次 manifest 上报都会刷新）；`nickname` 是用户在 Hub 侧设置的用途昵称（≤40 字，存在 `state.json`，`PATCH /api/devices/:id { nickname }` 设置，空串清除）。展示时优先 `nickname`，回退 `name`；任务派发的 `assignedDeviceName` 也按这个顺序取。

### 4.2 任务（Task）

状态机：`queued → assigned → running → completed | failed | timeout`，任意可 `cancelled`，失败可 `retry` 重新入队。
任务保存完整事件时间线与路由解释；`output` 支持文本、Markdown、artifacts（文件/链接）。
`route` 记录 `reason/candidates/excluded`；`routingAdvice` 记录路由提示的来源（`preflight` 本地文件预检、`planner` Agnes 规划指派），随任务持久化并写入任务记录。
终止态任务可归档（`archived/archivedAt`）或回收进回收站（`trashedAt`，见 3.12），两种状态互斥；`taskToJson` 输出 `trashed/trashedAt` 计算字段。默认任务列表、统计与大脑快照排除回收站任务，而 `/api/snapshot` 为控制台垃圾桶视图保留它们；「彻底删除」会同时清理长期目标引用与执行记录 Markdown。

任务可通过 `goalId` 关联长期目标（见 3.6）；计划子任务用 `context.goalId` 继承父任务的目标，`goalId` 本身留空，避免子任务被当作独立跟进任务。`parentTaskId/childTaskIds/threadId/threadStep/planStep/planGroup` 等计划与线程字段保持不变。任务进入终态时还会写入一条管家心路 `work` 条目（引用 `taskId` 与目标，见 3.9）。头脑风暴「转成任务」创建的任务额外带 `context:{brainstorm:true,sessionId,messageId}`、`priority=6`，并可同时关联长期目标（见 3.10）。

### 4.3 长期目标（Goal）

状态机：`active ⇄ paused`，可 `stopped`（用户停止，终态）或 `completed`（目标达成，终态）；`stopped/completed` 不再自动排期。
字段：`id/title/nickname/description/status/schedule/requirements/deviceId/nextCheckAt/lastCheckAt/lastCheckStatus/lastSummary/runningTaskId/taskIds[]/checks[]/stages[]/pendingApproval/pausedUntil/guidance[]`（`deviceId` 是可选「固定工作机（硬性指向）」：设备 id 或 null，设置后该目标直接关联的任务都会被锁定到这台设备；`nickname` 是用户给目标起的称呼，≤40 字、可选，控制台卡片/提醒/跟进指令/每日总结优先用它，留空回退 `title`；最近 20 次跟进记录，含时间/任务/状态/摘要/错误；`stages` 是拆分步骤 `{id,title,done}`，最多 12 步、标题 ≤80 字，只由用户手动勾选，卡片据此显示分段进度条；`pendingApproval={id,at,reason,instruction,source}` 表示到点后等待用户同意的跟进提案，持久化并在重启后恢复；`pausedUntil` 仅在 `paused` 时非空，ISO 字符串，到点由调度器自动恢复，`null` 表示一直暂停；`guidance` 是追加式指导指令列表 `{id,text,createdAt}`，最多 20 条，`buildGoalCheckInstruction` 取最近 6 条注入跟进任务）。
`taskIds[]` 保存已关联任务（最多 50 条，含计划父任务；计划子任务折叠在父任务的 `childProgress` 中），`runningTaskId` 只在关联任务执行中占位；`GET /api/goals` 列表与 `GET /api/goals/:id` 详情附带实时计算的 `linkedStats={total,running,completed,failed,waiting,planTotal,planCompleted}` 与 `progress={mode,done,total,percent,checks}`（`mode` 取 `stages|subgoals|plan|none`：拆分步骤完成数 → 子目标达成数 → 关联计划完成数依次回退，`checks` 是已跟进次数，用于循环目标展示当前周期位置）。
`schedule` 为 `{type:'daily',time:'HH:mm'}`（本地时区，默认 09:00）或 `{type:'interval',minutes}`（5 分钟–7 天）。
`state.json` 顶层 `nightlyReview` 保存每晚总结：`{date,taskId,status,startedAt,finishedAt,summary,error}`。

### 4.4 提醒（Reminder）

```jsonc
{
  "id": "rem_a1b2c3",
  "title": "吃药",
  "note": "饭后",
  "dueAt": 1794186000000,       // epoch 毫秒
  "repeat": "daily",            // none | daily | weekly
  "notifyStyle": "gentle",      // gentle（普通通知，默认） | alarm（闹钟式，APK 原生渠道）
  "enabled": true,
  "createdAt": "...", "updatedAt": "...",
  "lastFiredAt": null, "fireCount": 0
}
```

`dueAt` 用数字毫秒（不用 ISO 字符串），便于 APK 直接排 `AlarmManager`；`lastFiredAt` 由 APK 的 `fire` 回写，`fireCount` 累计触发次数。`repeat=none` 触发后 `enabled=false`；`daily/weekly` 触发后由 Hub 推进 `dueAt` 到下一次。`notifyStyle` 决定 APK 到点时的通知方式（`gentle` 普通通知 / `alarm` 闹钟式），Hub 不强校验设备端行为，控制台浏览器不弹通知。

### 4.5 事件（Event）

设备与任务的变更都产生事件，经 SSE 推送给所有控制台；Hub 本身保留最近事件用于快照与排查。管家心路的条目写入与每日总结保存只推 `journal.updated`、不写入常规事件列表，避免高频日志淹没事件流（见 3.9）。

### 4.6 自主大脑（Brain）

```jsonc
{
  "enabled": true,
  "mode": "auto",       // auto（自动执行白名单动作） | suggest（只记录建议）
  "intervalSec": 180,   // 思考间隔，60–3600
  "maxActions": 2,      // 单轮自动执行上限，1–3
  "model": null,        // null 表示使用 BRAIN_MODEL / AGNES_MODEL / 默认模型
  "adaptive": true,     // true 时按空闲次数指数退避（见 3.8 自适应节律）
  "idleStreak": 0,      // 连续空闲思考次数，0–20
  "effectiveIntervalSec": 180, // 当前有效思考间隔；adaptive 时封顶 idleIntervalCapSec(intervalSec)
  "nextThinkAt": "2026-11-16T06:03:00.000Z", // 下次计划思考时间（显式优先）
  "skippedCycles": 0,   // 连续跳过模型调用的次数
  "consecutiveFailures": 0, // 连续思考失败次数，0–6（失败按指数退避）
  "lastAssessment": null, // 六步思考结论 {goals,progress,betterWay,improvement,myMove,ownerAsk}
  "ownerAsk": null,     // 需要主人处理的事项 {text,at,goalId}
  "lastThinkAt": "2026-11-16T06:00:00.000Z",
  "lastError": null,
  "lastSummary": "任务 A 失败但还有重试次数，已重试。",
  "decisions": [        // 最多 30 条，最新的在末尾（HTTP 返回时反转为最新在前）
    {
      "id": "brain_x1",
      "at": "2026-11-16T06:00:00.000Z",
      "trigger": "manual",           // manual | schedule
      "mode": "auto",
      "model": null,
      "durationMs": 1234,
      "summary": "任务 A 失败但还有重试次数，已重试。",
      "assessment": null,            // 本次六步思考结论（结构同 lastAssessment）
      "ownerAsk": null,              // 本次需要主人做的事项
      "actions": [
        {
          "action": "retry_task",
          "taskId": "task_x1",
          "goalId": null,
          "instruction": "",
          "reason": "attempts 1/2，还有一次机会",
          "confidence": 0.9,
          "executed": true,
          "skippedReason": null,
          "error": null
        }
      ],
      "error": null
    }
  ]
}
```

`GET /api/brain` 返回的 `nextThinkAt` 优先显式保存值，否则由 `lastThinkAt + effectiveIntervalSec` 推导（禁用时为 `null`）；`effectiveIntervalSec` 对外夹在 `intervalSec` 与 `idleIntervalCapSec(intervalSec)`（基准 1800s 时为 7200s，最长 6h）之间。`configured` 表示是否检测到可用的模型 API Key；事件流通过 `brain.updated` 推送最新决策（自适应跳过时 payload 带 `skipped:true`）。

### 4.7 管家心路（Journal）

```jsonc
{
  "enabled": true,
  "summaryTime": "23:30",          // 每日总结时间（本地时区，HH:MM）
  "lastSummaryDate": "2026-11-16",
  "entries": [                     // 最多 800 条，按 at 升序保存
    {
      "id": "jrn_x1",
      "at": "2026-11-16T07:12:00.000Z",
      "date": "2026-11-16",        // 本地时区日期
      "kind": "work",              // thought | work | milestone | daily
      "title": "任务完成：整理本周报表",
      "text": "报表已生成\n设备：书房工作站",
      "refs": { "taskId": "task_x1", "goalId": "goal_x1" },
      "meta": { "taskStatus": "completed", "isPlan": false, "device": "书房工作站" }
    }
  ],
  "days": {                        // 最近 180 天，按日期倒序返回
    "2026-11-16": {
      "date": "2026-11-16",
      "summary": "## 2026-11-16 管家总结\n...",
      "highlights": [{ "text": "完成报表", "category": "推进" }],
      "verdict": "稳步推进",
      "stats": { "thought": 3, "work": 5, "milestone": 1, "total": 9, "completedTasks": 4, "failedTasks": 1 },
      "generatedAt": "2026-11-16T15:30:00.000Z",
      "model": "agnes-2.5-flash",
      "entryCount": 9,
      "error": null
    }
  }
}
```

`GET /api/journal` 返回 `{journal:{enabled,summaryTime,lastSummaryDate,timeZone,today,nowTime,days[]},entries,hubTime}`：`entries` 默认取最近 300 条并按时间倒序，`days` 默认最近 60 天；条目 id 前缀 `jrn_`，`refs` 可指向 `taskId/goalId/decisionId`。`journal.days[date].stats` 在总结生成时写入，未生成的日期由条目实时统计（`thought/work/milestone/daily/total/completedTasks/failedTasks`）。

### 4.8 头脑风暴（Brainstorm）

```jsonc
{
  "activeId": "bs_a1b2c3",           // 最近使用的会话
  "sessions": [                      // 最多 30 个，恢复/返回时按 updatedAt 倒序
    {
      "id": "bs_a1b2c3",
      "title": "帮我把求职目标拆成本周行动", // 首条用户消息截断 40 字
      "createdAt": "2026-11-16T07:12:00.000Z",
      "updatedAt": "2026-11-16T07:15:00.000Z",
      "messages": [                  // 每会话最多 200 条，按时间升序保存
        {
          "id": "bm_x1",
          "role": "user",            // user | assistant
          "at": "2026-11-16T07:12:00.000Z",
          "text": "帮我把求职目标拆成本周行动"
        },
        {
          "id": "bm_x2",
          "role": "assistant",
          "at": "2026-11-16T07:12:05.000Z",
          "text": "## 结论\n...",
          "model": "agnes-2.5-flash", // 模型调用成功时记录
          "error": null               // 失败时记录错误，正文为降级提示
        }
      ]
    }
  ]
}
```

`GET /api/brainstorm` 返回 `{brainstorm:{activeId,sessions:[summary]},session,hubTime}`：列表项是摘要 `{id,title,createdAt,updatedAt,messageCount,lastMessageAt,preview}`（`preview` 取最后一条消息截断 120 字），`session` 返回指定会话（`?session=`）或 `activeId`/最近会话的最近 N 条消息（`?messages=1..200`，默认 100）。会话 id 前缀 `bs_`、消息 id 前缀 `bm_`，单条正文上限 8000 字。转任务产生的任务带 `context:{brainstorm:true,sessionId,messageId}` 且 `priority=6`（见 3.10）。

### 4.9 心智（Mind / Soul / Skill）

```jsonc
{
  "soul": "你是主人的自主大脑。\n\n...",   // 灵魂：个性、价值观、语气、态度；≤6000 字
  "skill": "这是你每次定期思考、或接到任务时的固定动作。\n\n...", // 工作方法：步骤化流程；≤12000 字
  "updatedAt": "2026-11-16T07:40:39.601Z"  // 最近一次修改时间；null 表示从未改过
}
```

`GET /api/mind` 返回的 `mind` 是视图对象：除上述三个字段外还带 `defaults:{soul,skill}`、`limits:{soul:6000,skill:12000}`、`soulChars/skillChars` 与 `soulIsDefault/skillIsDefault`。`restoreMind` 对非法 `soul/skill`（非字符串、空文本）回退默认文本、超长截断到上限、非法 `updatedAt` 置 `null`；空文本或超长 `PATCH` 返回 400。


### 4.10 自主策略（Policy）、任务授权（Mandate）与报告（Report）

```jsonc
// state.json 顶层的 policy：GET /api/policy 返回同形状（rules 额外带 label/risk）
{
  "version": 3,
  "updatedAt": "2026-11-30T07:20:11.000Z",
  "mode": "auto",                 // auto=自动执行；observe=只记录不执行（全局是上限）
  "rules": [
    { "id": "brain.create_task", "action": "create_task", "enabled": true, "mode": "auto", "note": "" }
    // ... 每个 POLICY_ACTIONS 一条，共 7 条
  ],
  "history": [{ "version": 3, "at": "2026-11-30T07:20:11.000Z", "by": "owner", "mode": "auto", "changed": ["create_task"] }]
}

// 任务上的授权与报告字段（taskToJson 一并输出）
{
  "mandate": {
    "origin": "brain",             // owner | goal-approval | brain | brain-plan | brain-followup | brain-consult
    "action": "create_task",
    "strength": "inferred",        // explicit=人明确授权；inferred=自主推断，需过策略
    "ruleId": "brain.create_task",
    "policyVersion": 3,
    "createdAt": "2026-11-30T07:21:00.000Z",
    "hold": false,                 // true=策略扣下，等人在收件箱里授权
    "holdReason": null,
    "hand": { "policyVersion": 3, "ruleId": "brain.create_task", "action": "create_task", "allowedAt": "...", "revalidatedAt": "...", "bypass": false }
  },
  "report": { "status": "ready", "note": "已整理 12 个文件", "label": "可验收", "at": "2026-11-30T07:25:00.000Z" }
}
```

`report.status` 七态：`progress / waiting / ready / blocked / failed / dropped`；界面显示 `label`（进行中/等待中/可验收/卡住了/失败/已放弃）。`state.json` 另存 `attentionDismissed: ["task:task_xxx:failed:2", ...]`（最多 50 条，仅对仍然存在的条目生效）。

`GET /api/attention` 返回 `{ attention: { items: [...], counts: { total, byKind } } }`；单条 `item = { id, kind, severity, title, detail, at, taskId, goalId, actions: [{ id, label, tone?, optionId? }] }`，`kind ∈ approval|question|owner_ask|blocked|failed`。`POST /api/attention/dismiss { id }` 忽略一条；`PATCH /api/policy { mode?, rules?:[{action,enabled?,mode?}] }` 修改策略（非法补丁 400，无实际变化不升版本）；`POST /api/tasks/:id/authorize { allowed }` 明确允许/收回自主任务。


## 5. 安全模型

| 风险 | 缓解 |
| --- | --- |
| 内网被蹭 | 设备注册需要加入码；手机需要管理员令牌 |
| 设备越权 | 设备令牌只能访问自己的路径；管理员令牌才能读全量、发任务 |
| 令牌泄露 | 令牌只存本地 state.json（文件权限由系统保证）；手机存应用私有 SharedPreferences；支持重新生成 |
| 任务注入 / 越权执行 | Hub 不执行代码；设备执行器可配置白名单/模拟模式；`dsh-cli`/`shell` 模板由设备主自己配置 |
| 公网暴露 | 默认仅家庭内网；文档建议反代 + TLS + 强令牌，或用 Tailscale/WireGuard |
| XSS | 前端所有用户数据用 `textContent` 渲染，不使用 `innerHTML` 拼接 |

## 6. 非目标与已知限制

- Hub 是**单点**：常开设备（NAS/小主机）上跑；断网时任务无法下发。
- 设备端执行器是“薄适配层”：DSH 的命令行/接口因版本而异，默认提供可配置命令模板与模拟器，生产环境需要按实际 DSH 版本调模板。
- 路由评分本身是确定性规则；长任务拆分与子任务设备指派由 Agnes 规划器（LLM）提供建议，Hub 校验后执行（见 3.3.1）。子任务依赖只允许指向更早序号（线性 DAG），不是通用 DAG 调度器。未显式指定设备、预检未命中的任务仍按评分 + 心跳新鲜度选择，可能落到非预期的机器上——需要确定性时请显式指定设备、在指令里点名设备（如「用 mika 工作机」，见 3.3.0），或让指令直接提到本机文件。
- 本地文件预检只做**存在性**判断，不会把文件同步到别的机器；命中后任务会固定到 Hub 宿主执行，跨机执行需要共享盘或自行同步。
- APK 是 WebView 壳（内网直连），不是完整原生客户端；离线缓存与推送通知不在 v1 范围。提醒通知是例外：由原生 `AlarmManager` 排程，App 被杀死/手机重启后仍可触发；但精确闹钟权限被撤销时会退化为非精确（Doze 下可能延迟数分钟），通知权限被拒时只回写不弹窗。「闹钟」方式只是高优先级通知 + 闹钟音/震动（非系统级闹钟，不会全屏），受勿扰模式、音量与渠道设置影响；通知渠道属性创建后不可变。

## 7. Roadmap

1. **管家大脑**：v1 自主大脑已落地（白名单动作：重试/续做/新建/关联任务，见 3.8），「管家心路」时间线与每日总结 v1 也已落地（见 3.9），对话大脑「头脑风暴」与一键转任务 v1 也已落地（见 3.10）；下一步是通用多设备子任务 DAG 调度（跨父任务抢占、优先级与资源约束）；当前 Agnes 拆分已支持并行组 + 向前依赖 + 卡点暂停（见 3.3.1 D）。
2. **设备端 DSH 深度适配**：直接对接 DSH 的 Web API / 插件协议，而不是命令模板。
3. **多用户与权限**：家庭成员角色（查看/发指令/管理设备）。
4. **通知**：任务完成/失败推送到手机（APK 前台服务或 ntfy/Telegram 网关）。
5. **APK 原生增强**：扫码配对、局域网自动发现（mDNS）、离线任务列表、生物识别解锁。
