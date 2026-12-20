# Android APK：安装、使用与构建

产物：`dist/BattleStar-0.1.11.apk`（约 0.17 MB）
包名：`com.superbutler.app` · minSdk 26（Android 8.0+）· targetSdk 36 · versionCode 12 · versionName 0.1.11

App 名称：**BattleStar**（包名仍为 `com.superbutler.app`，可覆盖安装旧版）。
App 是一个轻量原生 WebView 壳：首次启动自动扫描局域网中的 Hub；发现后填管理员令牌，之后直接加载 `/m?token=...`。
所有设备/任务/指令功能都在 Hub 的 Web 控制台里，APK 负责安全保存配置、免 CORS 测试连接与快速进入。

---

## 1. 安装

### 方式 A：adb（推荐调试）

```bash
adb devices
adb install -r dist/BattleStar-0.1.11.apk
```

### 方式 B：手机直接安装

1. 把 APK 传到手机（微信文件传输 / 数据线 / 局域网 HTTP）。
2. 点击安装，系统提示「未知来源应用」时允许该来源。
3. 若手机安装过不同签名的旧测试包，先卸载旧版再安装（签名不同无法覆盖，卸载会清空应用配置）。

> 本 APK 使用**测试签名**（`android/keystore/superbutler.keystore`，alias/pass 均为 `superbutler`），
> 仅适合家庭内网自用；正式分发请替换为自己的发布签名并妥善保管 keystore。

## 2. 首次使用

1. 确保手机与 Hub 在同一 Wi-Fi / 内网（或已加入 Tailscale 等虚拟内网）。
2. 打开「BattleStar」，填写：
   - **Hub 地址**：`http://<Hub 内网 IP>:7317`，例如 `http://192.168.1.10:7317`
   - **管理员令牌**：Hub 启动日志里的「管理员令牌」（形如 `adm_...`）
3. 点「测试连接」——通过原生 `HttpURLConnection` 请求 `GET /api/health`，不依赖浏览器 CORS。
4. 点「保存并进入」→ WebView 加载 `<hub>/m?token=<token>`。

之后每次启动自动直连。加载失败会显示本地错误页，可「重试」或「修改配置」。
应用内「设置 → 退出连接」会清除本机保存的地址与令牌。

> Hub 地址必须是手机能直接访问的地址：不要填 `127.0.0.1`（那是手机自己）；
> Windows 防火墙首次运行需允许「专用网络」。

## 3. 自动发现母机

首次打开（或清除配置后）BattleStar 会自动扫描**同一 Wi-Fi 局域网**：

1. 读取手机当前 IPv4 地址与 `/24` 网段；
2. 并发请求该网段 `1..254` 的 `http://<ip>:<port>/api/health`；
3. 识别返回 `ok:true` 且带 `protocol` 的 Hub，显示“已发现母机”；
4. 只有一台时自动填入地址，用户只需填写管理员令牌；多台时点选。

