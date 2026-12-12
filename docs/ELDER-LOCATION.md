# 家人位置（老年定位上报）

为认知障碍（老人痴呆症）的家属提供「失联时可定位」的能力：在老人的安卓手机上装一个轻量的
**定位上报 App**，**不频繁**地把「位置 + 连接的 Wi-Fi + 电量」回传到家庭自建的 BattleStar Hub，
家属在控制台一页即可看到最近位置、轨迹、Wi-Fi 记录，并可一键请求「立即上报」。

> 设计原则：省电（低频、非精确闹钟、取不到位置就跳过）、隐私（数据只进自家 Hub，不经第三方）、
> 克制（只采位置/Wi-Fi/电量，不采麦克风/短信/通话/屏幕；不做反卸载/隐藏等对抗性功能）。

---

## 1. 组成

| 部件 | 位置 | 说明 |
| --- | --- | --- |
| 定位上报 App（老人手机） | `android-reporter/` | 注册为普通 BattleStar 设备，周期取一次定位并 `POST` 到 Hub。短命前台服务，省电、可过重启。 |
| Hub 位置通道 | `hub/lib/hub.js` + `hub/lib/http.js` | 新端点 `POST/GET /api/devices/:id/location`、`POST /api/devices/:id/location/ping`、`GET /api/location`；SSE `location` 事件；随 `state.json` 持久化。 |
| 控制台「家人位置」页 | `hub/web/location.html` | 零外部依赖：最新位置、轨迹（内嵌 SVG）、Wi-Fi、电量、「在地图打开」、「请求立即上报」。概览页有快速入口卡片。 |

> ⚠️ 本仓库 `hub/` 快照尚未包含位置通道（`grep -c location hub/lib/*.js` = 0，也没有 `location.html`），
> 表中 Hub 侧路径指的是**母机实际部署版本**。App 侧契约与 §7 一致，详见 §8。

数据流：

```
老人手机 ReportService ──(每 N 分钟, 或 ping 命令)──▶ Hub POST /api/devices/:id/location
                                                        │ 存 latest + 环形 history（state.json）
                                                        │ SSE 广播 location
家属手机/电脑 ◀── hub/web/location.html ◀──────────────┘
```

---

## 2. 构建与安装

### 2.1 构建 APK

工具链不随仓库提交（`.gitignore` 有 `toolchain/`），需自己准备 JDK 17 与 Android SDK
（build-tools 36 + platform android-36），放在 `<repo>/toolchain` 下：

```
toolchain/
  jdk/bin/java.exe                                  # JDK 17（Temurin 17 即可）
  android-sdk/build-tools/36.0.0/aapt2.exe          # build-tools 36
  android-sdk/platforms/android-36/android.jar      # platform android-36
```

装好后直接构建（无 Gradle / 无 Android Studio / 无 AndroidX：aapt2 + javac + d8 + jar + zipalign + apksigner）：

```powershell
powershell -ExecutionPolicy Bypass -File android-reporter/build-apk.ps1
# 工具链不在 <repo>/toolchain 时：
# powershell -ExecutionPolicy Bypass -File android-reporter/build-apk.ps1 -ToolchainDir D:\sdk-toolchain
# 或设环境变量 BUTLER_TOOLCHAIN=D:\sdk-toolchain
```

- **版本号唯一来源是 `android-reporter/AndroidManifest.xml`**（`versionCode` / `versionName`）：
  APK 文件名、badging 断言都从它派生，脚本还会校验 `Prefs.APP_VERSION` 与之一致。
- 签名密钥首次构建自动生成到 `android-reporter/keystore/reporter.keystore`（**不入库**）。
- 产物：`dist/FamilyLocationReporter-<versionName>.apk`（0.1.1 约 109KB，已签名并通过静态校验）。
- 脚本末尾的断言会核对包名、versionCode/versionName、minSdk/targetSdk、启动 Activity、
  `ACCESS_WIFI_STATE` / `RECEIVE_BOOT_COMPLETED` 权限、`apksigner verify`、APK 关键条目与体积上限；
  任一项不满足直接失败退出。

