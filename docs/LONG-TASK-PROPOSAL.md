# 长任务（Long-Running Task）处理提案

> 2026-12-11 · 起因：`task_5ksy06ph`（G.Designer 上配置 Ollama + 拉模型 + 部署编排脚本）
> 实际工作已在设备上完成（配置完成、服务已注册），但 Hub 在 300s 判超时、重试一次后记成 failed，
> 既没有“等它慢慢跑”的机制，也没有“事后跟进/验收”的机制。
> 本文给出可落地的长任务生命周期设计，按 P0/P1/P2 分期。

## 实施状态（2026-12-12）

- **P0 已实施**（A 时长档位 + B 保活语义 + 防撞车加固）：
  - `shared/protocol.js`：新增 `DURATION_CLASSES`（快速 5min/单次 30min、长任务 30min/2h、批量 60min/8h）与 `MAX_TASK_RUN_SEC=28800`；`normalizeTaskRequest` 接受 `durationClass`。
  - Hub：任务落盘 `durationClass`/`maxRunSec`；`_refreshTaskTimeout` 改用 `maxRunSec` 作总运行上限；PATCH 可改档位；下发 payload 带两字段；静默保活不再中断任务（只留在 ack 窗口内、禁止空转重派、设备侧不刷新进度时间）。
  - 设备：按 `maxRunSec` 计算 worker 硬上限（最长 8h）；新 attempt 到达时取消旧执行，避免两个 CLI 抢跑。
  - 前端：任务表单「时长档位」下拉 + 卡片档位徽标 + 任务详情显示单次上限。
  - 测试：`hub/test/duration-class.test.js`（3 例）+ `device-agent/test/executors.test.js`（maxRunSec 用例）+ 现有派发/超时/计划/UI 回归全绿。
- **P1（parked + 定期检查）与 P2（断点续跑）尚未实施**；`task_x2asycxl` 这类「CLI 卡在等待外部完成」的场景仍需 P1 才能真正闭环。

## 1. 现状与问题（已核实）

1. **只有单一超时窗口，没有时长档位**
   - 任务默认 `timeoutSec = 300`（`shared/protocol.js:41`，最小 30、最大 3600：`protocol.js:42-43`）。
   - 设备侧每发一次 progress/keepalive，Hub 就把超时窗口后移（`hub/lib/hub.js:7436-7455`）。
   - 但总运行上限被写死为 `min(60min, max(30min, timeoutSec*6))`（`hub.js:7441`）——300s 的任务最多活 30 分钟；
     模型下载、编译、装依赖这类“只需要时间”的任务很容易被误杀。
2. **设备侧还有一道更低的硬上限**
   - CLI worker 默认 `timeoutMs = 15 分钟`（`device-agent/cli-worker.js:42`）。
   - 执行器传给 CLI 的超时被夹在 5s–60min（`device-agent/lib/executors.js:773`）。
   - 也就是说：即使 Hub 愿意等 30 分钟，设备 15 分钟也会自己杀掉 CLI。
3. **超时重试是“从头再来”，还会和旧执行撞车**
   - `_timeoutTask` 清空 `output/progress` 后直接重排队（`hub.js:7576-7585`），没有断点。
   - 重试时先补发 `cancel_task`、随即重新派发（`hub.js:7564-7565`），设备侧没有“同 taskId 先杀旧执行再 ack”的约定；
     本次 `task_5ksy06ph` 第二次尝试 0.63s 就 failed，就是这个征候（第一次执行还没被彻底终止，第二次立即报错）。
4. **没有“等待外部完成”的任务状态**
   - 状态只有 `queued/assigned/running/waiting/completed/failed/cancelled/timeout`（`protocol.js:11-20`）。
   - 其中 `waiting` 表示“等主人回答”（`hub.js:7717-7719`），不是“等外部世界慢慢完成”。
   - 任务又常常 `goalId = null`、没有 thread 跟进，所以一旦超时，后续就断了。
