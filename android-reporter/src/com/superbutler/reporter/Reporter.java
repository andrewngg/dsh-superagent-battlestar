package com.superbutler.reporter;

import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.BatteryManager;
import android.os.Bundle;
import android.os.Looper;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 一次「取位置 + Wi-Fi + 电量 → POST 到 Hub」的完整实现。
 *
 * ReportService（前台服务，闹钟触发）与 ReportJobService（JobScheduler，回退/重试）共用这一份，
 * 保证两条触发路径的行为完全一致，不会出现「前台服务能报、作业报不了」的分裂实现。
 * 全部方法都在调用方的后台线程上同步执行。
 */
final class Reporter {

    private static final String TAG = "Reporter";

    /** 等一次定位回调的上限（秒）。 */
    private static final int LOCATE_TIMEOUT_SEC = 20;
    /** 允许回退到「最近已知位置」的最大陈旧度（毫秒）。 */
    private static final long LAST_KNOWN_MAX_AGE_MS = 30L * 60L * 1000L;

    /** 一次上报的结果。retryable 决定失败后是否安排重试。 */
    static final class Outcome {
        final boolean ok;
        final boolean retryable;
        final String summary;
        final String coords;
        final String at;
        final boolean commandServed;

        Outcome(boolean ok, boolean retryable, String summary, String coords, String at, boolean commandServed) {
            this.ok = ok;
            this.retryable = retryable;
            this.summary = summary == null ? "" : summary;
            this.coords = coords == null ? "" : coords;
            this.at = at == null ? "" : at;
            this.commandServed = commandServed;
        }
    }

    private Reporter() {
    }

    /** 执行一次上报。调用方负责线程与通知。 */
    static Outcome once(Context ctx) {
        Prefs p = new Prefs(ctx);
        String hub = p.hubUrl();
        String deviceId = p.deviceId();
        String token = p.deviceToken();
        String at = nowIso();

        if (hub.isEmpty() || deviceId.isEmpty() || token.isEmpty()) {
            return new Outcome(false, false, "未注册设备（缺少 Hub 地址 / 设备 ID / 设备令牌）", "", at, false);
        }

        // 1) 先取命令。Hub 的 GET /commands 会消费（splice）命令，取到即视为已送达；
        //    若本次上报随后失败，会安排重试把「立即上报」的意图补上，不会把命令丢掉。
        boolean requestLocation = false;
        JSONArray cmds = HubApi.takeCommands(hub, deviceId, token);
        for (int i = 0; i < cmds.length(); i++) {
            JSONObject c = cmds.optJSONObject(i);
            if (c != null && "request_location".equals(c.optString("type"))) requestLocation = true;
        }
        if (requestLocation) Log.i(TAG, "收到 request_location 命令，本次立即上报");

        // 2) 定位
        Location loc = captureLocation(ctx);
        if (loc == null) {
            String why = locationDisabled(ctx) ? "系统定位已关闭" : "本次未取到位置";
            return new Outcome(false, true, why + "（跳过上报）", "", at, requestLocation);
        }

        String coords = String.format(Locale.US, "%.5f,%.5f", loc.getLatitude(), loc.getLongitude());

        // 3) Wi-Fi / 电量
        WifiSample wifi = readWifi(ctx);
        Integer battery = readBatteryPercent(ctx);

        // 4) 上报
        JSONObject payload = buildPayload(loc, wifi, battery, at);
        if (payload == null) {
            return new Outcome(false, true, "位置数据构造失败", coords, at, requestLocation);
        }
        HubApi.Result res = HubApi.postLocation(hub, deviceId, token, payload);

        if (res.ok()) {
            StringBuilder sb = new StringBuilder();
            sb.append("已上报 ").append(coords);
            if (loc.hasAccuracy()) sb.append("  ±").append(Math.round(loc.getAccuracy())).append("m");
            if (battery != null) sb.append("  电量").append(battery).append('%');
            if (wifi.connected && !wifi.ssid.isEmpty()) sb.append("  Wi-Fi ").append(wifi.ssid);
            return new Outcome(true, false, sb.toString(), coords, at, requestLocation);
        }

        String detail;
        if (res.status == -1) {
            detail = "上报失败（网络）：" + res.error();
        } else if (res.status == 401 || res.status == 403) {
            detail = "上报失败：设备令牌无效（HTTP " + res.status + "），请重新注册";
        } else if (res.status == 404) {
            detail = "上报失败：Hub 上不存在该设备（HTTP 404），请重新用加入码注册";
        } else {
            detail = "上报失败 HTTP " + res.status + (res.error().isEmpty() ? "" : " " + res.error());
        }
        // 令牌失效类错误重试也没用，只有网络/服务端临时错误才重试。
        boolean retryable = res.status == -1 || res.status >= 500 || res.status == 429;
        return new Outcome(false, retryable, detail, coords, at, requestLocation);
    }