### 2.2 安装到老人手机

```bash
adb install -r dist/FamilyLocationReporter-0.1.1.apk
```

首次打开会请求：定位（粗+精）、通知权限。请全部允许，并点
**「请求豁免电池优化（推荐）」**——否则系统 Doze/省电可能把周期上报挂起。

---

## 3. 配置

1. **Hub 地址**：填主机的局域网地址 `http://<主机内网IP>:7317`（默认 7317）。
   - 老人**在家**时，连家庭 Wi-Fi 用局域网地址即可。
   - 老人**外出**时，手机不在家庭内网，需要一个**从外网可达**的 Hub 地址（见 §4）。
2. **加入码**：填 Hub 启动日志里的 `joinCode`。
3. **设备名称**：如「爸妈的手机」。
4. **上报间隔**：默认 20 分钟（下限 15，省电建议 20–40）。
5. 点 **「注册并连接 Hub」** → 成功会显示设备 ID。
6. 点 **「开启周期上报」**（会立即先报一次），然后可退出 App——
   周期闹钟 + 开机自恢复会继续运行，通知栏只保留一条安静的「家人位置」通知。

- **「立即上报一次（测试）」**：手动触发一次取定位 + 回传，验证链路。
- 家属在控制台点 **「请求立即上报」**：Hub 下发 `request_location` 命令，
  设备在下一次上报点（≤ 上报间隔，默认 20 分钟）取走命令并即时上报。
  设备离线时 `POST /api/devices/:id/location/ping` 返回 409（命令未入队），需等它下次上报后再点。

### 3.1 可靠性：重试、后台限制与前台服务类型（0.1.1）

- **失败重试**：上报失败（网络错误 / 5xx / 429）按 **5 → 15 → 60 分钟** 退避重试，最多 3 次，成功即清零。
  令牌失效（401/403）、设备不存在（404）这类「重试也没用」的失败不排队；
  只是这次没等到定位仍会重试（系统定位关闭时取位置会立刻跳过，重试很轻）。
- **后台限制兜底**：Android 12+ 从后台 `startForegroundService()` 可能被系统拒绝
  （非精确闹钟不在豁免名单）。此时记日志并改由 **JobScheduler 的一次性作业**执行同一次上报
  ——作业不是前台服务，后台执行合法——不会崩进程，也不会整轮丢掉。
- **前台服务类型**：`location`（后台取位置必需）+ `specialUse`（34+，避开 dataSync 的 6 小时/24 小时
  累计上限）；被系统/ROM 拒绝时按 `location|dataSync` → `dataSync` → 无类型逐级降级，
  并覆写 `onTimeout()` 优雅收尾而不是被系统杀进程。
- **取位置策略**：GPS/网络单次定位最多等 20 秒；系统定位关闭或没等到回调时，回退到 30 分钟内的
  「最近已知位置」；真的没有任何位置才跳过本次（省电优先，不硬等）。
- **命令与上报的顺序**：每次上报前先取走 Hub 的待处理命令（`GET /commands` 是「取出即删」，
  不是窥探），见到 `request_location` 就视为本次要服务的请求；若本次上报失败，重试会把这次请求补上。
- **状态可见**：主界面状态区展示运行状态、设备 ID、上次上报时间/结果、最近位置、待重试次数与版本号。

---

## 4. 外出时的可达性（关键）

定位上报的价值在「失联时在外」，而那时手机**不在家庭内网**。因此 Hub 必须从外网可达，
三选一（App 侧只需把「Hub 地址」换成对应公网入口即可，逻辑不变）：

- **Tunnel（推荐，全留自家）**：Tailscale Funnel / Cloudflare Tunnel / frp 把 `127.0.0.1:7317`
  映射到一个公网域名。App 填该域名。隐私最好，契合自建哲学。
