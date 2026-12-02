# 截图（可选）

本目录用于存放控制台 UI 截图（`desktop.png`、`mobile.png`、`mobile-tasks.png`、`apk-setup.png`）。

截图只用于展示，不参与构建；不要提交包含真实令牌或内网地址的截图。

## 有界截屏工具（推荐，2026-11-30 起）

不要再手写 `chrome --headless ... --virtual-time-budget ... --screenshot`：常开 SSE/长轮询页面会让虚拟时间不推进，导致进程永不退出。统一使用 `scripts/screenshot.js`（方案 A：CDP 控制 Chrome，零依赖）：

- **只用 Chrome**：显式传 Edge 会被拒绝（退出码 7）；以后也不要再用 Edge 做无头截屏。
- 整体硬超时（默认 20s），到点强制终止整个进程树并复核残留；页面有常开 SSE 也不影响。
- 每次运行使用唯一临时 profile（`%TEMP%\sb-shot-<uuid>`），成功/失败都会删除。
- 产物校验：文件存在、大小 > 1KB、修改时间晚于本次启动；不满足即失败并返回明确错误码。
- 同名任务单实例（输出路径即默认锁名），并发重复触发会快速失败（退出码 4）。
- 退出码：0 成功 / 2 超时 / 3 产物不合格 / 4 忙碌 / 5 启动或导航失败 / 6 无 Chrome / 7 拒绝 Edge / 8 清理失败 / 1 其他。

```powershell
# 终端 1：启动 mock 数据源（不占用 7317）
node hub/web/dev-server.js

# 终端 2：桌面
node scripts/screenshot.js --url "http://127.0.0.1:7399/?token=demo" --out screenshots/desktop.png --width 1440 --height 900

# 手机
node scripts/screenshot.js --url "http://127.0.0.1:7399/m?token=demo#status" --out screenshots/mobile.png --width 390 --height 844

# 手机 · 任务页
node scripts/screenshot.js --url "http://127.0.0.1:7399/m?token=demo#tasks" --out screenshots/mobile-tasks.png --width 390 --height 844
```

真实 Hub 截图把地址换成 `http://<hub>:7317/?token=<adminToken>`（例如每日复盘页 `#review`），并先 `node scripts/demo.js` 让设备在线。

APK 配置页截图（可选）：

```powershell
node scripts/screenshot.js --url "file:///C:/path/to/super-butler/android/assets/setup.html" --out screenshots/apk-setup.png --width 420 --height 900
```

## 孤儿巡检

Hub 启动时会立即巡检一次，之后每 10 分钟一次，只清理「本工具创建、启动超过 5 分钟」的无头 Chrome（命令行含 `--headless` 且 `--user-data-dir` 位于 `%TEMP%\sb-shot-*`），绝不按进程名全局杀。也可手动触发：

```powershell
node scripts/screenshot.js --sweep           # 单次巡检（--dry-run 只报告）
node scripts/screenshot.js --watch           # 周期巡检，Ctrl+C 结束
```

T1–T5 验收脚本：`node scripts/screenshot-acceptance.js`（需本机 Hub 在线；证据写入 `tmp/screenshot/acceptance-*`，记录写入 `task-records/<日期>/`）。