- 端口默认 `7317`，可在配置页修改后重新扫描；
- Hub 必须监听 `0.0.0.0:7317`，不能只监听 `127.0.0.1`；
- Windows 防火墙需放行 7317（专用网络）：
  ```powershell
  # 管理员 PowerShell，只需执行一次
  New-NetFirewallRule -DisplayName "BattleStar Hub 7317" -Direction Inbound -Action Allow `
    -Protocol TCP -LocalPort 7317 -Profile Private,Domain
  ```
- 扫描只访问局域网 `/api/health`，不需要令牌、不会访问公网；手机和母机必须在同一 Wi-Fi/热点。

## 3.1 功能

- **状态**：在线/离线设备、负载、最后心跳、models / profiles / gateways / skills 能力标签。
- **指令**：输入自然语言指令，可选要求（模型 / 技能 / 目标设备 / 优先级 / 超时），发送后显示路由到哪台设备及原因；无匹配时显示排队与排除原因。
- **任务**：实时进度、输出、事件时间线、取消/重试。
- **任务通知**：
  - 任务进入 `queued / assigned / running` 时，手机通知栏出现**常驻进度条**（有百分比显示百分比，否则为不确定进度）；
  - 任务 `completed / failed / timeout / cancelled` 时更新为完成/失败通知；进度通知 30 分钟无更新、完成通知 10 分钟后自动消失（0.1.6 起：原生 `TaskNotificationTracker` 跟踪 + 快照对账兜底）；
  - 任务开始（第一次出现进度）与任务结束（完成/失败/超时/取消）时响一声系统通知音（0.1.7 起）：系统免打扰/静音模式自动不响，控制台「设置 → 任务提示音」可一键静音（Hub 设置 `taskSoundEnabled`，后台服务也会同步）；
  - Android 13+ 首次启动会请求通知权限；拒绝后可在系统设置中开启；
  - 点击通知回到 APK 控制台。
- **提醒通知**：
  - 在控制台「提醒」Tab（或 APK 内同一页面）创建一次性 / 每天 / 每周提醒后，APK 用原生 `AlarmManager` 排程，到点弹出系统通知；
  - 每条提醒可选**通知方式**：`gentle`（默认，普通系统提示音）走渠道「提醒」`butler_reminders`；`alarm`（闹钟）走渠道「提醒（闹钟）」`butler_reminders_alarm`，使用 `USAGE_ALARM` 闹钟铃音 + 长震动，并在锁屏可见；
  - 通知由 `ReminderReceiver` 发送，**App 被系统杀死、手机重启或 App 升级后仍会响**（开机/升级后从本地缓存重排）；
  - 点击通知回到 APK 并切到「提醒」Tab；重复提醒到点后自动计算下一次，并把触发结果回写 Hub（`POST /api/reminders/:id/fire`）；
  - Android 13+ 需通知权限；Android 12+ 精确闹钟需要 `SCHEDULE_EXACT_ALARM`，未授予时自动回退非精确闹钟（Doze 下可能延迟几分钟）；
  - 闹钟方式受系统勿扰模式、闹钟音量与通知渠道设置影响（渠道创建后音效/震动不可改）；
  - 浏览器打开提醒页只做管理，不会弹通知。
- **决策通知**（自主大脑需要主人拍板时）：
  - 前台服务每 5 秒读取 Hub 快照，发现 `brain.ownerAsk` 时用专用渠道「管家决策」`butler_decision`（高优先级）弹出「管家需要你决定」+ 问题正文；
  - 通知栏最多 3 个选项动作按钮，点选后由 `DecisionActionReceiver` 在后台 `POST /api/brain/owner-ask/choose`，成功即取消通知；失败保留、下一轮快照重试；
  - 没有选项时提供「打开决策」动作；点通知正文打开 App 并切到状态页、高亮「自主大脑」卡片；
  - 同一问题用签名去重，不会每 5 秒重复提醒；问题消失/已选择后自动取消通知。
- **常驻通知开关**（设置 → 手机通知（APK））：
  - 开启后由前台服务每 5 秒读取 Hub 快照；
  - 有进行中任务：显示任务指令、设备与进度条；
  - 没有任务：显示 `X 台在线 · Y 台待命`（待命 = 在线且空闲）；
  - 关闭开关会停止前台服务并移除常驻通知。
- **实时**：SSE 推送，断线自动重连；不可用时降级 5 秒轮询。
- **Mika 银行模式（0.1.11，需 Shizuku）**：长按桌面 BattleStar 图标选「进入银行模式（冻结 Mika）」/「退出银行模式（解冻 Mika）」，或在快捷设置添加「Mika 银行模式」磁贴；首次需在 Shizuku 弹窗中授权。冻结会强制停止并禁用 Mika、移除其无障碍服务；解冻会重新启用、启动 Mika 并恢复无障碍设置。手机重启后需要重新启动 Shizuku。

> 任务通知由 WebView 页面通过 `ButlerBridge.taskProgress / taskFinished` 驱动；常驻通知由原生前台服务轮询 Hub；两者在系统强行停止 App 后都会停止更新。0.1.6 起原生侧对任务通知做超时清理；0.1.7 起任务开始/结束提示音由原生播放，遵循系统免打扰与控制台静音开关。
> **提醒通知不同**：由原生 `AlarmManager` + `ReminderReceiver` 驱动，不依赖 WebView 页面，App 被杀/重启后仍有效；`notifyStyle` 决定使用普通提示音还是闹钟铃音+长震动。

## 4. 从源码构建

构建不依赖 Gradle / Android Studio / AndroidX，用 JDK + Android build-tools 手工流水线。

### 4.1 工具链

需要：

- **JDK 17**（Temurin 17 已验证：`jdk-17.0.21+9`）
- **Android build-tools 36.0.0**（`aapt2`、`d8`、`zipalign`、`apksigner`）
- **Android platform android-36**（`android.jar`）
- 可选：Python + Pillow（重新生成图标）

目录布局（可用环境变量 `BUTLER_TOOLCHAIN` 指向别处）：

```
toolchain/
├─ jdk/                              # JAVA_HOME 指向这里
├─ android-sdk/
│  ├─ build-tools/36.0.0/
│  └─ platforms/android-36/android.jar
└─ downloads/                        # 原始 zip（可保留）
```

下载参考（本机已验证可用）：

```powershell
# Temurin JDK 17 (Windows x64)
curl.exe -L -o toolchain/downloads/jdk17.zip "https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse"
# Android build-tools 36 + platform 36
curl.exe -L -o toolchain/downloads/build-tools_r36-windows.zip "https://dl.google.com/android/repository/build-tools_r36-windows.zip"
curl.exe -L -o toolchain/downloads/platform-36_r02.zip "https://dl.google.com/android/repository/platform-36_r02.zip"
```

解压后按上面布局重命名（build-tools 压缩包内顶层目录名可能是 `android-16`，platform 是 `android-36`）。

### 4.2 一键构建

```powershell
cd super-butler
powershell -ExecutionPolicy Bypass -File android\build-apk.ps1
```

脚本会：`aapt2 compile` → `aapt2 link` → `javac` → `d8` → `jar` 写入 `classes.dex` → `zipalign` → `apksigner sign`，
输出 `dist/BattleStar-0.1.11.apk`，并打印 badging、签名校验与大小。首次运行会自动生成测试 keystore。

可选参数：

```powershell
powershell -ExecutionPolicy Bypass -File android\build-apk.ps1 `
  -ToolchainDir "D:\android-toolchain" `
  -PythonExe "C:\Python311\python.exe"