- **公网云端点**：把 Hub 部署/反代到一台有公网 IP 的机器，或走动态 DNS。
- **家庭公网 IP + 动态 DNS**：路由器有公网 IP 时最省事；多为 NAT 后则不可行。

> 说明：本任务未启动任何常驻服务；Hub 是家里 7×24 常开的主机服务（既有能力），此处仅说明如何让它对外可达。

---

## 5. 法律与合规（务必先做）

- 定位一位无/受限民事行为能力的老人，**应有明确依据**：你是其**法定监护人**，或家人已**共同同意**
  并留痕。中国大陆通常由成年子女担任监护人（《民法典》监护），建议做一次**监护人确认/家庭决议**
  并留存，避免日后争议。
- 建议优先用**家庭控制的专用机/第二台手机**或**硬件 GPS 手环**，比在老人**主力机**上静默安装更稳妥
  （老人可能恢复出厂、误删，或系统更新后失效；专用设备故障可快速重装）。
- 本实现**刻意不做**：反卸载、root 驻留、隐藏进程、录音频/读短信/截屏等。这些不属于安全需求，
  且越界。如需更强抗失效，请走「专用设备 + 硬件 tracker 兜底」而非对抗性手段。

---

## 6. 控制台使用

- 概览页「家人位置」卡片 → 进入 `/location.html`（同源，自动带令牌；也可 `/?token=` 后手动开 `/location.html?token=`）。
- 每个上报设备一张卡：在线状态、最后心跳/上报时间、经纬度（点「地图」在 OSM/浏览器打开，需外网）、
  精度、电量、最近 Wi-Fi SSID/RSSI。
- 「查看轨迹」展开：内嵌 SVG 轨迹（绿点=最新）+ 最近 40 条时间线。
- 「请求立即上报」：下发 `request_location` 命令。

---

## 7. API（管理端需 `x-butler-token`；设备端需 `x-butler-device-token`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/devices/:id/location` | 设备上报位置。body：`{lat,lng,accuracy?,battery?,wifi?:[{ssid,rssi,bssid}],at?}`。 |
| GET  | `/api/devices/:id/location` | 读取该设备最新位置 + 轨迹（`?limit=N` 截断 history）。 |
| POST | `/api/devices/:id/location/ping` | （仅管理端）下发 `request_location` 命令，让设备即时上报。设备离线 → 409。 |
| GET  | `/api/location` | （仅管理端）列出所有已上报设备及其最新位置（控制台用）。 |
| SSE  | `/api/events` | `location` 事件：`{deviceId, location, historyCount, hubTime}`。 |

持久化：每设备 `latest` + 环形 `history`（默认上限 200 条，`locationHistoryCap` 可调），
随 `state.json` 保存/恢复。

---

## 8. 验证状态

**App 侧（android-reporter/，0.1.1，本机实测）**

- 工具链：JDK 17.0.21.1（Temurin）+ build-tools 36.0.0 + platform android-36，放在 `<repo>/toolchain`。
- 构建：`powershell -ExecutionPolicy Bypass -File android-reporter/build-apk.ps1` 一次通过，
  产出 `dist/FamilyLocationReporter-0.1.1.apk`，111,408 bytes。
- 签名：`apksigner verify --verbose` → v2 / v3 均 true，单签名者 `CN=Super Butler Reporter`
  （首次构建自动生成的测试 keystore，不入库）。
- 对齐：`zipalign -c -v 4` → `Verification successful`。
- badging：`package: name='com.superbutler.reporter' versionCode='2' versionName='0.1.1'`、
  `minSdkVersion:'26'`、`targetSdkVersion:'36'`、
  `launchable-activity: name='com.superbutler.reporter.MainActivity'`。
- dex：dexdump 列出 29 个类，含新增的 `Reporter` / `ReportJobService`。
- **未做真机验证**：本环境无安卓设备/模拟器。定位精度、各品牌 Doze 下的周期可靠性、外出可达性、
  以及前台服务类型在具体 ROM 上的降级行为，都需要在一台安卓真机上按 §3 走一遍。

