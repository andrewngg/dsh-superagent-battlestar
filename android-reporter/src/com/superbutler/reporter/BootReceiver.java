package com.superbutler.reporter;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 开机 / 应用更新后：若处于「运行中」则重新武装周期闹钟。 */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        Prefs p = new Prefs(context);
        if (p.running()) {
            Scheduler.schedule(context);
        }
    }
}