    // ------------------------------------------------------------------ 结果落地（两条触发路径共用）

    /**
     * 把一次上报的结果落到本地（状态展示）并安排重试。
     *
     * @param fromJob 由 ReportJobService 调用时为 true —— 此时是它自己在跑，不能取消自己这个作业
     */
    static void applyOutcome(Context ctx, Outcome o, boolean fromJob) {
        Prefs p = new Prefs(ctx);
        p.saveLastReport(o.at, o.summary, o.coords);
        if (o.ok) {
            p.setRetryCount(0);
            if (!fromJob) Scheduler.cancelOneShot(ctx);
            return;
        }
        if (!o.retryable) {
            p.setRetryCount(0);
            return;
        }
        int n = p.retryCount();
        if (Scheduler.scheduleRetry(ctx, n)) {
            p.setRetryCount(n + 1);
        } else {
            p.setRetryCount(0); // 阶梯用完，回到等下一个周期
        }
    }

    // ------------------------------------------------------------------ 定位

    static Location captureLocation(Context ctx) {
        LocationManager lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return null;

        Location cached = lastKnown(lm); // 30 分钟内的最近已知位置，作为兜底
        boolean gps = providerEnabled(lm, LocationManager.GPS_PROVIDER);
        boolean network = providerEnabled(lm, LocationManager.NETWORK_PROVIDER);
        if (!gps && !network) return cached; // 定位开关没开，只能给出旧位置

        final CountDownLatch latch = new CountDownLatch(1);
        final Location[] holder = new Location[1];
        LocationListener listener = new LocationListener() {
            @Override
            public void onLocationChanged(Location location) {
                if (location != null) holder[0] = location;
                latch.countDown();
            }

            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {
            }

            @Override
            public void onProviderEnabled(String provider) {
            }

            @Override
            public void onProviderDisabled(String provider) {
            }
        };

        int requested = 0;
        requested += requestSingle(lm, LocationManager.GPS_PROVIDER, listener);
        requested += requestSingle(lm, LocationManager.NETWORK_PROVIDER, listener);
        requested += requestSingle(lm, LocationManager.PASSIVE_PROVIDER, listener);
        if (requested == 0) return cached;

        try {
            latch.await(LOCATE_TIMEOUT_SEC, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }

        Location fresh = holder[0];
        if (fresh == null) {
            Log.i(TAG, "无实时定位回调，回退到最近已知位置：" + (cached != null));
            return cached;
        }
        // PASSIVE 可能立刻回一个很旧的点；哪个更新用哪个。
        if (cached != null && cached.getTime() > fresh.getTime()) return cached;
        return fresh;
    }

    private static int requestSingle(LocationManager lm, String provider, LocationListener listener) {
        try {
            if (lm.isProviderEnabled(provider)) {
                lm.requestSingleUpdate(provider, listener, Looper.getMainLooper());
                return 1;
            }
        } catch (SecurityException se) {
            Log.w(TAG, "无定位权限，跳过 provider " + provider);
        } catch (IllegalArgumentException ignored) {
            // 个别机型没有该 provider
        }
        return 0;
    }

    private static boolean providerEnabled(LocationManager lm, String provider) {
        try {
            return lm.isProviderEnabled(provider);
        } catch (Exception e) {
            return false;
        }
    }

    private static Location lastKnown(LocationManager lm) {
        Location best = null;
        long now = System.currentTimeMillis();
        for (String provider : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER}) {
            try {
                Location l = lm.getLastKnownLocation(provider);
                if (l == null) continue;
                if (now - l.getTime() > LAST_KNOWN_MAX_AGE_MS) continue;
                if (best == null || l.getTime() > best.getTime()) best = l;
            } catch (SecurityException ignored) {
            } catch (IllegalArgumentException ignored) {
            }
        }
        return best;
    }