**Hub 侧（重要，与 §1/§7 的差异）**

- 本仓库快照里**没有**位置通道的实现：`hub/lib/hub.js`、`hub/lib/http.js` 中 `location` 命中数为 0，
  `hub/web/location.html`、`hub/test/location.test.js` 均不存在，`package.json` 也没有
  `build:reporter-apk` 脚本。§1 / §7 描述的是**母机实际部署版本**的契约。
- 母机 `http://192.168.1.10:7317` 上的 Hub 确有该通道：`GET /api/location` 返回
  `401 {"code":"unauthorized","message":"缺少管理员令牌"}`（路由存在；不存在的路由返回 404）。
- 注册接口契约已用与 App 相同的请求体/请求头探活：假加入码返回
  `403 {"code":"forbidden","message":"加入码无效"}` —— 说明路由、`x-butler-join-code`
  头与 body 字段名都对得上。
- 结论：App 按 §7 契约实现；端到端「App → Hub → 控制台」联调必须在**部署了该通道的 Hub** 上做。
  Hub 端代码若要入库，需另行从母机取回（不在本次改动范围内）。

## 9. 下一步（可选）

- 离家地理围栏（FusedLocationProvider/Geofence）→ 出圈即触发「立即上报」+ 家属告警（可接 Telegram/通知）。
- 家属侧「实时轨迹回放」（已有 history，可在 location.html 加播放条）。
- 设备离线超过 N 分钟未上报 → 控制台自动提示「可能失联，去打电话 / 派硬件 tracker」。
- 把母机 Hub 的位置通道实现（端点 + `location.html` + `location.test.js`）回纳入库，让仓库自洽。

## 10. 变更记录

### 0.1.1（versionCode 2）— 补完未实现/不完整的点

| 文件 | 改动 |
| --- | --- |
| `AndroidManifest.xml` | 补 `ACCESS_WIFI_STATE`（缺它读 Wi-Fi 必抛 SecurityException）；新增 `ReportJobService`；版本升到 0.1.1 / code 2。 |
| `Reporter.java`（新） | 把「取位置 + Wi-Fi + 电量 + 上报 + 取命令」抽成唯一实现，供前台服务与作业共用；定位加「最近已知位置」兜底与更新优先；`at` 改为真正的 UTC ISO8601（原先用本地时间贴 `Z`）。 |
| `ReportService.java` | 前台服务类型改为 `location` 优先（后台取位置必需）并逐级降级；覆写 `onTimeout()`；失败按退避安排重试；通知加点击跳转、结果不再被随服务撤掉。 |
| `ReportJobService.java`（新） | JobScheduler 执行体：Android 12+ 后台拉起前台服务被拒时的回退，以及失败重试。 |
| `Scheduler.java` | 新增一次性作业调度（退避 5/15/60 分钟）与取消；周期闹钟保持非精确、下限 15 分钟。 |
| `AlarmReceiver.java` | 捕获 `ForegroundServiceStartNotAllowedException` 等启动异常，回退到作业而不是崩进程。 |
| `HubApi.java` | `peekCommands` → `takeCommands`（Hub 侧是「取出即删」）；关闭 HTTP 缓存，避免命令丢失/重复。 |
| `MainActivity.java` | 修状态区每次 `onResume` 追加导致重复行；修注册响应非 JSON 时的 NPE；改间隔后立即重排闹钟；显示权限缺失/重试次数/版本号；注册时同步 Hub 下发的 `joinCode`。 |
| `Prefs.java` | 新增版本常量、重试计数与上次重试时间。 |
| `build-apk.ps1` | 版本号从 manifest 派生（APK 名不再写死），断言 versionCode/versionName、`Prefs.APP_VERSION` 一致性、`minSdkVersion`、Wi-Fi 与开机自启权限。 |
| `docs/ELDER-LOCATION.md` | 修正构建说明（无 `npm run build:reporter-apk`）、补 §3.1 可靠性说明、重写 §8 验证状态并标注 Hub 侧代码不在本仓库。 |
