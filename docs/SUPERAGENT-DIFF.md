# BattleStar × dsh-superagent-prototype 架构差异对照

> 对照基准：[deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（README 自述 research prototype，docs 000–008；部分文章设计是未来方向，未全部实现）。
> 对照对象：BattleStar 0.1.0（本仓库），含 P0 改动（版本化 Policy、自主任务 Mandate、注意力收件箱、Report 七态）。
> 结论会随实现变化，本文件以当前代码为准；原型侧以 docs 000/001/002/003/004/006/007/008 原文为准。

## 0. 一句话结论

**价值观同源，架构不同代。** 原型是「事件驱动 + 授权先行」的单仓库 coding agent 流水线（Source → Trigger → Thread → Eval → Ticket → Assignment → Executor）；BattleStar 是「主人驱动 + 能力编排」的多设备管家（Owner / Goal / Brain → Task → Device）。P0 补齐了原型 18 条一致性清单里最承重的三块（授权强度、注意力、报告语义），但领域模型仍缺 Source / Trigger / Thread / Eval / Ticket / Assignment / Subscription 一整条链。

这不是实现遗漏，而是两者问题域不同（见 §2）。按原型 §8 的 18 条清单逐条打分：**符合 2、部分符合 12、缺失 3、不适用 1**（§4）。

## 1. 三维总览

| 维度 | dsh-superagent-prototype | BattleStar（P0 后） | 判定 |
| --- | --- | --- | --- |
| 问题域 | 一个 GitHub 仓库的主动式 coding agent：监听消息 → 判断该不该做 → 开一个独立 agent session 去做 → 在原对话回报（PR） | 多设备 AI 管家：主人下指令 / 目标到点 / 大脑自省 → 挑一台能力匹配的设备执行 → 任务生命周期与结果跟进 | 不同代 |
| 触发源 | Source（GitHub 必装、Feishu 可选）产生的不可变 Trigger | 主人指令、Goal 定时器（到点先审批）、Brain 自主创建；**无外部事件摄入** | 缺事件链 |
| 授权模型 | Host 强制的 Policy + Mandate：默认 observe、强度 explicit/inferred、准入表、每条规则逐次裁定、revalidate | P0 的 Policy（模式/逐动作规则/版本）+ task.mandate（origin/strength/hand/hold/holdReason）；人工来源 explicit 放行、大脑来源 inferred 过策略 | 关键承诺对齐，维度更少 |
| 工作单元 | Ticket（只有 Eval 能创建） / Assignment（Ticket ↔ Executor 实例，重试=新 Assignment） | Task 单一实体（attempts 递增，重试复用同一 task，重派覆盖 assignedDeviceId） | 缺二分 |
| 执行隔离 | 一 Ticket 一 Executor Session（`worker-<ticket id>`）+ 一目录（`<stateDir>/work/<短名>`），prepare 一次 | 设备复用配置的 workdir / DSH session；无 per-task 目录 | 缺隔离 |
| 报告语义 | Report 七态：progress / waiting / ready / blocked / failed / dropped；只有最终 report 能结束 Ticket | P0 的 task.report 七态：Hub 按终态推导（completed→ready、failed/timeout→failed、cancelled→dropped），设备 progress/result/external-result 可显式覆盖 | 已补齐 |
| 注意力 | 面板只列需要人的事；Attention 实体；默认安静、健康态不占空间 | P0 收件箱五类（approval / question / owner_ask / blocked / failed）+ 全量仪表盘（运维视图） | 已补齐，尺度更宽 |
| 面板 | Overview / Source / Trigger / Eval / Execution / Settings，回答「现在有需要我的事吗 / 系统健康吗 / 一件工作的历史」 | Overview / Tasks / Brain / Goals / Reminders / Developer / Settings；P0 在 Overview 顶部加「需要你处理」 | 结构不同，意图一致 |
| Prompt | 团队三段（Communication / Ticket scope / Delivery requirements）+ skills + 可覆盖内置段；版本不可变、分层装配、外部文本只是数据 | soul.default.md（12 条判断准则）+ skill.default.md（11 步方法）+ 固定装配顺序；用户可编辑，无版本化分层 | 部分 |
| 存储与写者 | 单 SQLite `orchestrator.sqlite`，Engine 是 Trigger/Thread/Decision/Ticket/Assignment 唯一写者，一命令一事务；Effects 持久副作用队列 | 单进程 class Hub + `state.json`（临时文件 + rename 原子写）+ SSE；无 Engine 分层、无 effects 队列 | 部分 |
| 幂等与副作用 | 重复 receive → duplicate；重复 accept 只建一 Ticket；外发带 idempotency key；outbox 按 Ticket 会话保序 | 任务去重（前 60 字规范化）+ 重试预算；设备命令是内存队列，无持久 outbox / 发送重试保序 | 部分 |
| 适用场景 | 有人维护的开源仓库：issue/PR/评论驱动，7×24 无人值守 | 家庭 / 小团队多机：电脑与手机分工、能力路由、开发模式、提醒 | 不同 |

## 2. 为什么不可能「完全符合」：三处根因

1. **问的问题不同。** 原型问的是「这条消息该不该做成工作」（准入与授权），BattleStar 问的是「这件事该交给哪台机器做、做得怎么样」（调度与回报）。原型把人当「消息发送者」，BattleStar 把人当「主人」。
2. **触发源不同。** 原型的主入口是外部事件流（Source），BattleStar 的主入口是主人与目标（Goal/Brain），Roadmap 里也没有 Source。没有 Source，Trigger/Eval/Ticket/Subscription 这半条链就没有承载物。
3. **执行边界不同。** 原型一个 Ticket 独占一个 session 与目录、无人值守、终点是 PR；BattleStar 的设备是共享资源（同一台电脑跑多类任务），执行器是薄适配层，终点是 output 文本 / 附件 / 文件。

因此对照的意义不是「抄概念数量」，而是检查原型 §8 那些**承重承诺**（授权在 host 层、默认可收窄、人 stop 终局、报告诚实、面板不打扰）BattleStar 是否也有等价机制。P0 之后大部分有了。

## 3. 概念对照表

| 原型概念 | 原型职责 | BattleStar 对应物 | 状态 |
| --- | --- | --- | --- |
| Source | 事件流；持读取位点与 bot 身份；把事件翻译成 Trigger 与 Channel 引用 | 无（指令来自 owner / goal / brain） | 缺失 |
| Trigger | 不可变事件，幂等与审计单元 | 无（task 事件只是审计日志，不是准入单元） | 缺失 |
| Thread | 时间序对话，同一时刻至多一个 Eval，持 Subscription 与 Decision 历史 | `task.threadId` + `createFollowUp` + `replyToTaskId`（任务即线程） | 部分 |
| Correlation | 关联线程，只加语境不路由 | 无（`link_task` 只做目标关联） | 不适用 |
| Channel | 对外写侧（评论 / PR / 消息） | 设备命令队列、SSE、APK 通知 | 部分（无幂等 outbox） |
| Policy | 版本化评估规则 + 各 Source 的允许名单/同步/bot 名单/准入表 | `policy.js`（P0）：全局模式 + 逐动作规则 + 版本 + history | 部分（无 Source 维度、无准入表） |
| Eval | 无状态两层评估（gate + assessment），产出 Decision | 无（Brain 是「评估 + 行动」合一，不在准入链上） | 缺失 |
| Mandate | 授权凭证：Policy 版本 / 范围 / 强度 / 命中规则 / 发送者；不可变；revalidate | `task.mandate`（P0）：origin / action / strength / ruleId / policyVersion / hand / hold | 部分 |
| Ticket | 被授权的工作单元，只有 Eval 能创建；open → ended | Task（Hub 创建，状态机 queued…timeout） | 部分（无独立授权闸门实体） |
| Assignment | Ticket ↔ Executor 实例；重试=新 Assignment；只有最终 report 能结束 | `task.attempts`（重试复用同一 task，直接改字段） | 缺失 |
| Subscription | Ticket ↔ Thread 多对多；扇出绕过 gate、不授权；人可 stop | 无 | 缺失 |
| Executor | 独立 session + 独立目录，无人值守，工具集受限 | device-agent 执行器 + DSH session / workdir（共享，无隔离） | 部分 |
| Report | 七态，判断工作的真实状态 | `task.report` 七态（P0），推导 + 显式覆盖 | 已补齐 |
| Attention | 面板「需要人的事」的聚合单元 | `attention.js` + `/api/attention`（P0），五类聚合 + dismiss | 已补齐 |
| Engine | Trigger/Thread/Decision/Ticket/Assignment 唯一写者 | class Hub 单写者（内存状态 + state.json） | 部分（无分层与事务边界） |
| Effects / Outbox | 先存储后执行；退避重试、保序、健康 | 无持久 outbox（命令在内存队列，重启靠任务重新排队） | 缺失 |

## 4. 原型 §8 十八条一致性清单逐条打分

| # | 原型要求 | BattleStar 现状 | 判定 |
| --- | --- | --- | --- |
| 1 | 单一创建路径：Ticket 只能由 Eval accept 创建 | task 只能由 Hub 创建（`createTask` 单一入口），但没有 Eval 式准入闸门 | 部分 |
| 2 | 消息即数据：内容只是决策输入，不能改权限 | 指令文本只能触发任务，Hub 不执行任意代码；注入面在设备端执行器 | 部分 |
| 3 | 默认不主动：默认 observe | P0 支持 observe，但默认 auto（owner 系统与事件系统默认值取向不同） | 部分 |
| 4 | 强度三档：explicit / inferred / not admitted | P0 两档 explicit / inferred；无外部消息，因此无 not admitted | 部分 |
| 5 | bot 边界：只有名单内 bot 可 inferred，永不 explicit/stop | 无 bot 消息入口（设备 agent 是执行器不是消息源） | 不适用 |
| 6 | 幂等：重复 accept 只建一 Ticket；外发带 idempotency key | 任务级去重 + 重试预算；外发无 idempotency key / outbox | 部分 |
| 7 | 两种到达语义：Subscription 扇出绕 gate 不授权 | 无 Subscription | 缺失 |
| 8 | Mandate 封闭：不可变；结束不撤销；恢复前逐项 revalidate | P0 有 hand / hold / policyVersion；无逐项 revalidation，ticket 结束不复核 | 部分 |
| 9 | 人的 stop 终局 | 面板 cancel 是命令（立即生效）；无 thread 内 stop 语义 | 部分 |
| 10 | 一 Ticket 一 Session 一目录 | 设备共享 workdir / session | 缺失 |
| 11 | 无人值守 Executor：提问只走 human_action | 设备执行器无 ask_user_question；等待人用 waiting + question 字段 | 部分（意图一致，机制不同） |
| 12 | 主 Session 只路由不等待 | Hub 派发即返回；Brain 独立 tick，不阻塞；无「主 Session」实体 | 符合 |
| 13 | 人的消息优先：maxWorkers 外留一个 slot | 无消息通道概念；只有任务 priority | 缺失 |
| 14 | Prompt 分层不可越级 | soul / skill 两段模板 + 固定顺序；无版本化、无注入防护分层 | 部分 |
| 15 | Policy 变更温和传播：不取消在途工作 | P0 `updatePolicy` 只重裁 queued 自主任务，运行中不打断，broadcast + history | 符合 |
| 16 | 先存储后执行 | state.json 原子写 + 命令先入队；无持久 effects 队列 / 退避重试 / 保序 | 部分 |
| 17 | 面板只呈现需要人的事 | P0 收件箱只列需要人的五类；但仍保留全量仪表盘（运维健康视图） | 部分 |
| 18 | 可审计可扩展：reason code、policy version、不可变版本 | policy version + history、brain decisions 带 policyVersion；无 Engine 单写者 / SQLite / schema 只增 | 部分 |

统计：符合 2（12、15）· 部分符合 12（1、2、3、4、6、8、9、11、14、16、17、18）· 缺失 3（7、10、13）· 不适用 1（5）。

## 5. P0 补齐了什么（前后对照）

| 能力 | P0 前 | P0 后 | 对应原型条款 |
| --- | --- | --- | --- |
| Policy | 无；大脑动作白名单硬编码 | 版本化：全局 auto/observe、逐动作规则（启用 + auto/observe + note）、version + history、补丁校验、恢复容错 | 002 Policy；§8-18 |
| Mandate | 无；自主任务创建即执行 | `task.mandate`：origin / action / strength / ruleId / policyVersion / hand / hold；三处复核（createTask 盖章、routeTask 派发前、policy 变更时重裁 queued）；收件箱一键放行（explicit + hand.bypass） | 002 Mandate；§8-8 |
| Attention | 全量仪表盘，需要人只靠自己扫 | 五类收件箱：目标审批、等待回答、大脑提问、授权/依赖卡住、重试用尽失败；`GET /api/attention` + dismiss + SSE | 000「少打扰」；006 |
| Report | 只有任务 status，无结构化报告 | `task.report` 七态：Hub 推导 + progress/result/external-result 显式覆盖；任务卡显示报告 chip | 001 Report；003 |

## 6. 仍未做的（P1 / P2）

| 项 | 原型章节 | 价值 | 建议 |
| --- | --- | --- | --- |
| Task / Assignment 二分 | 003、007 | 重试、重启、并行可审计；「这次派发」与「这件事」分离 | P1 |
| 一任务一 session / 目录隔离 | 003 | 防止多任务在同一 workdir 互相污染 | P1（多设备场景要另设计设备 slot） |
| Source 试点（GitHub notifications，先 observe） | 001、007 | 补事件驱动入口，让「主动」有外部来源 | P1（当前无群组需求，可延后） |
| 外发 outbox + 幂等 key | 002、007 | 通道发送可靠、可重放 | P1 |
| Prompt 分层 / 版本 / 注入防护 | 004 | 多来源内容安全，团队/技能可维护 | P1 |
| Eval + Subscription | 001、002 | 真正的准入与扇出语义 | P2 |
| Engine 单写者 + SQLite | 007 | 事务边界、可测试、可扩展 | P2 |
| 多用户 / 家庭成员角色 | 001 rejected concepts、Roadmap | 多用户权限 | P2 |

## 7. 不必照搬的部分

- **外部事件 Source / Trigger**：BattleStar 的输入是主人与目标，不是仓库消息流；没有 Source，强行引入 Eval/Ticket 会变成空转。P1 若要试点，只做一个 Source、先 observe。
- **一 Ticket 一 Session 一目录**：多设备下设备是共享资源，原型假设「一个工作独占一台机器」。BattleStar 的等价物是设备 slot + 任务级 workdir，不能照抄。
- **面板只显示需要人的**：BattleStar 面板同时承担运维（设备在线、队列、失败排查）职责，全量健康视图与「需要你处理」并存是合理取舍；但打扰必须只在收件箱。
- **团队三段式 prompt**：soul / skill 是「人格 + 方法」，不是「多人团队协作规范」；可借鉴的是版本化与分层，而不是文案结构。

## 8. 最终判断

- **不是「完全符合」**：按 18 条清单只有 2 条完全符合、3 条缺失，差异集中在事件驱动准入链与执行隔离。
- **P0 后从「价值观相邻」变成「关键承诺对齐」**：授权在 host 层、策略可审计、人可一键放行、报告七态、注意力收敛——这五条是原型最承重的承诺，BattleStar 都有了等价机制。
- 判断标准仍是原型 000 的三句话：**尽量少占用人的注意力、只在值得说话时说话、为说出的结果负责**。P0 后这三条由机制保障（收件箱 / 授权 / 报告），事件链缺失影响的是「主动性的来源」，不影响「授权与注意力的正确性」。