    static boolean locationDisabled(Context ctx) {
        try {
            LocationManager lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
            if (lm == null) return true;
            return !lm.isProviderEnabled(LocationManager.GPS_PROVIDER)
                    && !lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
        } catch (Exception e) {
            return true;
        }
    }

    // ------------------------------------------------------------------ Wi-Fi / 电量

    private static final class WifiSample {
        boolean connected;
        String ssid = "";
        String bssid = "";
        Integer rssi;
    }

    private static WifiSample readWifi(Context ctx) {
        WifiSample s = new WifiSample();
        try {
            WifiManager wm = (WifiManager) ctx.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return s;
            WifiInfo info = wm.getConnectionInfo();
            if (info == null) return s;
            String ssid = info.getSSID();
            if (ssid != null) {
                ssid = ssid.replace("\"", "");
                if (!"<unknown ssid>".equalsIgnoreCase(ssid) && !"0x".equals(ssid)) s.ssid = ssid;
            }
            String bssid = info.getBSSID();
            if (bssid != null && !"02:00:00:00:00:00".equals(bssid)) s.bssid = bssid;
            int rssi = info.getRssi();
            // 127 是「不可用」的哨兵值
            if (rssi > -127 && rssi < 0) s.rssi = rssi;
            s.connected = info.getNetworkId() != -1 || !s.ssid.isEmpty();
        } catch (SecurityException se) {
            Log.w(TAG, "读取 Wi-Fi 被拒绝（需要 ACCESS_WIFI_STATE / 定位权限）：" + se.getMessage());
        } catch (Exception e) {
            Log.w(TAG, "读取 Wi-Fi 失败：" + e);
        }
        return s;
    }

    private static Integer readBatteryPercent(Context ctx) {
        try {
            Intent bat = ctx.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (bat == null) return null;
            int level = bat.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = bat.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
            if (level < 0 || scale <= 0) return null;
            return (int) Math.round(100.0 * level / scale);
        } catch (Exception e) {
            return null;
        }
    }

    // ------------------------------------------------------------------ 载荷

    private static JSONObject buildPayload(Location loc, WifiSample wifi, Integer battery, String at) {
        try {
            JSONObject o = new JSONObject();
            o.put("lat", loc.getLatitude());
            o.put("lng", loc.getLongitude());
            if (loc.hasAccuracy()) o.put("accuracy", Math.round(loc.getAccuracy()));
            if (battery != null) o.put("battery", battery);
            JSONArray arr = new JSONArray();
            if (wifi != null && (wifi.connected || !wifi.ssid.isEmpty() || wifi.rssi != null)) {
                JSONObject w = new JSONObject();
                w.put("ssid", wifi.ssid);
                if (wifi.rssi != null) w.put("rssi", wifi.rssi);
                w.put("bssid", wifi.bssid);
                arr.put(w);
            }
            o.put("wifi", arr);
            o.put("at", at);
            return o;
        } catch (Exception e) {
            return null;
        }
    }

    /** Hub 与协议层统一用 UTC ISO8601（带 Z），不能用本地时间贴个 Z。 */
    static String nowIso() {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        return f.format(new Date(System.currentTimeMillis()));
    }
}
