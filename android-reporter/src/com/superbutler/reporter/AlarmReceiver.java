package com.superbutler.reporter;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/** 周期/手动触发的闹钟接收器：启动短命前台服务做一次上报。 */
public class AlarmReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        Prefs p = new Prefs(context);
        if (!p.running()) return;
        startReport(context);
    }

    static void startReport(Context context) {
        Intent service = new Intent(context, ReportService.class);
        if (Build.VERSION.SDK_INT >= 26) {
            context.startForegroundService(service);
        } else {
            context.startService(service);
        }
    }
}