```

图标单独重新生成：

```powershell
python android\generate-icons.py
```

> 构建脚本保存为 UTF-8 with BOM（Windows PowerShell 5.1 解析中文必需）。若另存为无 BOM，请用 `pwsh` 运行。

### 4.3 校验

```powershell
# 包名 / 版本 / SDK / launcher
toolchain\android-sdk\build-tools\36.0.0\aapt2.exe dump badging dist\BattleStar-0.1.11.apk

# 签名
toolchain\jdk\bin\java.exe -jar toolchain\android-sdk\build-tools\36.0.0\lib\apksigner.jar verify --print-certs --verbose dist\BattleStar-0.1.11.apk

# 对齐
toolchain\android-sdk\build-tools\36.0.0\zipalign.exe -c -v 4 dist\BattleStar-0.1.11.apk
```

本机实测（2026-11-21）：

| 检查 | 结果 |
| --- | --- |
| package / version | `com.superbutler.app` / versionCode 12 / versionName 0.1.11 |
| minSdk / targetSdk | 26 / 36 |
| 权限 | INTERNET / POST_NOTIFICATIONS / RECEIVE_BOOT_COMPLETED / SCHEDULE_EXACT_ALARM / FOREGROUND_SERVICE(_DATA_SYNC / _SPECIAL_USE) |
| 组件 | `MainActivity`（launcher）、`ButlerNotificationService`、`ReminderReceiver`(exported=false)、`BootReceiver`(exported=false) |
| apksigner verify | v1/v2/v3 有效 |
| zipalign | Verification successful |
| 体积 | 136,115 bytes |
| SHA256 | `0599DC680BE5E7BD2FFB562FB3667699A2F0501A91AB70BC5C8D1EB80B2CAA84`（重新构建会因打包时间戳不同而改变） |

## 5. 实现说明

- 单 Activity + WebView，纯 Java（无 Kotlin/AndroidX）。
- 首启加载 `file:///android_asset/setup.html`；配置保存到应用私有 `SharedPreferences`。
- JS Bridge：`getConfig / saveConfig / clearConfig / openDashboard / openSetup / testConnection / appVersion / toast / startDiscovery / getDiscovery / taskProgress / taskFinished / getNotificationSettings / setTaskSound / setPersistentNotification / syncReminders / getReminderStatus`；
  只在本地配置页与「已配置 Hub 的同主机页面」注入，方法内部再次校验来源，URL 仅接受 http(s)。
- 提醒：`ReminderScheduler`（本地 JSON 缓存 + `AlarmManager` 排程 + 双渠道创建）、`ReminderReceiver`（按 `notifyStyle` 选渠道发通知 + 本地推进 + `POST /api/reminders/:id/fire` 回写）、`BootReceiver`（开机/升级后重排）。通知 id 从 7500 起（任务 7300、常驻 7400），精确闹钟不可用时自动回退 non-exact。`gentle` 走 `butler_reminders`（普通提示音），`alarm` 走 `butler_reminders_alarm`（`USAGE_ALARM` 闹钟音 + 长震动）。
- 测试连接走原生 `HttpURLConnection`，避免 `file://` → `http://` 的 CORS 问题。
- WebView 开启 JS / DOM storage / 宽视口 / mixed content；UA 追加 `SuperButlerApp/0.1.11`。
- 错误页（加载失败）提供「重试 / 修改配置」；返回键可后退则后退，否则退出。
- targetSdk 36 已做 Android 15+ edge-to-edge insets 适配。

