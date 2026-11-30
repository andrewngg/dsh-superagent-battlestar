package com.superbutler.app;

import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * 「卡住提醒」通知上的动作按钮接收器（exported=false，只由本应用通知的 PendingIntent 触发）。
 *
 * <p>支持的动作：取消任务（POST /api/tasks/:id/cancel）、改派母机（PATCH /api/tasks/:id，
 * requirements.deviceId = 主电脑设备）、确认/拒绝目标跟进（POST /api/goals/:id/approve|reject）、
 * 稍后提醒（本地 snooze，30 分钟）、打开 App。</p>
 */
public class StuckActionReceiver extends BroadcastReceiver {

    public static final String ACTION = "com.superbutler.app.STUCK_ACTION";
    public static final String EXTRA_KIND = "kind";
    public static final String EXTRA_DO = "do";
    public static final String EXTRA_TASK_ID = "task_id";
    public static final String EXTRA_GOAL_ID = "goal_id";
    public static final String EXTRA_NOTIFICATION_ID = "notification_id";

    public static final String DO_OPEN = "open";
    public static final String DO_CANCEL = "cancel";
    public static final String DO_REASSIGN = "reassign";
    public static final String DO_SNOOZE = "snooze";
    public static final String DO_APPROVE = "approve";
    public static final String DO_REJECT = "reject";

    private static final String TAG = "SuperButlerStuckAction";
    private static final String PREFS_NAME = "butler_config";
    private static final String KEY_HUB = "hub_url";
    private static final String KEY_TOKEN = "admin_token";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (action != null && !ACTION.equals(action)) return;

        final String kind = intent.getStringExtra(EXTRA_KIND);
        final String doWhat = intent.getStringExtra(EXTRA_DO);
        final String taskId = intent.getStringExtra(EXTRA_TASK_ID);
        final String goalId = intent.getStringExtra(EXTRA_GOAL_ID);
        final int notifyId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, 0);
        if (kind == null || doWhat == null) return;

        final Context app = context.getApplicationContext();
        if (DO_OPEN.equals(doWhat)) {
            try {
                Intent open = new Intent(app, MainActivity.class);
                open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                open.putExtra("open_tab", "task".equals(kind) ? "tasks" : "goals");
                app.startActivity(open);
            } catch (Exception e) {
                Log.w(TAG, "open app from stuck alert failed", e);
            }
            return;
        }

        final PendingResult pendingResult = goAsync();
        Thread worker = new Thread(new Runnable() {
            @Override
            public void run() {
                boolean ok;
                try {
                    ok = perform(app, kind, doWhat, taskId, goalId);
                } catch (Exception e) {
                    Log.w(TAG, "stuck action failed", e);
                    ok = false;
                } finally {
                    try {
                        pendingResult.finish();
                    } catch (Exception ignored) {
                        // ignore
                    }
                }
                if (ok && notifyId != 0) {
                    NotificationManager nm = app.getSystemService(NotificationManager.class);
                    if (nm != null) {
                        try {
                            nm.cancel(notifyId);
                        } catch (Exception e) {
                            Log.w(TAG, "cancel stuck notification failed", e);
                        }
                    }
                }
            }
        }, "butler-stuck-action");
        try {
            worker.start();
        } catch (Exception e) {
            Log.w(TAG, "start stuck action worker failed", e);
            try {
                pendingResult.finish();
            } catch (Exception ignored) {
                // ignore
            }
        }
    }

    private static boolean perform(Context context, String kind, String doWhat,
                                   String taskId, String goalId) {
        if ("task".equals(kind)) {
            if (taskId == null || taskId.isEmpty()) return false;
            if (DO_CANCEL.equals(doWhat)) {
                boolean ok = request(context, "POST", "/api/tasks/" + taskId + "/cancel", new JSONObject());
                if (ok) StuckAlerts.markTaskHandled(context, taskId);
                return ok;
            }
            if (DO_REASSIGN.equals(doWhat)) {
                String mainPc = StuckAlerts.mainPcDeviceId(context);
                if (mainPc == null || mainPc.isEmpty()) {
                    Log.w(TAG, "reassign skipped: no main PC device known yet");
                    return false;
                }
                try {
                    JSONObject body = new JSONObject();
                    JSONObject requirements = new JSONObject();
                    requirements.put("deviceId", mainPc);
                    body.put("requirements", requirements);
                    boolean ok = request(context, "PATCH", "/api/tasks/" + taskId, body);
                    if (ok) StuckAlerts.markTaskHandled(context, taskId);
                    return ok;
                } catch (Exception e) {
                    Log.w(TAG, "reassign body failed", e);
                    return false;
                }
            }
            if (DO_SNOOZE.equals(doWhat)) {
                StuckAlerts.snoozeTask(context, taskId);
                return true;
            }
            return false;
        }
        if ("goal".equals(kind)) {
            if (goalId == null || goalId.isEmpty()) return false;
            if (DO_APPROVE.equals(doWhat)) {
                boolean ok = request(context, "POST", "/api/goals/" + goalId + "/approve", new JSONObject());
                if (ok) StuckAlerts.markGoalHandled(context, goalId);
                return ok;
            }
            if (DO_REJECT.equals(doWhat)) {
                boolean ok = request(context, "POST", "/api/goals/" + goalId + "/reject", new JSONObject());
                if (ok) StuckAlerts.markGoalHandled(context, goalId);
                return ok;
            }
            if (DO_SNOOZE.equals(doWhat)) {
                StuckAlerts.snoozeGoal(context, goalId);
                return true;
            }
            return false;
        }
        if ("hub".equals(kind)) {
            if (DO_SNOOZE.equals(doWhat)) {
                StuckAlerts.snoozeHub(context);
                return true;
            }
            return false;
        }
        return false;
    }

    private static boolean request(Context context, String method, String path, JSONObject body) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String hub = normalizeHub(prefs.getString(KEY_HUB, ""));
        String token = prefs.getString(KEY_TOKEN, "");
        if (hub == null || token == null || token.trim().isEmpty()) {
            Log.w(TAG, "skip request: hub not configured");
            return false;
        }
        HttpURLConnection conn = null;
        try {
            URL url = new URL(hub + path);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(8000);
            conn.setRequestMethod(method);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("X-Butler-Token", token.trim());
            if (body != null) {
                byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(payload.length);
                OutputStream os = conn.getOutputStream();
                os.write(payload);
                os.flush();
                os.close();
            }
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                Log.w(TAG, method + " " + path + " HTTP " + code);
                drain(conn.getErrorStream());
                return false;
            }
            drain(conn.getInputStream());
            Log.i(TAG, method + " " + path + " ok");
            return true;
        } catch (Exception e) {
            Log.w(TAG, method + " " + path + " failed", e);
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static void drain(InputStream input) {
        if (input == null) return;
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[2048];
            int read;
            while ((read = input.read(buffer)) >= 0) out.write(buffer, 0, read);
            input.close();
        } catch (Exception ignored) {
            // ignore
        }
    }

    private static String normalizeHub(String hub) {
        if (hub == null) return null;
        String value = hub.trim();
        if (value.isEmpty()) return null;
        if (!value.startsWith("http://") && !value.startsWith("https://")) value = "http://" + value;
        while (value.endsWith("/")) value = value.substring(0, value.length() - 1);
        return value.isEmpty() ? null : value;
    }
}
