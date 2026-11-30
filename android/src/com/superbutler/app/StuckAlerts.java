package com.superbutler.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * 卡住流程提醒：不等人自己发现任务卡住，能在通知栏直接做决定。
 *
 * <p>由常驻通知服务每轮轮询调用 {@link #sync(Context, NotificationManager, JSONObject)}：
 * 从 Hub 快照里找出「排队/派发/执行/等待回答/设备离线/目标待确认」这些停住的流程，
 * 发一条带动作按钮的高优先级通知（取消任务 / 改派母机 / 确认目标 / 拒绝 / 稍后提醒 /
 * 打开 App）。动作按钮由 {@link StuckActionReceiver} 回写 Hub。</p>
 *
 * <p>通知 id 刻意避开任务通知段（TASK_NOTIFY_BASE 7300 + 10000），避免互相覆盖：
 * 任务卡顿 20000..20399，目标审批 20500..20599，Hub 断开 20600。</p>
 */
final class StuckAlerts {

    private static final String TAG = "SuperButlerStuck";

    static final String CHANNEL_ID = "butler_stuck";
    static final int TASK_ALERT_BASE = 20000;
    static final int TASK_ALERT_COUNT = 400;
    static final int GOAL_ALERT_BASE = 20500;
    static final int GOAL_ALERT_COUNT = 100;
    static final int HUB_ALERT_ID = 20600;

    private static final String PREFS_NAME = "butler_config";
    private static final String KEY_STATE = "stuck_alerts_state";
    private static final String KEY_MAIN_PC = "stuck_main_pc_id";

    /** 任务卡住阈值：宁可早提醒，也不要等人自己发现。 */
    private static final long WAITING_MS = 5L * 60_000L;
    private static final long QUEUED_MS = 15L * 60_000L;
    private static final long QUEUED_FAST_MS = 5L * 60_000L;
    private static final long ASSIGNED_MS = 5L * 60_000L;
    private static final long RUNNING_STALL_MS = 20L * 60_000L;
    private static final long TIMEOUT_GRACE_MS = 2L * 60_000L;
    /** 同一类提醒 45 分钟内不重复弹（换类别则立即弹）。 */
    private static final long RE_ALERT_MS = 45L * 60_000L;
    private static final long SNOOZE_MS = 30L * 60_000L;
    private static final long HUB_RE_ALERT_MS = 15L * 60_000L;
    private static final int MAX_NEW_ALERTS = 3;

    private StuckAlerts() {
    }

    static void ensureChannel(Context context, NotificationManager nm) {
        if (nm == null) return;
        try {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "BattleStar 卡住提醒", NotificationManager.IMPORTANCE_HIGH);
            channel.setDescription("任务卡住、目标待确认、Hub 失联时提醒，可直接在通知栏处理");
            channel.setShowBadge(true);
            // 保留系统默认提示音：系统免打扰开启时会自动静音
            nm.createNotificationChannel(channel);
        } catch (Exception e) {
            Log.w(TAG, "create stuck channel failed", e);
        }
    }

    // ------------------------------------------------------------------
    // 每轮轮询入口
    // ------------------------------------------------------------------

    static void sync(Context context, NotificationManager nm, JSONObject snapshot) {
        if (context == null || nm == null || snapshot == null) return;
        SharedPreferences prefs = prefs(context);
        long now = System.currentTimeMillis();
        JSONObject state = readState(prefs);
        JSONObject tasksState = optObject(state, "tasks");
        JSONObject goalsState = optObject(state, "goals");

        JSONArray tasks = snapshot.optJSONArray("tasks");
        JSONArray goals = snapshot.optJSONArray("goals");
        JSONArray devices = snapshot.optJSONArray("devices");
        Map<String, Boolean> online = new HashMap<>();
        if (devices != null) {
            for (int i = 0; i < devices.length(); i++) {
                JSONObject device = devices.optJSONObject(i);
                if (device == null) continue;
                online.put(device.optString("id", ""), device.optBoolean("online", false));
            }
        }
        String mainPc = resolveMainPc(snapshot);
        if (mainPc != null && !mainPc.isEmpty()) {
            prefs.edit().putString(KEY_MAIN_PC, mainPc).apply();
        }

        Set<Integer> keepTaskAlerts = new HashSet<>();
        Set<Integer> keepGoalAlerts = new HashSet<>();
        Set<String> presentTaskIds = new HashSet<>();
        Set<String> presentGoalIds = new HashSet<>();
        int posted = 0;

        // 目标待确认优先（这是需要立刻做决定的流程）
        if (goals != null) {
            for (int i = 0; i < goals.length() && posted < MAX_NEW_ALERTS; i++) {
                JSONObject goal = goals.optJSONObject(i);
                if (goal == null) continue;
                String goalId = goal.optString("id", "");
                if (goalId.isEmpty()) continue;
                presentGoalIds.add(goalId);
                JSONObject entry = ensureEntry(goalsState, goalId);
                JSONObject approval = goal.optJSONObject("pendingApproval");
                int alertId = goalAlertId(goalId);
                if (approval == null) {
                    if (entry.optLong("lastAlertAt", 0) > 0) {
                        nm.cancel(alertId);
                        put(entry, "lastAlertAt", 0L);
                        put(entry, "lastKind", "");
                    }
                    continue;
                }
                keepGoalAlerts.add(alertId);
                String approvalId = approval.optString("id", "");
                String sig = approvalId + "|" + goal.optString("updatedAt", "");
                if (!sig.equals(entry.optString("sig", ""))) {
                    put(entry, "sig", sig);
                    put(entry, "since", now);
                }
                long last = entry.optLong("lastAlertAt", 0L);
                long snooze = entry.optLong("snoozeUntil", 0L);
                if (now < snooze) continue;
                if (last > 0 && now - last < RE_ALERT_MS) continue;
                postGoalAlert(context, nm, goal, approval, alertId);
                put(entry, "lastAlertAt", now);
                put(entry, "lastKind", "goal_approval");
                posted++;
            }
        }

        // 任务卡顿
        if (tasks != null) {
            for (int i = 0; i < tasks.length(); i++) {
                JSONObject task = tasks.optJSONObject(i);
                if (task == null) continue;
                String taskId = task.optString("id", "");
                if (taskId.isEmpty()) continue;
                presentTaskIds.add(taskId);
                JSONObject entry = ensureEntry(tasksState, taskId);
                String status = task.optString("status", "");
                if (isTerminal(status) || task.optBoolean("archived", false) || task.optBoolean("trashed", false)) {
                    if (entry.optLong("lastAlertAt", 0L) > 0) {
                        nm.cancel(taskAlertId(taskId));
                        put(entry, "lastAlertAt", 0L);
                        put(entry, "lastKind", "");
                    }
                    continue;
                }
                String sig = status + "|" + task.optInt("attempts", 0) + "|" + progressSignature(task);
                if (!sig.equals(entry.optString("sig", ""))) {
                    put(entry, "sig", sig);
                    put(entry, "since", now);
                }
                long since = entry.optLong("since", now);
                String deviceId = task.optString("assignedDeviceId", "");
                boolean deviceOnline = deviceId.isEmpty() || !Boolean.FALSE.equals(online.get(deviceId));
                String kind = evaluateKind(task, status, since, now, deviceOnline);
                if (kind == null) {
                    if (entry.optLong("lastAlertAt", 0L) > 0) {
                        nm.cancel(taskAlertId(taskId));
                        put(entry, "lastAlertAt", 0L);
                        put(entry, "lastKind", "");
                    }
                    continue;
                }
                int alertId = taskAlertId(taskId);
                keepTaskAlerts.add(alertId);
                long last = entry.optLong("lastAlertAt", 0L);
                long snooze = entry.optLong("snoozeUntil", 0L);
                boolean due = now >= snooze && (last == 0 || now - last >= RE_ALERT_MS
                        || !kind.equals(entry.optString("lastKind", "")));
                if (!due) continue;
                if (posted >= MAX_NEW_ALERTS) continue;
                boolean canReassign = "queued_stuck".equals(kind) && mainPc != null && !mainPc.isEmpty();
                postTaskAlert(context, nm, task, kind, alertId, since, now, canReassign);
                put(entry, "lastAlertAt", now);
                put(entry, "lastKind", kind);
                posted++;
            }
        }

        // 已经恢复/消失的提醒要撤掉，避免「任务早做完了通知还在」
        cancelStale(nm, tasksState, presentTaskIds, keepTaskAlerts, true);
        cancelStale(nm, goalsState, presentGoalIds, keepGoalAlerts, false);
        pruneOld(tasksState, now);
        pruneOld(goalsState, now);
        saveState(prefs, state);
    }

    /**
     * 判断任务卡住类型；返回 null 表示没卡住。
     * since = 最近一次状态/进度变化的时间（用于「多久没动」）。
     */
    private static String evaluateKind(JSONObject task, String status, long since, long now, boolean deviceOnline) {
        if ("waiting".equals(status)) {
            return now - since >= WAITING_MS ? "waiting" : null;
        }
        if ("queued".equals(status)) {
            boolean offlineReason = reasonLooksOffline(task);
            long limit = offlineReason ? QUEUED_FAST_MS : QUEUED_MS;
            return now - since >= limit ? (offlineReason ? "queued_offline" : "queued_stuck") : null;
        }
        if ("assigned".equals(status)) {
            if (!deviceOnline) return "device_offline";
            return now - since >= ASSIGNED_MS ? "assigned_stuck" : null;
        }
        if ("running".equals(status)) {
            if (!deviceOnline) return "device_offline";
            long started = parseTime(task.optString("startedAt", ""), 0L);
            long timeoutSec = task.optLong("timeoutSec", 0L);
            if (timeoutSec > 0 && started > 0
                    && now - started > timeoutSec * 1000L + TIMEOUT_GRACE_MS) {
                return "timeout";
            }
            return now - since >= RUNNING_STALL_MS ? "running_stuck" : null;
        }
        return null;
    }

    // ------------------------------------------------------------------
    // 发通知
    // ------------------------------------------------------------------

    private static void postTaskAlert(Context context, NotificationManager nm, JSONObject task, String kind,
                                      int alertId, long since, long now, boolean canReassign) {
        String instruction = shorten(task.optString("instruction", "任务"), 120);
        String deviceName = task.optString("assignedDeviceName", "");
        String elapsed = elapsedLabel(now - since);
        String title;
        String text;
        if ("waiting".equals(kind)) {
            title = "任务在等你回答";
            JSONObject progress = task.optJSONObject("progress");
            String question = progress == null ? "" : progress.optString("question", "");
            text = instruction + (question.isEmpty() ? "" : "\n问：" + shorten(question, 100))
                    + "\n已等 " + elapsed + "，点通知直接处理";
        } else if ("queued_offline".equals(kind) || "device_offline".equals(kind)) {
            title = "任务卡在设备离线";
            String reason = routeReason(task);
            text = instruction + "\n" + (deviceName.isEmpty() ? "" : "设备：" + deviceName + " ")
                    + (reason.isEmpty() ? "设备不在线" : reason) + "（已 " + elapsed + "）";
        } else if ("queued_stuck".equals(kind)) {
            title = "任务一直排队没有派发";
            text = instruction + "\n已排队 " + elapsed + (routeReason(task).isEmpty() ? "" : "：" + routeReason(task));
        } else if ("assigned_stuck".equals(kind)) {
            title = "任务派发后没有进展";
            text = instruction + "\n已派给 " + (deviceName.isEmpty() ? "设备" : deviceName) + " " + elapsed + "，可能需要人工介入";
        } else if ("timeout".equals(kind)) {
            title = "任务超过预计时间仍未收尾";
            text = instruction + "\n" + (deviceName.isEmpty() ? "" : deviceName + " ") + "已超时，建议取消或改派";
        } else {
            title = "任务长时间没有进度";
            JSONObject progress = task.optJSONObject("progress");
            String message = progress == null ? "" : progress.optString("message", "");
            text = instruction + "\n最后进度" + (message.isEmpty() ? "" : "：" + shorten(message, 100))
                    + "，已 " + elapsed + " 没更新";
        }

        Intent open = openIntent(context, "tasks");
        PendingIntent contentIntent = PendingIntent.getActivity(context, alertId, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_error)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setContentIntent(contentIntent)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_REMINDER)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setShowWhen(true)
                .setWhen(now);
        String taskId = task.optString("id", "");
        int actionCode = alertId * 10;
        if ("waiting".equals(kind)) {
            PendingIntent openAnswer = PendingIntent.getActivity(context, actionCode, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            builder.addAction(android.R.drawable.ic_menu_view, "打开回答", openAnswer);
        } else if (canReassign) {
            builder.addAction(android.R.drawable.ic_menu_send, "改派母机",
                    broadcast(context, alertId, actionCode + 1, "task", StuckActionReceiver.DO_REASSIGN, taskId, null));
        }
        builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, "取消任务",
                broadcast(context, alertId, actionCode + 2, "task", StuckActionReceiver.DO_CANCEL, taskId, null));
        builder.addAction(android.R.drawable.ic_menu_recent_history, "稍后提醒",
                broadcast(context, alertId, actionCode + 3, "task", StuckActionReceiver.DO_SNOOZE, taskId, null));
        notifySafely(nm, alertId, builder);
    }

    private static void postGoalAlert(Context context, NotificationManager nm, JSONObject goal,
                                      JSONObject approval, int alertId) {
        String name = goal.optString("nickname", "").trim();
        if (name.isEmpty()) name = goal.optString("title", "长期目标");
        String reason = approval.optString("reason", "").trim();
        String text = "长期目标「" + shorten(name, 40) + "」的跟进需要你确认"
                + (reason.isEmpty() ? "" : "：" + shorten(reason, 100));
        Intent open = openIntent(context, "goals");
        PendingIntent contentIntent = PendingIntent.getActivity(context, alertId, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        String goalId = goal.optString("id", "");
        int actionCode = alertId * 10;
        Notification.Builder builder = new Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_more)
                .setContentTitle("目标跟进待确认")
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setContentIntent(contentIntent)
                .setAutoCancel(false)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_REMINDER)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setShowWhen(true)
                .setWhen(System.currentTimeMillis())
                .addAction(android.R.drawable.ic_menu_agenda, "确认",
                        broadcast(context, alertId, actionCode + 1, "goal", StuckActionReceiver.DO_APPROVE, null, goalId))
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "拒绝",
                        broadcast(context, alertId, actionCode + 2, "goal", StuckActionReceiver.DO_REJECT, null, goalId))
                .addAction(android.R.drawable.ic_menu_recent_history, "稍后提醒",
                        broadcast(context, alertId, actionCode + 3, "goal", StuckActionReceiver.DO_SNOOZE, null, goalId));
        notifySafely(nm, alertId, builder);
    }

    /** Hub 连续连不上时发一条，恢复后由 clearHubDown 撤掉。 */
    static void alertHubDown(Context context, NotificationManager nm) {
        if (context == null || nm == null) return;
        SharedPreferences prefs = prefs(context);
        JSONObject state = readState(prefs);
        JSONObject hub = optObject(state, "hub");
        long now = System.currentTimeMillis();
        long last = hub.optLong("lastAlertAt", 0L);
        long snooze = hub.optLong("snoozeUntil", 0L);
        if (now < snooze) return;
        if (last > 0 && now - last < HUB_RE_ALERT_MS) return;
        Intent open = openIntent(context, "overview");
        PendingIntent contentIntent = PendingIntent.getActivity(context, HUB_ALERT_ID, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_sync_noanim)
                .setContentTitle("连不上管家 Hub")
                .setContentText("后台连续多次连接失败，任务进度和提醒可能已经看不到，请检查母机/Hub 是否在运行")
                .setStyle(new Notification.BigTextStyle().bigText(
                        "后台连续多次连接失败，任务进度和提醒可能已经看不到，请检查母机/Hub 是否在运行"))
                .setContentIntent(contentIntent)
                .setAutoCancel(false)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_ERROR)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setShowWhen(true)
                .setWhen(now)
                .addAction(android.R.drawable.ic_menu_view, "打开 App", contentIntent)
                .addAction(android.R.drawable.ic_menu_recent_history, "稍后提醒",
                        broadcast(context, HUB_ALERT_ID, HUB_ALERT_ID + 1, "hub",
                                StuckActionReceiver.DO_SNOOZE, null, null));
        notifySafely(nm, HUB_ALERT_ID, builder);
        put(hub, "lastAlertAt", now);
        saveState(prefs, state);
    }

    static void clearHubDown(Context context, NotificationManager nm) {
        if (context == null || nm == null) return;
        SharedPreferences prefs = prefs(context);
        JSONObject state = readState(prefs);
        JSONObject hub = optObject(state, "hub");
        if (hub.optLong("lastAlertAt", 0L) > 0) {
            nm.cancel(HUB_ALERT_ID);
            put(hub, "lastAlertAt", 0L);
            put(hub, "lastKind", "");
            saveState(prefs, state);
        }
    }

    // ------------------------------------------------------------------
    // 通知栏动作的收尾（由 StuckActionReceiver 调用）
    // ------------------------------------------------------------------

    static void snoozeTask(Context context, String taskId) {
        if (taskId == null || taskId.isEmpty()) return;
        SharedPreferences prefs = prefs(context);
        JSONObject state = readState(prefs);
        JSONObject entry = ensureEntry(optObject(state, "tasks"), taskId);
        long now = System.currentTimeMillis();
        put(entry, "snoozeUntil", now + SNOOZE_MS);
        put(entry, "lastAlertAt", now);
        saveState(prefs, state);
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(taskAlertId(taskId));
    }

    static void snoozeGoal(Context context, String goalId) {
        if (goalId == null || goalId.isEmpty()) return;
        SharedPreferences prefs = prefs(context);
        JSONObject state = readState(prefs);
        JSONObject entry = ensureEntry(optObject(state, "goals"), goalId);
        long now = System.currentTimeMillis();
        put(entry, "snoozeUntil", now + SNOOZE_MS);
        put(entry, "lastAlertAt", now);
        saveState(prefs, state);
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(goalAlertId(goalId));
    }

    static void snoozeHub(Context context) {
        SharedPreferences prefs = prefs(context);
        JSONObject state = readState(prefs);
        JSONObject hub = optObject(state, "hub");
        put(hub, "snoozeUntil", System.currentTimeMillis() + SNOOZE_MS);
        saveState(prefs, state);
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(HUB_ALERT_ID);
    }

    /** 用户已在通知栏处理过（取消/改派/确认/拒绝），撤掉通知并冷却一段时间。 */
    static void markTaskHandled(Context context, String taskId) {
        if (taskId == null || taskId.isEmpty()) return;
        SharedPreferences prefs = prefs(context);
        JSONObject state = readState(prefs);
        JSONObject entry = ensureEntry(optObject(state, "tasks"), taskId);
        put(entry, "lastAlertAt", System.currentTimeMillis());
        put(entry, "snoozeUntil", 0L);
        saveState(prefs, state);
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(taskAlertId(taskId));
    }

    static void markGoalHandled(Context context, String goalId) {
        if (goalId == null || goalId.isEmpty()) return;
        SharedPreferences prefs = prefs(context);
        JSONObject state = readState(prefs);
        JSONObject entry = ensureEntry(optObject(state, "goals"), goalId);
        put(entry, "lastAlertAt", System.currentTimeMillis());
        put(entry, "snoozeUntil", 0L);
        saveState(prefs, state);
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(goalAlertId(goalId));
    }

    /** 服务停止时清掉所有卡住提醒，避免留下无人维护的通知。 */
    static void clearAll(Context context, NotificationManager nm) {
        if (context == null) return;
        SharedPreferences prefs = prefs(context);
        JSONObject state = null;
        try {
            state = new JSONObject(prefs.getString(KEY_STATE, "{}"));
        } catch (Exception e) {
            state = null;
        }
        if (state != null) {
            cancelKnown(nm, state.optJSONObject("tasks"), true);
            cancelKnown(nm, state.optJSONObject("goals"), false);
            JSONObject hub = state.optJSONObject("hub");
            if (hub != null && nm != null) nm.cancel(HUB_ALERT_ID);
        }
        prefs.edit().remove(KEY_STATE).apply();
    }

    static String mainPcDeviceId(Context context) {
        return prefs(context).getString(KEY_MAIN_PC, "");
    }

    static int taskAlertId(String taskId) {
        return TASK_ALERT_BASE + (String.valueOf(taskId).hashCode() & 0x7fffffff) % TASK_ALERT_COUNT;
    }

    static int goalAlertId(String goalId) {
        return GOAL_ALERT_BASE + (String.valueOf(goalId).hashCode() & 0x7fffffff) % GOAL_ALERT_COUNT;
    }

    // ------------------------------------------------------------------
    // 内部工具
    // ------------------------------------------------------------------

    private static void cancelStale(NotificationManager nm, JSONObject entries,
                                    Set<String> presentIds, Set<Integer> keepAlerts, boolean task) {
        if (entries == null || nm == null) return;
        try {
            List<String> remove = new ArrayList<>();
            Iterator<String> keys = entries.keys();
            while (keys.hasNext()) {
                String id = keys.next();
                if (presentIds.contains(id)) continue;
                JSONObject entry = entries.optJSONObject(id);
                if (entry == null) {
                    remove.add(id);
                    continue;
                }
                int alertId = task ? taskAlertId(id) : goalAlertId(id);
                if (entry.optLong("lastAlertAt", 0L) > 0 && !keepAlerts.contains(alertId)) {
                    nm.cancel(alertId);
                    put(entry, "lastAlertAt", 0L);
                    put(entry, "lastKind", "");
                }
            }
            for (String id : remove) entries.remove(id);
        } catch (Exception e) {
            Log.w(TAG, "cancel stale alerts failed", e);
        }
    }

    private static void cancelKnown(NotificationManager nm, JSONObject entries, boolean task) {
        if (nm == null || entries == null) return;
        try {
            Iterator<String> keys = entries.keys();
            while (keys.hasNext()) {
                String id = keys.next();
                JSONObject entry = entries.optJSONObject(id);
                if (entry == null) continue;
                if (entry.optLong("lastAlertAt", 0L) > 0) {
                    nm.cancel(task ? taskAlertId(id) : goalAlertId(id));
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "cancel known alerts failed", e);
        }
    }

    private static void pruneOld(JSONObject entries, long now) {
        if (entries == null) return;
        try {
            List<String> remove = new ArrayList<>();
            Iterator<String> keys = entries.keys();
            while (keys.hasNext()) {
                String id = keys.next();
                JSONObject entry = entries.optJSONObject(id);
                if (entry == null) {
                    remove.add(id);
                    continue;
                }
                long since = entry.optLong("since", 0L);
                if (entry.optLong("lastAlertAt", 0L) == 0L
                        && since > 0L && now - since > 7L * 24L * 60L * 60_000L) {
                    remove.add(id);
                }
            }
            for (String id : remove) entries.remove(id);
        } catch (Exception e) {
            Log.w(TAG, "prune alert state failed", e);
        }
    }

    private static PendingIntent broadcast(Context context, int notifyId, int requestCode, String kind,
                                           String action, String taskId, String goalId) {
        Intent intent = new Intent(context, StuckActionReceiver.class);
        intent.setAction(StuckActionReceiver.ACTION);
        intent.putExtra(StuckActionReceiver.EXTRA_KIND, kind);
        intent.putExtra(StuckActionReceiver.EXTRA_DO, action);
        if (taskId != null) intent.putExtra(StuckActionReceiver.EXTRA_TASK_ID, taskId);
        if (goalId != null) intent.putExtra(StuckActionReceiver.EXTRA_GOAL_ID, goalId);
        intent.putExtra(StuckActionReceiver.EXTRA_NOTIFICATION_ID, notifyId);
        return PendingIntent.getBroadcast(context, requestCode, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static Intent openIntent(Context context, String tab) {
        Intent intent = new Intent(context, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP
                | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        intent.putExtra("open_tab", tab);
        return intent;
    }

    private static void notifySafely(NotificationManager nm, int id, Notification.Builder builder) {
        try {
            nm.notify(id, builder.build());
        } catch (Exception e) {
            Log.w(TAG, "post stuck alert failed id=" + id, e);
        }
    }

    private static String resolveMainPc(JSONObject snapshot) {
        try {
            JSONObject settings = snapshot.optJSONObject("settings");
            String pinned = settings == null ? "" : settings.optString("mainDeviceId", "").trim();
            if (!pinned.isEmpty()) return pinned;
            JSONArray devices = snapshot.optJSONArray("devices");
            String firstPc = "";
            if (devices != null) {
                for (int i = 0; i < devices.length(); i++) {
                    JSONObject device = devices.optJSONObject(i);
                    if (device == null || isPhone(device)) continue;
                    String id = device.optString("id", "");
                    if (id.isEmpty()) continue;
                    if (hasTag(device, "本机")) return id;
                    if (firstPc.isEmpty()) firstPc = id;
                }
            }
            return firstPc;
        } catch (Exception e) {
            return "";
        }
    }

    private static boolean isPhone(JSONObject device) {
        String platform = device.optString("platform", "").toLowerCase();
        return "android".equals(platform) || "ios".equals(platform)
                || "iphone".equals(platform) || "ipad".equals(platform) || "harmonyos".equals(platform);
    }

    private static boolean hasTag(JSONObject device, String tag) {
        JSONArray tags = device.optJSONArray("tags");
        if (tags == null) return false;
        for (int i = 0; i < tags.length(); i++) {
            if (tag.equals(tags.optString(i, ""))) return true;
        }
        return false;
    }

    private static boolean reasonLooksOffline(JSONObject task) {
        String reason = routeReason(task);
        if (reason.isEmpty()) return false;
        String lower = reason.toLowerCase();
        return lower.contains("offline") || lower.contains("no matching")
                || reason.contains("离线") || reason.contains("不存在")
                || reason.contains("等待指定设备") || reason.contains("没有匹配")
                || reason.contains("not found") || reason.contains("未上线");
    }

    private static String routeReason(JSONObject task) {
        JSONObject route = task.optJSONObject("route");
        return route == null ? "" : route.optString("reason", "").trim();
    }

    private static String progressSignature(JSONObject task) {
        Object progress = task.opt("progress");
        StringBuilder sb = new StringBuilder();
        if (progress instanceof JSONObject) {
            JSONObject p = (JSONObject) progress;
            sb.append(p.optString("at", ""))
                    .append('|').append(p.optString("message", ""))
                    .append('|').append(p.opt("percent"));
        } else if (progress != null && progress != JSONObject.NULL) {
            sb.append(progress);
        }
        sb.append('|').append(task.optString("updatedAt", ""));
        return sb.toString();
    }

    private static boolean isTerminal(String status) {
        return "completed".equals(status) || "failed".equals(status)
                || "timeout".equals(status) || "cancelled".equals(status);
    }

    private static long parseTime(String iso, long fallback) {
        if (iso == null || iso.isEmpty()) return fallback;
        try {
            return Instant.parse(iso).toEpochMilli();
        } catch (Exception e) {
            return fallback;
        }
    }

    private static String shorten(String text, int max) {
        String value = text == null ? "" : text.trim().replace('\n', ' ');
        if (value.length() <= max) return value;
        return value.substring(0, Math.max(0, max - 1)) + "…";
    }

    private static String elapsedLabel(long ms) {
        long minutes = ms / 60_000L;
        if (minutes < 60) return Math.max(1, minutes) + " 分钟";
        long hours = minutes / 60L;
        long rest = minutes % 60L;
        return rest == 0 ? hours + " 小时" : hours + " 小时 " + rest + " 分钟";
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static JSONObject readState(SharedPreferences prefs) {
        try {
            JSONObject state = new JSONObject(prefs.getString(KEY_STATE, "{}"));
            optObject(state, "tasks");
            optObject(state, "goals");
            optObject(state, "hub");
            return state;
        } catch (Exception e) {
            JSONObject state = new JSONObject();
            optObject(state, "tasks");
            optObject(state, "goals");
            optObject(state, "hub");
            return state;
        }
    }

    private static void saveState(SharedPreferences prefs, JSONObject state) {
        try {
            prefs.edit().putString(KEY_STATE, state.toString()).apply();
        } catch (Exception e) {
            Log.w(TAG, "save alert state failed", e);
        }
    }

    private static JSONObject optObject(JSONObject parent, String key) {
        JSONObject value = parent.optJSONObject(key);
        if (value == null) {
            value = new JSONObject();
            try {
                put(parent, key, value);
            } catch (Exception ignored) {
                // ignore
            }
        }
        return value;
    }

    private static JSONObject ensureEntry(JSONObject entries, String id) {
        JSONObject entry = entries.optJSONObject(id);
        if (entry == null) {
            entry = new JSONObject();
            try {
                put(entries, id, entry);
            } catch (Exception ignored) {
                // ignore
            }
        }
        return entry;
    }
    /** JSONObject.put throws checked JSONException; an alert path must never crash the poller. */
    private static void put(JSONObject obj, String key, Object value) {
        try {
            obj.put(key, value);
        } catch (JSONException ignored) {
        }
    }

    private static void put(JSONObject obj, String key, long value) {
        try {
            obj.put(key, value);
        } catch (JSONException ignored) {
        }
    }

    private static void put(JSONObject obj, String key, boolean value) {
        try {
            obj.put(key, value);
        } catch (JSONException ignored) {
        }
    }}
