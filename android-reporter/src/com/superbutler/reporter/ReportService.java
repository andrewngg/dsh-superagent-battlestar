package com.superbutler.reporter;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

/**
 * 短命前台服务：取一次「位置 + Wi-Fi + 电量」，POST 到 Hub，然后 stopSelf。
 * 每次运行秒级~分钟级，规避 Android 15 对常驻 dataSync 服务的超时回收。
 *
 * 真正的取数与上报逻辑在 {@link Reporter}，这里只负责前台服务生命周期、通知与重试安排，
 * 以便与 {@link ReportJobService}（JobScheduler 回退/重试）共用同一份实现。
 */
public class ReportService extends Service {

    private static final String TAG = "Reporter";
    private static final String CHANNEL = "reporter";
    private static final int NOTIF_ID = 1001;

    private Prefs p;
    private NotificationManager nm;

    @Override
    public void onCreate() {
        super.onCreate();
        p = new Prefs(this);
        nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        createChannel();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL, "家人位置上报", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("周期性地取一次定位并回传给家庭 Hub");
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForegroundCompat(buildNotification("正在取定位…", true));
        final int id = startId;
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                doWork(id);
            }
        }, "report-run");
        t.start();
        return START_NOT_STICKY;
    }

    /**
     * 前台服务类型逐级回退：先按理想组合（34+ 用 location|specialUse，29+ 用 location|dataSync，
     * 其余无类型），万一系统/厂商 ROM 拒绝某个组合（IllegalArgumentException / SecurityException），
     * 退到更保守的类型而不是让进程崩掉。取位置真正依赖的是 location 位。
     */
    private void startForegroundCompat(Notification notif) {
        int[] ladder;
        if (Build.VERSION.SDK_INT >= 34) {
            ladder = new int[]{
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION | ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                    0};
        } else if (Build.VERSION.SDK_INT >= 29) {
            ladder = new int[]{
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION | ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                    0};
        } else {
            ladder = new int[]{0};
        }
        for (int type : ladder) {
            try {
                if (type == 0) {
                    startForeground(NOTIF_ID, notif);
                } else {
                    startForeground(NOTIF_ID, notif, type);
                }
                if (type != ladder[0]) Log.w(TAG, "前台服务类型已降级为 0x" + Integer.toHexString(type));
                return;
            } catch (Exception e) {
                Log.w(TAG, "startForeground(type=0x" + Integer.toHexString(type) + ") 失败，继续降级：" + e);
            }
        }
        Log.e(TAG, "前台服务无法启动，本次上报改由作业回退");
        Scheduler.runOnceNow(this);
    }

    /**
     * Android 15 对 dataSync 类型有累计时长上限，超时会回调这里。
     * 本服务每次几秒就停，理论上不会触发；真触发也只优雅收尾，不让系统杀进程
     * （参见 docs/INCIDENT-2026-11-10-android15-fgs-timeout.md）。
     */
    @Override
    public void onTimeout(int startId, int fgsType) {
        Log.w(TAG, "前台服务超时（type=" + fgsType + "），主动收尾");
        Scheduler.runOnceNow(this); // 交给作业补一次
        stopSelf(startId);
    }

    private void doWork(int startId) {
        Reporter.Outcome o = null;
        try {
            o = Reporter.once(this);
            Log.i(TAG, o.summary);
            Reporter.applyOutcome(this, o, false);
        } catch (Throwable t) {
            Log.e(TAG, "上报过程异常：" + t, t);
            p.saveLastReport(Reporter.nowIso(), "上报异常：" + t, p.lastLocation());
        } finally {
            stopSelf(startId);
        }
        // 先停前台服务再发普通通知，否则这条会被随前台服务一起撤掉
        if (o != null) {
            nm.notify(NOTIF_ID, buildNotification(o.summary, false));
        }
    }

    private Notification buildNotification(String text, boolean ongoing) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 31) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, piFlags);
        Notification.Builder b = new Notification.Builder(this, CHANNEL)
                .setContentTitle("家人位置")
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentIntent(pi)
                .setOngoing(ongoing)
                .setOnlyAlertOnce(true)
                .setAutoCancel(!ongoing);
        return b.build();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
