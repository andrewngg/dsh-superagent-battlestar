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

```bash
# 工具链已随仓库提供（toolchain/），签名密钥首次自动生成（android-reporter/keystore/reporter.keystore）
npm run build:reporter-apk
# 产物：dist/FamilyLocationReporter-0.1.0.apk（约 100KB，已签名并通过静态校验）
```

> 与主 APK（`npm run build:apk`）同一套 aapt2+javac+d8+apksigner 流水线，独立包名
> `com.superbutler.reporter`，互不干扰。

### 2.2 安装到老人手机

```bash
adb install -r dist/FamilyLocationReporter-0.1.0.apk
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
  设备在下一个上报点取走命令并即时上报（若设备当前在线，响应很快；离线则等下次周期）。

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

- Hub 位置通道：`hub/test/location.test.js`（6 例）全过；全量 `hub/test` 553/553 通过。
- APK：`dist/FamilyLocationReporter-0.1.0.apk` 已构建、签名、通过 aapt2/apksigner 静态校验。
- 真机行为（定位精度、各品牌 Doze 下的周期可靠性、外出可达性）**需在一台安卓真机上按 §3 走一遍**；
  本环境无设备/模拟器，未做真机验证。

## 9. 下一步（可选）

- 离家地理围栏（FusedLocationProvider/Geofence）→ 出圈即触发「立即上报」+ 家属告警（可接 Telegram/通知）。
- 家属侧「实时轨迹回放」（已有 history，可在 location.html 加播放条）。
- 设备离线超过 N 分钟未上报 → 控制台自动提示「可能失联，去打电话 / 派硬件 tracker」。
