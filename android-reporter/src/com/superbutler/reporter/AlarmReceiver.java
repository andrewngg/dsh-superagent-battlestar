package com.superbutler.reporter;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;

/**
 * 周期/手动触发的闹钟接收器：启动短命前台服务做一次上报。
 * Android 12+ 从后台启动前台服务可能被系统拒绝（非精确闹钟不在豁免名单里），
 * 此时回退到 JobScheduler 的一次性作业，而不是让异常炸掉进程。
 */
public class AlarmReceiver extends BroadcastReceiver {

    private static final String TAG = "Reporter";

    @Override
    public void onReceive(Context context, Intent intent) {
        Prefs p = new Prefs(context);
        if (!p.running()) {
            Log.i(TAG, "周期上报未开启，忽略本次闹钟");
            return;
        }
        startReport(context);
    }

    /**
     * 触发一次上报。
     *
     * @return true 表示已成功拉起上报（前台服务或回退作业）
     */
    static boolean startReport(Context context) {
        Context app = context.getApplicationContext();
        if (app == null) app = context;
        try {
            Intent service = new Intent(app, ReportService.class);
            if (Build.VERSION.SDK_INT >= 26) {
                app.startForegroundService(service);
            } else {
                app.startService(service);
            }
            return true;
        } catch (Throwable t) {
            // ForegroundServiceStartNotAllowedException（API 31+）等：改为排队作业
            Log.w(TAG, "启动前台服务被拒绝，回退到一次性作业：" + t);
            boolean ok = Scheduler.runOnceNow(app);
            if (!ok) {
                Prefs p = new Prefs(app);
                p.saveLastReport(Reporter.nowIso(), "无法启动上报（前台服务被拒且作业入队失败）", p.lastLocation());
            }
            return ok;
        }
    }
}