5. **没有“验收”环节**
   - 设备已经注册了网页服务（`device.services`），但没有“拿服务/命令去验证任务是否真的完成”的机制；
     Hub 只能根据 CLI 的最终答复判定成败。
6. **`task_5ksy06ph` 复盘**
   - 09:30:24 创建并 ack，09:35:24 正好 300s 判超时 → 自动重试；09:35:24.9 第二次失败（0.6s），终态 failed。
   - 实际 G.Designer 上配置与注册都完成了——任务“做完了但没报告”，Hub 无从知道。

## 2. 设计目标

- **该等就等**：明确声明为长任务时，Hub/设备的超时与硬上限一起放大，不误杀。
- **等的时候不占设备**：进入 `parked`（等待外部）状态即释放并发槽位，可转而做别的任务。
- **有后续跟进**：parked 后按计划自动检查（服务探活/轻量检查任务），完成就关闭、失败才报错。
- **可验收**：完成必须带证据（HTTP 200/关键字、命令输出、产物路径），不再只看 CLI 的口头结论。
- **可续跑**：中断重试从断点继续，不重复做已完成步骤，也不和旧执行打架。

## 3. 方案

### A. 任务时长档位（P0）

`task.durationClass`：

| 档位 | timeoutSec 默认 | Hub 总运行上限 | 设备 CLI 上限 | 典型任务 |
| --- | --- | --- | --- | --- |
| `quick`（默认/兼容） | 300 | 30min（现状） | 15min | 问答、查资料、改代码 |
| `long` | 1800 | 2h | 30min | 模型下载、装依赖、构建 |
| `batch` | 3600 | 8h | 60min | 大规模采集、训练、迁移 |

实现点：

- `createTask` 按 `durationClass` 设默认 `timeoutSec`，并写 `task.maxRunSec`；`PATCH /api/tasks/:id` 可改。
- `_refreshTaskTimeout`（`hub.js:7441`）改为读 `task.maxRunSec || min(60min, max(30min, timeoutSec*6))`。
- 设备侧：`agent.js:_taskTimeoutMs`（`agent.js:963-966`）与 `executors.js:773` 的 clamp 上限跟随 `task.maxRunSec` 放宽；
  `cli-worker.js` 的 `timeoutMs` 改为可被任务覆盖（`requirements.cliTimeoutMs`）。
- 前端任务表单加“时长”下拉（快速/长任务/批量），任务卡片显示档位徽章。

### B. 保活信号修正（P0）

- Hub 已有 `{keepalive:true}` 协议（`hub.js:7808-7812`）：只续期、不写进度。
- 设备侧 `executors` 的 silent heartbeat（`executors.js:863-867`）目前只写本地进度、**不刷新** `lastProgressAt`（防挂死续命）。
  改为：silent heartbeat 同时向 Hub 发 `progress({keepalive:true})`，频率 `min(60s, timeoutSec/5)`。
  这样“进程在跑但长时间无输出”（模型下载、编译）不会触发 Hub 静默超时；本地 stall watchdog 仍是真卡死的判据。
- 保留“硬上限”：到达 `maxRunSec` 仍判超时，避免真的挂死。

### C. `parked`（等待外部完成）+ 定期检查（P1，核心）

- 新任务状态 `parked`（不占设备并发槽位，`ACTIVE` 之外的等待态）。
- 设备完成“本回合能做的部分”后回报：

  ```json
  { "parked": true, "reason": "等待 ollama pull 完成", "evidence": { "step": 3, "artifacts": [...] } }
  ```

  Hub 置 `task.status='parked'`，记录 `task.park = { reason, checkEverySec, deadline, verify, checks: [] }`，
  释放设备槽位、停掉超时计时器。
- 复用现成的 30s 扫描器 `runScheduledTasks`（`hub.js:6739`）注册 `nextCheckAt`，到点执行：
  1. `verify.type === 'service'`：从设备/Hub 侧对 `device.services` 里的条目做 HTTP 探活（2xx + 关键字）；
  2. `verify.type === 'command'`：生成轻量检查任务（继承 `threadId`，timeoutSec 120）回同设备执行；
  3. `verify.type === 'manual'`：只提醒主人确认。
  - 成功 → 原任务 `completed`，写 `task.evidence`；未完成 → 指数退避（1m→5m→15m→30m，封顶 1h）继续等；
    `deadline` 到 → `failed` 并通知。
