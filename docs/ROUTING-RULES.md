# 条件路由规则（Routing Rules）

BattleStar 的派发默认是「按需求匹配合适设备」。**路由规则**在这一步之前再加一层：
用户可以写一份 JSON 规则，让某类任务**固定落到某台设备 / 某个模型 / 某个技能**，
或者**自动展开成一条顺序流水线**（例如「本机程序员写 → 本机审查 → API 把关」）。

规则文件默认在 `hub/data/routing-rules.json`（`hub/data` 已被 `.gitignore` 忽略，
适合放本机专用规则）。文件按 mtime 热加载，保存后**下一条任务立即生效**，不需要重启 Hub。

也可以在建 Hub 时显式指定路径或直接传规则对象：

```js
new Hub({ dataDir, routingRulesFile: 'D:/conf/rules.json' });
new Hub({ dataDir, routingRules: [{ id: 'x', apply: { requirements: { tags: ['a'] } } }] });
```

## 1. 文件结构

```json
{
  "version": 1,
  "rules": [
    {
      "id": "coding-pipeline",
      "name": "写代码流水线",
      "enabled": true,
      "when": {
        "instruction": "(写|改|修|实现|重构).*(代码|脚本|功能)",
        "project": ["job-seeker"],
        "sources": ["user", "brain"],
        "minChars": 8
      },
      "apply": {
        "requirements": { "skills": ["programmer"], "tags": ["code"] },
        "priority": 4,
        "timeoutSec": 1800
      },
      "pipeline": {
        "workdir": "C:/work/{{taskId}}",
        "steps": [
          {
            "name": "本地编程",
            "instruction": "{{instruction}}\n用 programmer 技能实现，完成后贴出改动文件清单与关键 diff。",
            "requirements": { "skills": ["programmer"] },
            "timeoutSec": 3600
          },
          {
            "name": "本机审查",
            "instruction": "审查上一步的实现：正确性、边界、安全，列出必须修的问题。",
            "requirements": { "skills": ["code-review"] },
            "timeoutSec": 900
          }
        ]
      }
    }
  ]
}
```

也可以直接写数组 `[{ ...rule }]`。校验失败时接口返回 400 和具体错误列表。

### when（何时命中）

| 字段 | 说明 |
| --- | --- |
| `instruction` | 正则（不区分大小写），对任务指令做匹配 |
| `project` | 项目名精确匹配（数组，任一命中即可） |
| `sources` | `user` / `brain` / `plan` / `system`，不写表示全部 |
| `minChars` | 指令最短长度（过滤「好」「继续」之类的短语） |

按数组顺序匹配，**第一条命中的规则生效**。设备/模型配置写在规则里，任务本身不用改。

### apply（改派发需求）

- `apply.requirements`：可写 `deviceId`、`model`、`profile`、`skills`、`tags`、`project`、`hint`、`gateway`；
- `apply.priority`（1-5）、`apply.timeoutSec`（30-86400）；
- **只填空，不覆盖**：用户/大脑在任务里显式给了同名字段时以任务为准；`tags` 取并集。

### pipeline（顺序流水线）

命中带 `pipeline` 的规则时，不会把任务交给设备，而是建一个 `isPlan` 父任务，并按 `steps`
展开成顺序子任务（最多 6 步）：

1. 第 1 步立即派发；第 2 步起带 `planDependsOnTaskIds`，由依赖闸门挡住，**前一步结束才放行**；
2. 前一步结束时，Hub 把「状态 + 结果摘要（≤1500 字）+ 产物清单」注入下一步指令
   （`【上一步结果】…`），再放行；
3. 前一步失败时，后续步骤保持 queued（与长任务拆分的「卡点」语义一致），
   可以重试失败步骤后继续；
4. 全部步骤完成后父任务自动 completed，父任务输出里带子任务数量。

每步可用 `requirements` 指定设备/模型/技能；不写就继承任务本身的需求。
`workdir` 可以写模板，展开后作为 `【工作目录】` 追加到每一步指令里（不改变设备默认工作目录）。

### 模板变量

`{{instruction}}` 原任务指令、`{{workdir}}` 展开后的工作目录、`{{taskId}}` 父任务 id、
`{{goalId}}` 目标 id、`{{ruleId}}` 规则 id。认不出的变量原样保留，并在任务事件里列出。

## 2. 查看与编辑

```bash
# 读当前规则（含来源、是否存在、校验错误）
curl -H "x-butler-token: <adminToken>" http://127.0.0.1:7317/api/routing-rules

# 整体替换（写文件 + 热加载 + 广播 routing-rules.updated）
curl -X PUT -H "x-butler-token: <adminToken>" -H "content-type: application/json" \
  --data @hub/data/routing-rules.json http://127.0.0.1:7317/api/routing-rules
```

`GET` 返回 `file`、`source`（`inline` / `file` / `missing`）、`exists`、`updatedAt`、`errors`、`rules`。

## 3. 设备侧技能透传

带 `requirements.skills` 的任务会透传到设备代理：设备默认 `cli.skills` 与任务技能**合并去重**
后作为 `hermes chat --skills a,b,c` 传给 Hermes（设备默认在前）。所以规则里写
`requirements.skills: ["programmer"]` 就能让 Hermes 用该技能起会话，不需要改设备配置。

> 注意：设备代理的改动需要重启代理（Hub 的 `POST /api/system/restart` 会给在线设备下发
> `restart_agent`）才生效。

## 4. 陷阱

- **跨机器流水线拿不到文件**：不同设备的默认工作目录互不相通。跨设备时只能靠注入的
  `【上一步结果】` 传递上下文；要让后一步看到文件，把它固定到同设备（`deviceId` 或同一
  `skills`/`model`），或在第 1 步指令里要求把 diff/文件内容写进结果。
- **模型/技能没人声明 = 任务一直排队**：`requirements.model` / `skills` 会按设备能力硬匹配，
  规则里写的值必须是某台在线设备声明过的，否则任务 queued 到排队超时。
- **规则只对新建任务生效**：改规则不影响已建任务。
- **来源要收窄**：`when.sources` 不写时，夜间总结、目标跟进等系统任务也可能被展开成流水线，
  一般建议写 `["user","brain"]`。
- **步骤里的设备名不算数**：流水线子任务不解析「本机/某台机器」字样、也不做本地文件预检，
  设备只由步骤 `requirements` 决定（避免「在本机实现」把代码任务拽到没有 programmer 技能的母机）。
  要固定到某台机器，就在该步显式写 `"deviceId": "dev_xxx"`。
