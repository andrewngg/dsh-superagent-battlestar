# BattleStar · Multi-device AI butler

> **English** · [简体中文](README.zh-CN.md)

BattleStar is a **self-hosted orchestration hub for a household full of AI devices**. Each machine advertises what it can do; the hub routes tasks to the machine that can actually run them; your phone shows state, sends instructions and receives notifications.

A private, multi-device AI butler for DeepSeek Harness: capability-aware routing across your own machines, phones, ComfyUI rigs and CLI agents.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A518-339933)](package.json)
[![DSH Plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-4B67B4)](docs/DSH-PLUGIN.md)
[![Android](https://img.shields.io/badge/Android-8.0%2B-3DDC84)](dist/BattleStar-0.1.11.apk)

- 🧠 **Capability manifests** — every device registers its `models`, `profiles`, `gateways`, `skills`, resources and concurrency limits.
- 🟢 **Online detection** — 10s heartbeat, 30s TTL; offline work is re-queued automatically and devices come back online by themselves.
- 🎯 **Capability routing** — match on model, skill, profile, gateway and tags, combine with load and freshness, and explain *why* a device was chosen. On top of that, **dispatch affinity**: explicit device > task's original host > same-thread host > last successful project host > main machine. If the preferred host is offline or saturated the task waits in `queued` instead of losing project context.
- 📋 **Task lifecycle** — `queued → assigned → running → completed`, with progress, timeouts, cancel, retry, re-assign, trash/restore/purge and manual "mark as completed" for failed tasks.
- 👀 **Visible execution** — CLI workers stream steps ("running tool / subtask / step"), so a card shows the latest action instead of a vague "in progress".
- 🧩 **Long-task splitting** — long instructions or long timeouts are split by the main machine's planner into independently routable subtasks, with parallel groups, dependencies and pause-on-blocker semantics.
- 🧵 **Task threads** — continue a finished task and the next one inherits the previous instruction, output and error as context; CLI workers reuse the same session where possible.
- 💬 **Waiting for answers** — when a phone worker needs more information the task becomes "waiting for answer" instead of failing; reply from the app and it continues.
- 🗂️ **Task trash** — finished tasks can be moved to trash (whole thread + plan children), restored, or purged; the failed view offers **"Clear failed tasks"** in one click.
- 🛠️ **Developer Mode** — a "Dev" tab inside BattleStar talks to DeepSeek Harness through the DSH host `sessionController` and edits this repository on demand. Local hub-admin only, limited to the `super-butler` workspace.
- 📎 **Attachments** — up to 3 files per task (≤2 MB each, ≤4 MB total) from the phone or web console; workers write them next to the task and pass them to the executor.
- 📱 **Phone control app** — Android APK (WebView + native config) loads `/m`; it is a *controller* only, not a worker. Task progress and results appear as native notifications, including actionable alerts when something is stuck.
- 🏦 **Bank mode shortcuts (APK)** — with Shizuku, one gesture force-stops and disables Mika and removes its accessibility service; another restores it. Available as launcher long-press shortcuts and a Quick Settings tile (0.1.11).
- 🖥️ **Heterogeneous workers** — local CLI (Hermes / OpenCode / shell), ComfyUI, Ollama, HTTP services, and Android phones via [Mika](https://github.com/wangzan101/Mika).
- ⏰ **Reminders** — one-off / daily / weekly reminders with gentle or alarm-style native notifications via `AlarmManager`, surviving app kills and reboots.
- 🎯 **Goals** — long-running objectives with schedules, guidance notes, auto follow-up checks and a device pin (e.g. always run a goal on the phone).
- 🧠 **Autonomous brain** — periodically reads goals, tasks, proposals and device snapshots and outputs strict JSON decisions; can retry, continue, create or link tasks, with owner-ask escalation to the phone notification bar.
- 🧭 **Journal** — daily timeline of thoughts, work and milestones plus an automatic end-of-day summary.
- 🗣️ **Brainstorm** — multi-turn conversation with the butler brain, optionally grounded in goals, tasks, journal and local text files; any answer can be turned into a task.
- 🧬 **Soul / Skill** — editable personality (≤6000 chars) and working method (≤12000 chars) injected into every brain run, edited in the DSH plugin panel.
- 🧩 **DSH plugin** — sidebar dashboard (read-only), device overview, task stats and one-click open of the full web console; stores private API keys in Harness credentials.
- 🪶 **Zero runtime dependencies** — hub, worker agent and web client are plain Node.js; the APK is a WebView shell.

---

## 30-second demo

```bash
git clone https://github.com/andrewngg/dsh-superagent-battlestar.git super-butler
cd super-butler
node scripts/demo.js
```

This starts a hub plus three simulated devices (study workstation, living-room media box, Pixel phone), dispatches three sample tasks and prints:

```
Desktop console  http://127.0.0.1:7394/?token=demo-admin-token
Phone console    http://<LAN-IP>:7394/m?token=demo-admin-token
Join code        demo-join-code
```

Open either console to inspect device capabilities, task progress and routing explanations. `Ctrl+C` shuts everything down. For real devices see **Install** below.

## Screenshots

![Device dashboard](screenshots/1-device-dashboard.jpg)
*Device dashboard — main machine, phone worker and image workstation with live status.*

![Task history](screenshots/2-task-history.jpg)
*Task list — planner-split subtasks with per-step details.*

![Developer Mode](screenshots/3-developer-mode.jpg)
*Developer Mode — edit BattleStar through DeepSeek Harness.*

## Architecture

```mermaid
flowchart LR
  subgraph Phone["Phone controller"]
    APK["BattleStar APK<br/>WebView + JS Bridge"]
  end
  subgraph HubBox["Main machine (Hub)"]
    HUB["Hub core<br/>zero-dependency Node.js"]
    UI["Desktop / mobile console<br/>REST + SSE"]
    ST[("state.json")]
    HUB --- UI
    HUB --- ST
  end
  subgraph Workers["Workers"]
    CLI["CLI worker<br/>Hermes / OpenCode / shell"]
    COMFY["ComfyUI worker<br/>image / video generation"]
    OLLAMA["Ollama / HTTP worker"]
    MIKA["Phone worker · Mika<br/>Android agent (executes)"]
  end
  APK -->|"REST + SSE"| HUB
  UI --> HUB
  HUB -->|"register / heartbeat / long-poll / result"| CLI
  HUB --> COMFY
  HUB --> OLLAMA
  HUB -->|"Mika CLI / ADB or Wi-Fi"| MIKA
```

Design details: `docs/ARCHITECTURE.md`; wire contract: `docs/PROTOCOL.md`; comparison with `dsh-superagent-prototype`: `docs/SUPERAGENT-DIFF.md`.

### How a task reaches a device

```
instruction
  → normalize requirements (model / skills / profile / gateway / tags / deviceId)
  → filter out offline, disabled, saturated or incapable devices (reasons recorded)
  → score: 100 − 20×load + 15 explicit device + 5 capability tags + heartbeat freshness
  → dispatch run_task → ack → running → progress → result
  → no candidate? queue and retry when a device comes online or capabilities change
```

Each task stores `route.candidates` and `route.excluded`; both consoles show them so you can debug "why wasn't this sent to my device?".

## Install: main machine + workers

> **Roles can be confusing**
> - **Phone worker (Mika)** is a *worker*: it executes app/web tasks on an Android phone, driven by the hub.
> - **BattleStar APK / browser** is a *controller*: it only watches devices, sends instructions and reads progress.
>   Both can live on the same phone as different apps/roles.

Full step-by-step instructions live in **`docs/INSTALL.md`** (Chinese). Overview below.

### Main machine (Hub)

Requirements: an always-on machine (NAS / mini PC / old laptop; Windows, Linux or macOS) + Node.js ≥ 18 + a home LAN.

```bash
git clone https://github.com/andrewngg/dsh-superagent-battlestar.git super-butler
cd super-butler
node hub/server.js --port 7317 --host 0.0.0.0 --data-dir hub/data
```

The startup banner prints:

```
admin token   adm_...
join code     join_...
phone console http://<hub-ip>:7317/m?token=adm_...
local console http://127.0.0.1:7317/?token=adm_...
```

- Tokens and the join code live in `hub/data/state.json` (gitignored). Back it up; never commit it.
- Health check: `curl http://<hub-ip>:7317/api/health`.
- Open the console in a browser, or `/m?token=...` on a phone, or install the APK.
- Auto-start on boot (Windows Task Scheduler / systemd) is documented in `docs/INSTALL.md`.
- Optionally install the DSH plugin to get BattleStar inside DeepSeek Harness.

### Workers

Install Node.js ≥ 18 on every worker, clone this repo, pick an executor and register with the hub's join code:

```bash
node device-agent/agent.js \
  --hub http://<hub-ip>:7317 \
  --join-code <join-code> \
  --config device-agent/configs/<your-config>.json \
  --state-dir device-agent/.state/<device-name>
```

| Worker type | Executor | Template | Notes |
| --- | --- | --- | --- |
| **Local AI CLI** | `cli` | `device-agent/configs/cli-machine.example.json` | Hermes / OpenCode / shell; coding, research, office work |
| **ComfyUI** | `comfyui` | `device-agent/configs/comfyui-machine.example.json` | text2img, img2img, upscale, video; see `docs/SECOND-MACHINE.md` |
| **Phone worker (Mika)** | `mika` | `device-agent/configs/phone-mika.example.json` | Mika on the phone, `mika` CLI as a PC bridge; see `docs/MIKA-PHONE.md` |
| **Ollama / HTTP** | `ollama` / `http` | `device-agent/config.example.json` | local models or an existing agent service |
| **Demo** | `simulate` | — | no external service needed |

Workers auto-reconnect: if the configured hub IP stops responding, the agent scans the local `/24` for port `7317` and re-registers when it finds the hub. Cross-VLAN setups should use a DHCP reservation or hostname.

### Let an AI configure a worker

Send this to any command-capable AI agent on the worker machine; it will read `docs/WORKER-SETUP.md` and complete the setup:

```text
Read docs/WORKER-SETUP.md in this repository and configure this machine as a BattleStar worker, then register it with the hub.
Hub: http://<hub-ip>:7317
Join code: <JOIN_CODE>
Role: cli (or comfyui / mika / ollama / http)
Device name: <DEVICE_NAME>
Optional admin token (verification only): <ADMIN_TOKEN or empty>
Follow the steps and report in the format of section 7.
```

The worker only needs the hub URL, join code and role. It does **not** need its own IP/port: registration, heartbeat and task polling are all outbound requests from the worker.

### Phone controller (APK / browser)

- Browser: `http://<hub-ip>:7317/m?token=<admin-token>` — can be added to the home screen.
- APK: [`dist/BattleStar-0.1.11.apk`](dist/BattleStar-0.1.11.apk) (Android 8+, test-signed). Build/install notes: `docs/APK.md`.
- On first launch the APK scans the same Wi-Fi `/24` for a hub on port 7317; then just enter the admin token. Discovery can also be run manually.
- While tasks run the notification bar shows a progress notification; completions/failures push native alerts. Android 13+ needs notification permission.
- "Settings → Phone notifications (APK)" enables a persistent notification: task progress while busy, `X online · Y idle` otherwise.
- Reminders created in the console are scheduled natively by `AlarmManager`, surviving app kills and reboots; each reminder can be gentle or alarm-style.
- Decision notifications: when the brain needs the owner, the notification lists up to 3 options; tapping one writes the choice back to the hub.
- Bank mode (0.1.11): with Shizuku running and authorized, long-press the BattleStar icon for "enter bank mode" (freeze/disable Mika and clear its accessibility service) or "exit bank mode" (enable Mika, launch it, restore accessibility), or use the "Mika bank mode" Quick Settings tile.

### DSH plugin (optional, recommended)

`dsh-plugin/` is a DeepSeek Harness bundle. After installation a "BattleStar" item appears in the sidebar:

- read-only dashboard: hub status (running/stopped, origin, plugin-managed), online devices (nickname, status, load, last heartbeat), task stats and recent tasks; refreshed every 5s;
- "Restart Hub" works for both plugin-managed and externally started hubs by calling `POST /api/system/restart` (in-process re-exec loads new code); "Stop Hub" only stops a plugin-started process;
- One Hub per data directory: a second process pointed at the same `--data-dir` refuses to start with a clear error (lock file `hub.lock.json`); `/api/system/restart` hands the lock over seamlessly. This prevents two hubs from overwriting the same `state.json`, which makes tasks look stuck or lost;
- "Open console in browser" 302-redirects through the plugin route to the hub console with the admin token attached; task dispatch, device management and task details happen in the browser console;
- guide tab generates per-role setup commands with the current hub URL and join code pre-filled;
- settings tab stores the GitHub token and model API keys in **Harness credentials** (never in project files, never echoed);
- each configured token has a **Test token** button (GitHub `/user`; DeepSeek / Agnes / Doubao / OpenCode read-only `/models`), returning valid/invalid/unknown with latency;
- "Settings → Dev tools → Git Push" runs `git push` in the project repository on the hub machine (already-committed content only), showing repo/branch/remote/upstream and the output; routes are loopback-only.

Install:

```
plugin_manager(action: "install_bundle", target: "<abs>/super-butler/dsh-plugin")
```

`projectRoot` may be set in the plugin config, or via `SUPER_BUTLER_PROJECT_ROOT`. Details: `docs/DSH-PLUGIN.md`.

## Directory layout

```
super-butler/
├─ hub/                    # hub core (zero-dependency Node.js)
│  ├─ server.js            # CLI entry; prints tokens / join code / phone URL
│  ├─ lib/                 # registry, routing, tasks, HTTP, SSE, persistence, static files
│  ├─ web/                 # desktop + mobile console (no build step)
│  └─ test/                # hub tests
├─ device-agent/           # worker agent
│  ├─ agent.js             # register / heartbeat / long-poll / execute / report
│  ├─ cli-worker.js        # local CLI executor (Hermes / OpenCode / shell)
│  ├─ lib/                 # discovery / executors / hub-client / state ...
│  ├─ configs/             # worker templates (cli / comfyui / mika / examples)
│  └─ test/                # agent tests
├─ shared/                 # manifest normalization / matching / scoring
├─ dsh-plugin/             # DSH bundle: sidebar dashboard + private key settings
├─ android/                # APK project + manual build pipeline
├─ dist/                   # built artifacts: BattleStar-0.1.11.apk, icon-512.png
├─ scripts/                # demo.js / smoke-test.js / simulate-devices.js / screenshots
├─ docs/                   # INSTALL / WORKER-SETUP / PROTOCOL / ARCHITECTURE / DEPLOY / GIT-HISTORY-SANITIZE / APK / ...
├─ CREDITS.md
├─ LICENSE                 # MIT
└─ package.json            # npm scripts (no dependencies)
```

## API quick reference

```bash
# health
curl http://<hub-ip>:7317/api/health

# devices (admin token)
curl -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/devices

# create a task requiring the Word skill, priority 7
curl -X POST http://<hub-ip>:7317/api/tasks \
  -H "X-Butler-Token: <admin-token>" -H "Content-Type: application/json" \
  -d '{"instruction":"Turn this week household expenses into a Word report","requirements":{"skills":["office-docx"]},"priority":7}'

# task trash: move to trash / restore / purge
curl -X POST -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/tasks/<taskId>/trash
curl -X POST -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/tasks/<taskId>/restore
curl -X POST -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/tasks/<taskId>/purge

# live events (SSE)
curl -N "http://<hub-ip>:7317/api/events?token=<admin-token>"

# routing rules / pipelines: read or replace the rule set
curl -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/routing-rules
curl -X PUT -H "X-Butler-Token: <admin-token>" -H "Content-Type: application/json" \
  -d '{"rules":[{"id":"coding-pipeline","name":"…","when":{"instruction":"…"},"pipeline":{"git":{"mode":"auto"},"steps":[…]}}]}' \
  http://<hub-ip>:7317/api/routing-rules

# system self-restart (ask agents to restart, then re-exec the hub; running tasks are re-queued)
curl -X POST -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/system/restart

# goals: create one that is checked daily at 09:30
curl -X POST http://<hub-ip>:7317/api/goals \
  -H "X-Butler-Token: <admin-token>" -H "Content-Type: application/json" \
  -d '{"title":"Track my job search","description":"Summarize applications and interviews every week","schedule":{"type":"daily","time":"09:30"}}'

# check a goal now / read its linked tasks
curl -X POST -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/goals/<goalId>/check
curl -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/goals/<goalId>

# brain: state + decisions / settings / think now
curl -H "X-Butler-Token: <admin-token>" "http://<hub-ip>:7317/api/brain?decisions=10"
curl -X PATCH -H "X-Butler-Token: <admin-token>" -H "Content-Type: application/json" \
  -d '{"mode":"suggest","intervalSec":300}' http://<hub-ip>:7317/api/brain
curl -X POST -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/brain/think

# journal / brainstorm / mind
curl -H "X-Butler-Token: <admin-token>" "http://<hub-ip>:7317/api/journal?days=10&entries=50"
curl -X POST -H "X-Butler-Token: <admin-token>" -H "Content-Type: application/json" \
  -d '{"message":"Split my job-search goal into this week actions"}' http://<hub-ip>:7317/api/brainstorm/chat
curl -H "X-Butler-Token: <admin-token>" http://<hub-ip>:7317/api/mind

# reminders (dueAt is epoch ms; repeat none/daily/weekly; notifyStyle gentle|alarm)
curl -X POST http://<hub-ip>:7317/api/reminders \
  -H "X-Butler-Token: <admin-token>" -H "Content-Type: application/json" \
  -d '{"title":"Take medicine","note":"after dinner","dueAt":1794186000000,"repeat":"daily","notifyStyle":"gentle"}'
```

The console exposes the same actions. Full endpoints, payloads and scoring rules: `docs/PROTOCOL.md`.

## Tests & validation

```bash
# unit tests: hub + worker agent + shared protocol
node --test hub/test device-agent/test shared/test

# constrained sandbox (Node test runner cannot spawn child processes):
node --test --test-isolation=none hub/test/*.test.js device-agent/test/*.test.js shared/test/*.test.js

# DSH plugin protocol / rendering tests
node --test dsh-plugin/test

# end-to-end smoke: hub + 3 real agent processes + routing + offline/recovery
node scripts/smoke-test.js

# one-command demo
node scripts/demo.js

# live health monitor for coding machines (poll /api/snapshot)
node scripts/watch-coding-machine.js --interval 5
```

Current status on a clean checkout:

- **602/602** tests pass across `hub/test` (excluding the sandbox-blocked spawn-based integration case in `goal-target.test.js`), `device-agent/test` and `shared/test`;
- **dsh-plugin/test**: 48 cases (47 pass; 1 real `git push` integration test skips in constrained sandboxes and should pass normally);
- `scripts/smoke-test.js` covers register → capability routing → TTL offline → queued with `route.excluded` → auto-complete when a device returns → SSE first frame;
- APK static checks: `com.superbutler.app`, minSdk 26, targetSdk 36, versionCode 12, versionName 0.1.11, `apksigner` v1+v2+v3 and `zipalign` verified; the 0.1.11 Shizuku bank-mode action was also verified on an Android 15 device via ADB.

## Goals

Beyond one-shot tasks the console manages **long-running goals**: the hub automatically dispatches a follow-up task on schedule, asks the worker to check progress/risks/next steps, and writes the conclusions back to the goal timeline.

- create with title, description, schedule (**daily HH:mm** or **every N minutes/hours**) and optional task requirements;
- per-goal actions: **check now**, **pause** (skip next / pause one day / pause until a time / pause indefinitely), **resume**, **guidance** (append a direction that every later check receives), **stop**, **delete**;
- **pin a device**: a goal can require a specific worker (e.g. always run on the phone); goal-linked tasks are forced onto that device, and the pin overrides instruction-level device mentions;
- automatic checks scan due goals every 30s and dispatch the follow-up directly (autonomous — no manual approval step); a goal with a running check is skipped; missed checks during hub downtime are not back-filled; only decision-type events (owner questions, task questions, blocked authorizations) surface in the inbox for you;
- linked tasks and `linkedStats` (running / completed / failed / waiting / plan progress) are shown in the goal detail; tasks can be linked/unlinked manually.

## Journal

The **Journal** records the butler's thoughts, work and milestones as a daily timeline:

- every brain run, task completion, goal check, task link/unlink and plan blocker writes an entry;
- an end-of-day summary (default 23:30) answers what actually advanced, what is blocked and the top 1–3 next steps; it can be regenerated manually;
- falls back to a deterministic local summary when the model is unavailable;
- up to 800 entries / 180 days in `hub/data/state.json`; `GET/PATCH /api/journal`, `POST /api/journal/summary`.

## Brainstorm

A multi-turn conversation with the butler brain, grounded in goals, active/failed tasks, the last three days of journal and pending proposals:

- attach up to 6 text files or reference absolute paths / UNC paths on the hub machine; the hub reads them (refusing secrets and binaries) and injects them into the prompt;
- file/attachment mode automatically switches to DeepSeek if configured; normal chat uses the default model;
- sessions are auto-titled; up to 30 sessions × 200 messages, stored in `state.json`;
- any reply can be converted into a task (`priority=6`) optionally linked to a goal.

## Mind (Soul / Skill)

A stable personality and a reusable working method for the autonomous brain, edited in the DSH plugin panel:

- `soul` ≤6000 chars (values, tone, attitude to uncertainty and failure);
- `skill` ≤12000 chars (observe → find the main contradiction → evaluate → small reversible steps → review → ask);
- both are injected into every brain prompt, with per-field reset (`resetSoul`, `resetSkill`) and defaults shown in the UI; `GET/PATCH /api/mind`.

## Reminders

- one-off, daily or weekly reminders with a title, optional note, due time and notification style (**gentle** or **alarm**);
- delivered **only by the Android APK** via native `AlarmManager` + `BroadcastReceiver`; rescheduled after reboot/app upgrade; clicking opens the app on the Reminders tab;
- browsers can manage reminders but never fire notifications;
- Android 13+ needs notification permission; Android 12+ exact alarms need `SCHEDULE_EXACT_ALARM`, otherwise they degrade to inexact scheduling.

## Backtrace (task records)

Every task gets a Markdown record under `task-records/` (gitignored — may contain private task text and output):

```
task-records/
├── index.md                  # reverse-chronological index
└── 2026-11-08/
    └── task_bj0wjtmf.md      # full record
```

Each record contains the summary (status/device/attempts/timeout/duration/error), the full instruction, result output, an **event timeline with deltas**, timing breakdown, routing decision, parent/child links and relevant hub log lines. Records are refreshed on create/dispatch/progress/retry/timeout/finish and force-flushed before shutdown. `node scripts/export-task-records.js` can export offline; `BUTLER_RECORD_DIR` overrides the directory. The console can search, filter and download them.

## Task trash

Finished (completed / failed / timeout / cancelled) tasks can be moved to trash, keeping data and records but hiding them from daily views:

- trash is thread-aware: later tasks in the same thread and plan parents/children move together;
- default lists, stats and brain thinking ignore trashed tasks; `GET /api/tasks?includeTrashed=1` and `/api/snapshot` expose them;
- purge permanently deletes the thread and plan children, cleans goal references and removes the corresponding Markdown records (irreversible);
- the failed view offers **"Clear failed tasks (N)"**, which cancels still-active plan roots before trashing them.

## Dispatch affinity

The same job should go to the machine that already knows the context:

- **priority**: explicit `requirements.deviceId` (hard pin) > task's original host (`task.affinity`, for retries/continuations) > same-thread last host > **last device that successfully ran this project** > **main machine** (`settings.mainDeviceId`) > regular capability scoring;
- when the preferred host is offline or saturated the task stays `queued` with "affinity wait: …" until the host returns;
- project affinity is stored in `state.json` (`routing.projectAffinity`) and survives restarts;
- devices also earn **auto tags** for projects they have completed, and project labels used in task requirements become project aliases;
- a pinned device that merely lacks a tag is scored without tags, but missing models/skills still exclude it.

## Task pipelines (routing rules)

A routing rule can expand one task into a **pipeline**: a series of steps, each a normal task on a device, run one after another (a failed step stops the rest).

The built-in coding workflow is three steps: *develop on the coding machine → review on the same machine → accept and merge from the main machine*. The worker machine owns the repository work; the main machine only reviews and merges.

- **Repository**: with `pipeline.git.mode = "auto"` the hub creates a **private** GitHub repository (`battlestar-<task>`) through the main machine's `gh` login when the instruction does not name one; an explicit `github.com/<owner>/<repo>` is reused as-is. Every run gets a **one-time ed25519 deploy key** (write access) that is delivered to the worker and **deleted from the repository** when the pipeline finishes, fails or is cancelled.
- **No credentials in task bodies**: the private key is written to the worker's `git-keys/<task>.ed25519` and referenced in the instruction; the full detail view (`/api/tasks/:id?token=…`) is the only API that returns it. Snapshots, SSE and device views only expose `keySet`/paths.
- **Step routing**: a step's device is chosen from its own `requirements` (`skills`, `model`, `deviceId`); device names mentioned in the instruction, local-file preflight and the host-only guard are ignored for pipeline children (`ignoreMention`, `noPreflight`, `noHostGuard`), so a step asking for the `programmer` skill does not get pinned to the main machine.
- **Editing rules**: console → **Developer → Development pipeline** shows recent runs (repo link, branch, key state, per-step status) and a JSON editor that saves to `hub/data/routing-rules.json`; `GET/PUT /api/routing-rules` does the same over HTTP. Delete the file and restart to restore the built-in defaults.
- Details and troubleshooting: [`docs/ROUTING-RULES.md`](docs/ROUTING-RULES.md).

## Multilingual UI

- **Settings → System language**: Simplified Chinese (default) or English, stored in the hub and remembered per browser;
- switching applies immediately; raw task instructions, outputs and events stay as authored;
- English labels are translated during rendering (no flash of Chinese).

## Security

- Use it on a **home LAN or private VPN** only; never expose port 7317 directly to the internet — use Tailscale/WireGuard or a reverse proxy with HTTPS.
- Device registration requires a **join code**; consoles require an **admin token**; device tokens can only reach their own routes.
- The hub never executes code reported by devices; real executor command templates are configured by the device owner; `simulate` is available for testing.
- Tokens live in `hub/data/state.json` (gitignored); phone tokens stay in app-private SharedPreferences; user data is rendered as text to avoid XSS.
- Private keys for the DSH plugin go to Harness credentials when available, otherwise to `<dataDir>/plugin-secrets.json` (0600, under gitignored `hub/data/`).
- Mika keeps payment, OTP, login and phone-takeover steps behind human confirmation; remote tasks never auto-approve them.
- More: `docs/PROTOCOL.md`, `docs/DEPLOY.md`, `docs/GIT-HISTORY-SANITIZE.md` (脱敏与历史重写).

## Known limitations

- The hub is a single point of failure and must stay online; no tasks can be dispatched while it is down.
- Routing is **deterministic capability scoring + affinity**, not an LLM planner. Plan splitting supports parallel groups, linear dependencies and blocker pause, but not a general multi-device DAG scheduler.
- DSH/CLI interfaces vary by version; `dsh-cli` and `cli` executors use configurable command templates.
- ComfyUI images stay on the worker; results only contain paths.
- The APK is a WebView shell: self-signed HTTPS is rejected (home LAN should use http); task notifications depend on the page running, while reminders are native.
- Alarm-style reminders are high-priority notifications with alarm audio/vibration, not full-screen system alarms.
- Owner-ask notification actions are limited to 3 by Android; more options are available in the app's brain card.
- Device agents must run in a normal user session: inside a restricted file sandbox (e.g. DSH workspace-write), Hermes CLI cannot access `%LOCALAPPDATA%\hermes` and tasks fail fast. Restart the launcher from a normal shell.

## Roadmap

1. General multi-device subtask DAG scheduling (preemption, priorities, resource constraints).
2. Device artifact upload: preview ComfyUI outputs in the console and on the phone.
3. Deeper DSH integration: DSH Web API / plugin protocol.
4. Family members and per-role permissions (view / dispatch / manage).
5. Notifications & APK: mDNS/cross-subnet discovery, QR pairing, offline cache.

## License & credits

Released under **MIT** — see [LICENSE](LICENSE).

| Source | License | Usage |
| --- | --- | --- |
| [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) | MIT | Design inspiration (goal → authorization → execution → report), no code copied |
| [ccch1mneyyy/dsh-Go](https://github.com/ccch1mneyyy/dsh-Go) | AGPL-3.0 (brand/assets restricted) | Mobile interaction inspiration, no code/assets/names copied; independent implementation |
| [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | MIT | Runtime platform and plugin API |
| [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) | MIT | CLI executor (user-installed, not bundled) |
| [anomalyco/opencode](https://github.com/anomalyco/opencode) | MIT | Coding CLI executor (user-installed) |
| [ollama/ollama](https://github.com/ollama/ollama) | MIT | Local model runtime (user-installed) |
| [wangzan101/Mika](https://github.com/wangzan101/Mika) | Apache-2.0 | Phone AI agent, connected via CLI (user-installed) |
| [Comfy-Org/ComfyUI](https://github.com/Comfy-Org/ComfyUI) | GPL-3.0 | Image/video generation service (user-installed) |

Detailed third-party notices, build tooling and trademark notes: [CREDITS.md](CREDITS.md).

> The detailed docs under `docs/` are currently written in Simplified Chinese; this English README covers the product overview and the common workflows. Translations and corrections are welcome.
