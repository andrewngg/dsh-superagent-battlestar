package com.superbutler.reporter;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/** 周期闹钟调度：非精确重复（省电），下限 15 分钟；开机后重新武装。 */
public final class Scheduler {

    private static final int REQ_CODE = 4242;

    private Scheduler() {
    }

    public static PendingIntent pending(Context context) {
        Intent intent = new Intent(context, AlarmReceiver.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(context, REQ_CODE, intent, flags);
    }

    /** 武装周期闹钟（每 intervalMinutes 一次，非精确）。 */
    public static void schedule(Context context) {
        Prefs p = new Prefs(context);
        long intervalMs = p.intervalMinutes() * 60L * 1000L;
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        long triggerAt = System.currentTimeMillis() + intervalMs;
        am.setInexactRepeating(AlarmManager.RTC_WAKEUP, triggerAt, intervalMs, pending(context));
    }

    public static void cancel(Context context) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am != null) am.cancel(pending(context));
    }
}