- API：`POST /api/tasks/:id/park`（设备回报）、`POST /api/tasks/:id/park/complete|resume|cancel`（主人/系统操作）。
- 主人可在任务卡片直接点「继续执行 / 标记完成 / 放弃」。

### D. 验收证据与断点续跑（P1/P2）

- **验收**：`task.evidence = { checks:[{at, type, ok, detail}] }`；关闭 completed 必须至少一条 evidence。
  对部署类任务，默认加两条：`ollama list | grep qwen2.5-coder`、`GET http://<host>:<port><path>` 命中关键字。
- **断点**：设备把已完成步骤/产物写 `device-agent/.state/checkpoints/<taskId>.json`；
  Hub 重试时带 `resume` 摘要，指令前缀【续跑：已完成 1-3 步】，agent 可跳过。
- **防撞车**：设备收到同一 `taskId` 的新 assign 时，先终止旧 execution 再 ack；
  Hub 在 `cancel_task` 后等待 cancel-ack（例如 10s）再重派，避免“旧执行还在跑、新执行立刻报错”。

### E. UI 与提醒（P1）

- 任务列表状态徽章：`长任务`、`已挂起·等外部（下次检查 21:30）`。
- 注意力收件箱出现 parked 条目，带「继续/完成/放弃」动作；deadline 前 10 分钟提醒一次。
- 复用 `butler_stuck` 通知渠道；parked 本身不打扰。

## 4. 数据模型与兼容

新增任务字段（都要在 `hub.js` 的 `_restoreTask` / `taskToJson` / 持久化三处同步）：

```js
durationClass: 'quick' | 'long' | 'batch'
maxRunSec: number | null
park: null | { reason, checkEverySec, deadline, verify: { type, url?, command?, keyword? }, checks: [] }
evidence: null | { checks: [{ at, type, ok, detail }] }
resume: null | { step, checkpoint: string }
```

兼容：老数据缺省 `durationClass='quick'`、`maxRunSec=null`、`park=null`，行为与现状一致。

## 5. 分期与工作量

| 阶段 | 内容 | 预计 |
| --- | --- | --- |
| P0 | 时长档位 + 真实硬上限（Hub/设备/CLI 三处）+ silent keepalive + 重试防撞车 + 卡片徽章 | 2–3h |
| P1 | `parked` 状态 + 检查调度 + 服务探活验收 + 收件箱/通知 | 半天 |
| P2 | checkpoint 续跑 + 验收脚本库（ollama/服务/产物）+ 统计报表 | 1 天 |

## 6. 风险

- 放宽超时后，真卡死的任务占用槽位更久 → 靠本地 stall watchdog（`executors.js:871-882`）与 `maxRunSec` 双保险。
- parked 状态需要三处持久化同步，漏一处会导致 Hub 重启后挂起任务消失 → 加 restore 测试。
- 服务探活从 Hub 侧发起时，设备可能在内网不可达 → 优先让设备侧执行探活，Hub 只消费结果。

## 7. 对 `task_5ksy06ph` 的立即处置建议

1. 先跑一次“验收任务”（timeoutSec 180，走 hermes），检查：
   - `ollama list` 是否包含 `qwen2.5-coder:14b` 与 `qwen2.5-coder:7b`；
   - `OLLAMA_NUM_PARALLEL=1` 是否生效；
   - 编排脚本是否存在、`max concurrency: 1` 是否配置；
   - G.Designer 注册的服务是否返回 200。
2. 验收通过后把该任务标记 completed（或用「继续执行」补齐 final answer），避免列表里长期留一个 failed 的假记录。
3. 以后此类“装机/部署/大下载”任务创建时选 `durationClass='long'` 或 `batch`，并预留 parked 检查点。