## 6. 故障排查

| 现象 | 处理 |
| --- | --- |
| 安装失败 `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | 手机上有不同签名的旧包，先卸载再装 |
| 测试连接失败 | Hub IP/端口不对；手机与 Hub 不同网段；Windows 防火墙未放行 7317 |
| 页面一直加载失败 | 用手机浏览器直接打开 `http://<hub>:7317/m?token=<token>` 排查网络；确认 Hub 在运行 |
| 页面能开但提示 401 | 令牌错误或已重置（Hub 删除 state.json 后令牌会变），在 App「设置」里更新令牌 |
| 页面功能正常但没有设备 | 设备代理未启动/加入码错误；到 Hub 控制台检查设备在线状态 |
| 杀进程后无法覆盖安装 | 用同一 keystore 重新构建（`android/keystore/` 不要丢失） |
| 提醒到点不响 | 检查系统通知权限（Android 13+）与「闹钟和提醒」权限；精确闹钟权限被撤销时会退化为非精确（可能延迟）；确认提醒在控制台为启用状态且 `dueAt` 在未来；闹钟方式还受勿扰模式与闹钟音量影响 |
| 提醒响了但控制台时间没变 | 手机到 Hub 的 `POST /api/reminders/:id/fire` 失败（网络/令牌）；下次页面加载、前台服务轮询快照或重新保存提醒后会校正 |
| 闹钟方式不够响 | 系统「闹钟和提醒」音量、勿扰例外、通知渠道 `butler_reminders_alarm` 的音效/震动设置；渠道创建后不可修改，需卸载重装或清应用数据才能改属性 |

## 7. 已知限制

- 自签名/私有 CA 的 HTTPS 会被 WebView 拒绝；家庭内网建议直接用 http（APK 已允许 cleartext）。
- 无服务端推送、离线缓存、下拉刷新、自适应图标、扫码配对（v1 范围）；任务通知依赖 WebView 页面运行，App 被系统彻底杀死后不再更新。**提醒通知例外**：由原生 `AlarmManager` 发送，不依赖页面；但精确闹钟权限被撤销时会退化为非精确（Doze 下可能延迟数分钟）。「闹钟」方式只是高优先级通知 + 闹钟铃音/长震动（非系统级闹钟 App，不会全屏），受勿扰模式/音量/渠道设置影响。
- 自动发现只扫描当前 Wi-Fi 的 `/24` 网段和指定端口；不同网段/VLAN 或防火墙拦截时需手动填写或放行 7317。
- 通知权限（Android 13+）需用户在首次启动时允许；未授权时任务与提醒照常排程/回写，只是不显示通知。
- 任务提示音（0.1.7+）：任务开始/结束由原生播放系统默认通知音；系统免打扰（勿扰）或静音模式自动不响，控制台「设置 → 任务提示音」可一键静音（`taskSoundEnabled`）。若系统未设置默认通知音则无声；任务通知渠道本身静音，用户对渠道的静音设置不影响独立播放的任务提示音。
- 决策通知栏最多 3 个动作按钮（Android 通知 actions 上限）；选项更多时点通知进入 App 的「自主大脑」卡片选择。
- 常驻通知依赖前台服务轮询 Hub（默认 5 秒）；Hub 不可达时通知会显示“无法连接 Hub”。
- **Android 15 前台服务超时**：系统对 `dataSync` 类型前台服务有 6 小时/24 小时运行上限，超时未停会抛 `ForegroundServiceDidNotStopInTimeException` 杀死整个 App（0.1.2 在真机上即因此反复闪退）。0.1.3 起常驻通知改用 `specialUse` 类型（`FOREGROUND_SERVICE_SPECIAL_USE`，Manifest 中声明 `dataSync|specialUse`，Android 10-13 回退 `dataSync`），并实现 `Service.onTimeout()` 兜底：即使系统触发超时也只会优雅停止服务、移除常驻通知，不再崩溃。
- 无 AndroidX，UI 依赖系统 Material 主题。
- 本机无 Android 真机/模拟器，仅完成静态校验与代码审查；首次真机安装后建议按第 2 节点验一遍。
