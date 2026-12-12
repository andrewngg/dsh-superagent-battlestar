package com.superbutler.reporter;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 短命前台服务：取一次「位置 + Wi-Fi + 电量」，POST 到 Hub，然后 stopSelf。
 * 每次运行秒级~分钟级，规避 Android 15 对常驻 dataSync 服务的超时回收。
 * 由 AlarmReceiver（周期）或 MainActivity（立即上报）触发。
 */
public class ReportService extends Service {

    private static final String TAG = "Reporter";
    private static final String CHANNEL = "reporter";
    private static final int NOTIF_ID = 1001;

    private Prefs p;
    private HandlerThread workerThread;
    private Looper workerLooper;
    private NotificationManager nm;

    @Override
    public void onCreate() {
        super.onCreate();
        p = new Prefs(this);
        nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        createChannel();
        workerThread = new HandlerThread("report-worker");
        workerThread.start();
        workerLooper = workerThread.getLooper();
    }

    private void createChannel() {
        NotificationChannel ch = new NotificationChannel(
                CHANNEL, "家人位置上报", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("周期性地取一次定位并回传给家庭 Hub");
        nm.createNotificationChannel(ch);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForegroundCompat(buildNotification("正在取定位…"));
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() { doWork(startId); }
        }, "report-run");
        t.start();
        return START_NOT_STICKY;
    }

    private void startForegroundCompat(Notification notif) {
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIF_ID, notif);
        }
    }

    private void doWork(int startId) {
        String hub = p.hubUrl();
        String deviceId = p.deviceId();
        String deviceToken = p.deviceToken();
        String summary;
        Location loc = captureLocation();

        String at = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US)
                .format(new Date(System.currentTimeMillis()));

        String wifiSsid = "";
        Integer wifiRssi = null;
        String wifiBssid = "";
        try {
            WifiManager wm = (WifiManager) getSystemService(WIFI_SERVICE);
            if (wm != null) {
                WifiInfo info = wm.getConnectionInfo();
                if (info != null) {
                    wifiSsid = safeSsid(info);
                    wifiRssi = info.getRssi();
                    String b = info.getBSSID();
                    if (b != null) wifiBssid = b;
                }
            }
        } catch (SecurityException se) {
            Log.w(TAG, "Wi-Fi 读取需要定位权限：" + se.getMessage());
        }

        Integer battery = readBatteryPercent();

        if (loc != null) {
            JSONObject payload = buildPayload(loc, wifiSsid, wifiRssi, wifiBssid, battery, at);
            if (payload == null) {
                summary = "位置数据构造失败（跳过）";
            } else {
                HubApi.Result res = HubApi.postLocation(hub, deviceId, deviceToken, payload);
                if (res.ok()) {
                    summary = String.format(Locale.US, "已上报 %.5f,%.5f%s",
                            loc.getLatitude(), loc.getLongitude(),
                            battery != null ? "  电量" + battery + "%" : "");
                } else if (res.status == -1) {
                    summary = "上报失败（网络）：" + res.error();
                } else {
                    summary = "上报失败 HTTP " + res.status + " " + res.error();
                }
            }
        } else {
            summary = "本次未取到位置（跳过上报）";
        }

        // 控制台刚下发「立即上报」时，命令会在此被取走（本次已上报，命令即完成）
        try {
            JSONArray cmds = HubApi.peekCommands(hub, deviceId, deviceToken);
            for (int i = 0; i < cmds.length(); i++) {
                JSONObject c = cmds.optJSONObject(i);
                if (c != null && "request_location".equals(c.optString("type"))) {
                    Log.i(TAG, "收到 request_location 命令（本次已上报）");
                    break;
                }
            }
        } catch (Exception ignored) {
        }

        p.saveLastReport(at, summary,
                loc != null ? String.format(Locale.US, "%.5f,%.5f", loc.getLatitude(), loc.getLongitude()) : "");
        nm.notify(NOTIF_ID, buildNotification(summary));
        stopSelf(startId);
    }

    private Location captureLocation() {
        LocationManager lm = (LocationManager) getSystemService(LOCATION_SERVICE);
        if (lm == null) return null;
        final CountDownLatch latch = new CountDownLatch(1);
        final Location[] holder = new Location[1];
        LocationListener listener = new LocationListener() {
            @Override
            public void onLocationChanged(Location location) {
                if (location != null) holder[0] = location;
                latch.countDown();
            }
            @Override
            public void onStatusChanged(String provider, int status, Bundle extras) {}
            @Override
            public void onProviderEnabled(String provider) {}
            @Override
            public void onProviderDisabled(String provider) {}
        };
        // 用 Looper 版 requestSingleUpdate（长期存在，兼容 minSdk 26）：回调落在 worker 线程。
        boolean any = false;
        any |= requestSingle(lm, LocationManager.GPS_PROVIDER, listener);
        any |= requestSingle(lm, LocationManager.NETWORK_PROVIDER, listener);
        any |= requestSingle(lm, LocationManager.PASSIVE_PROVIDER, listener);
        if (!any) return null;
        try {
            latch.await(25, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return holder[0];
    }

    private boolean requestSingle(LocationManager lm, String provider, LocationListener listener) {
        try {
            if (lm.isProviderEnabled(provider)) {
                lm.requestSingleUpdate(provider, listener, workerLooper);
                return true;
            }
        } catch (SecurityException ignored) {
        }
        return false;
    }

    private JSONObject buildPayload(Location loc, String ssid, Integer rssi, String bssid, Integer battery, String at) {
        try {
            JSONObject o = new JSONObject();
            o.put("lat", loc.getLatitude());
            o.put("lng", loc.getLongitude());
            if (loc.hasAccuracy()) o.put("accuracy", Math.round(loc.getAccuracy()));
            if (battery != null) o.put("battery", battery);
            JSONArray wifi = new JSONArray();
            if ((ssid != null && !ssid.isEmpty()) || rssi != null) {
                JSONObject w = new JSONObject();
                w.put("ssid", ssid == null ? "" : ssid);
                if (rssi != null) w.put("rssi", rssi);
                w.put("bssid", bssid == null ? "" : bssid);
                wifi.put(w);
            }
            o.put("wifi", wifi);
            o.put("at", at);
            return o;
        } catch (Exception e) {
            return null;
        }
    }

    private Integer readBatteryPercent() {
        try {
            Intent bat = registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (bat == null) return null;
            int level = bat.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = bat.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
            if (level < 0 || scale <= 0) return null;
            return (int) Math.round(100.0 * level / scale);
        } catch (Exception e) {
            return null;
        }
    }

    private String safeSsid(WifiInfo info) {
        try {
            String s = info.getSSID();
            if (s != null) return s.replace("\"", "");
        } catch (SecurityException ignored) {
        }
        return "";
    }

    private Notification buildNotification(String text) {
        Notification.Builder b = new Notification.Builder(this, CHANNEL)
                .setContentTitle("家人位置")
                .setContentText(text)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setOngoing(true)
                .setOnlyAlertOnce(true);
        return b.build();
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (workerThread != null) workerThread.quitSafely();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
