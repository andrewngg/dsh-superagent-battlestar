package com.superbutler.reporter;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;

/**
 * 周期闹钟 + 一次性作业的调度。
 *
 * 周期上报走 AlarmManager 的非精确重复闹钟（省电，与设计文档一致）；
 * 失败重试与「后台不允许启动前台服务」的回退走 JobScheduler 的一次性作业
 * （作业不是前台服务，Android 12+ 从后台也能合法执行）。
 */
public final class Scheduler {

    private static final String TAG = "Reporter";

    private static final int ALARM_REQ_CODE = 4242;
    private static final int JOB_ONE_SHOT = 4411;

    /** 失败重试的退避阶梯（分钟）。用完即放弃，等下一个周期。 */
    private static final int[] RETRY_MINUTES = {5, 15, 60};

    private Scheduler() {
    }

    public static PendingIntent pending(Context context) {
        Intent intent = new Intent(context, AlarmReceiver.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(context, ALARM_REQ_CODE, intent, flags);
    }

    /** 武装周期闹钟（每 intervalMinutes 一次，非精确）。重复调用会覆盖旧闹钟。 */
    public static void schedule(Context context) {
        Prefs p = new Prefs(context);
        long intervalMs = p.intervalMinutes() * 60L * 1000L;
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        long triggerAt = System.currentTimeMillis() + intervalMs;
        am.setInexactRepeating(AlarmManager.RTC_WAKEUP, triggerAt, intervalMs, pending(context));
        Log.i(TAG, "周期闹钟已武装：每 " + p.intervalMinutes() + " 分钟");
    }

    public static void cancel(Context context) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am != null) am.cancel(pending(context));
        cancelOneShot(context);
    }

    /**
     * 有网即用一次性作业跑一次上报。
     * 用于：Android 12+ 拒绝从后台启动前台服务时的回退。
     */
    public static boolean runOnceNow(Context context) {
        return enqueueOneShot(context, 0L);
    }

    /**
     * 安排一次带退避的重试。retryIndex 从 0 开始；超出阶梯长度则不再安排。
     *
     * @return 是否真的安排了
     */
    public static boolean scheduleRetry(Context context, int retryIndex) {
        if (retryIndex < 0 || retryIndex >= RETRY_MINUTES.length) {
            Log.w(TAG, "重试次数已用尽，等下一个周期");
            return false;
        }
        long latencyMs = RETRY_MINUTES[retryIndex] * 60L * 1000L;
        boolean ok = enqueueOneShot(context, latencyMs);
        if (ok) {
            new Prefs(context).setLastRetryAt(Reporter.nowIso());
            Log.i(TAG, "已安排重试 #" + (retryIndex + 1) + "：" + RETRY_MINUTES[retryIndex] + " 分钟后");
        }
        return ok;
    }

    public static void cancelOneShot(Context context) {
        try {
            JobScheduler js = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js != null) js.cancel(JOB_ONE_SHOT);
        } catch (Exception e) {
            Log.w(TAG, "取消作业异常：" + e);
        }
    }

    private static boolean enqueueOneShot(Context context, long latencyMs) {
        try {
            JobScheduler js = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return false;
            ComponentName cn = new ComponentName(context, ReportJobService.class);
            JobInfo.Builder b = new JobInfo.Builder(JOB_ONE_SHOT, cn)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY);
            if (latencyMs > 0L) {
                b.setMinimumLatency(latencyMs);
                // 到点即跑，不让系统无限推迟（最晚不超过退避时间 + 2 分钟）
                b.setOverrideDeadline(latencyMs + 2L * 60L * 1000L);
            }
            int rc = js.schedule(b.build());
            if (rc != JobScheduler.RESULT_SUCCESS) {
                Log.w(TAG, "一次性作业入队失败：rc=" + rc);
                return false;
            }
            return true;
        } catch (Exception e) {
            Log.w(TAG, "一次性作业入队异常：" + e);
            return false;
        }
    }
}
