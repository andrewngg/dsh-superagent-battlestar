package com.superbutler.reporter;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.util.Log;

/**
 * 非前台服务的上报执行体（JobScheduler）。
 *
 * 两个用途：
 * 1) 回退：Android 12+ 从后台调用 startForegroundService() 会被系统拒绝
 *    （ForegroundServiceStartNotAllowedException，非精确闹钟触发不在豁免名单里），
 *    AlarmReceiver 捕获后改为排队这个作业——作业本身不需要前台服务，后台执行是合法的。
 * 2) 重试：上报失败时按 Scheduler 的退避阶梯排一次作业，不必等下一个 20 分钟周期。
 *
 * 取数与上报逻辑复用 {@link Reporter}，与 ReportService 完全同源。
 */
public class ReportJobService extends JobService {

    private static final String TAG = "Reporter";

    private volatile boolean stopped;

    @Override
    public boolean onStartJob(final JobParameters params) {
        stopped = false;
        Log.i(TAG, "作业开始：jobId=" + params.getJobId());
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    Reporter.Outcome o = Reporter.once(getApplicationContext());
                    Log.i(TAG, "作业上报：" + o.summary);
                    // fromJob=true：不在自己体内取消自己这个作业
                    Reporter.applyOutcome(getApplicationContext(), o, true);
                } catch (Throwable t2) {
                    Log.e(TAG, "作业上报异常：" + t2, t2);
                } finally {
                    if (!stopped) jobFinished(params, false);
                }
            }
        }, "report-job");
        t.start();
        return true; // 线程还在跑，等它自己调 jobFinished
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        // 被系统打断（例如约束不再满足）：让系统按自身策略重排，避免白白丢一次上报
        stopped = true;
        Log.w(TAG, "作业被中断：jobId=" + params.getJobId());
        return true;
    }
}
