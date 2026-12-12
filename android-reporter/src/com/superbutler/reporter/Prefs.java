package com.superbutler.reporter;

import android.content.Context;
import android.content.SharedPreferences;

/** 定位上报 App 的本地配置（SharedPreferences）。 */
public final class Prefs {
    /** 与 AndroidManifest.xml 的 versionName 保持一致（构建脚本会校验两者相同）。 */
    public static final String APP_VERSION = "0.1.1";

    public static final String HUB_URL = "hub_url";
    public static final String JOIN_CODE = "join_code";
    public static final String DEVICE_NAME = "device_name";
    public static final String DEVICE_ID = "device_id";
    public static final String DEVICE_TOKEN = "device_token";
    public static final String INTERVAL_MIN = "interval_min";
    public static final String RUNNING = "running";
    public static final String LAST_REPORT_AT = "last_report_at";
    public static final String LAST_REPORT_MSG = "last_report_msg";
    public static final String LAST_LOCATION = "last_location";
    public static final String RETRY_COUNT = "retry_count";
    public static final String LAST_RETRY_AT = "last_retry_at";

    public static final int DEFAULT_INTERVAL_MIN = 20;
    public static final int MIN_INTERVAL_MIN = 15; // 与 AlarmManager 周期下限一致，省电

    private final SharedPreferences sp;

    public Prefs(Context context) {
        this.sp = context.getSharedPreferences("reporter", Context.MODE_PRIVATE);
    }

    public String hubUrl() { return sp.getString(HUB_URL, "").trim(); }
    public String joinCode() { return sp.getString(JOIN_CODE, "").trim(); }
    public String deviceName() {
        String v = sp.getString(DEVICE_NAME, "").trim();
        return v.isEmpty() ? "爸妈的手机" : v;
    }
    public String deviceId() { return sp.getString(DEVICE_ID, "").trim(); }
    public String deviceToken() { return sp.getString(DEVICE_TOKEN, "").trim(); }
    public int intervalMinutes() {
        int m = sp.getInt(INTERVAL_MIN, DEFAULT_INTERVAL_MIN);
        return Math.max(MIN_INTERVAL_MIN, m);
    }
    public boolean running() { return sp.getBoolean(RUNNING, false); }
    public String lastReportAt() { return sp.getString(LAST_REPORT_AT, ""); }
    public String lastReportMsg() { return sp.getString(LAST_REPORT_MSG, ""); }
    public String lastLocation() { return sp.getString(LAST_LOCATION, ""); }

    public void saveHubUrl(String v) { sp.edit().putString(HUB_URL, v == null ? "" : v.trim()).apply(); }
    public void saveJoinCode(String v) { sp.edit().putString(JOIN_CODE, v == null ? "" : v.trim()).apply(); }
    public void saveDeviceName(String v) { sp.edit().putString(DEVICE_NAME, v == null ? "" : v.trim()).apply(); }
    public void saveDevice(String id, String token) {
        SharedPreferences.Editor e = sp.edit();
        e.putString(DEVICE_ID, id == null ? "" : id.trim());
        e.putString(DEVICE_TOKEN, token == null ? "" : token.trim());
        e.apply();
    }
    public void saveIntervalMinutes(int min) { sp.edit().putInt(INTERVAL_MIN, min).apply(); }
    public void setRunning(boolean v) { sp.edit().putBoolean(RUNNING, v).apply(); }

    public int retryCount() { return sp.getInt(RETRY_COUNT, 0); }
    public void setRetryCount(int n) { sp.edit().putInt(RETRY_COUNT, Math.max(0, n)).apply(); }
    public String lastRetryAt() { return sp.getString(LAST_RETRY_AT, ""); }
    public void setLastRetryAt(String iso) { sp.edit().putString(LAST_RETRY_AT, iso == null ? "" : iso).apply(); }
    public void saveLastReport(String at, String msg, String location) {
        SharedPreferences.Editor e = sp.edit();
        e.putString(LAST_REPORT_AT, at == null ? "" : at);
        e.putString(LAST_REPORT_MSG, msg == null ? "" : msg);
        e.putString(LAST_LOCATION, location == null ? "" : location);
        e.apply();
    }
}
