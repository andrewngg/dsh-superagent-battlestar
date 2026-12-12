package com.superbutler.reporter;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * 定位上报 App 的配置 / 控制界面（全程序化 UI，无布局 XML）。
 * 流程：填 Hub 地址 + 加入码 → 注册并连接 → 开启周期上报（或点「立即上报」测试）。
 */
public class MainActivity extends Activity {

    private Prefs p;

    private EditText hubEdit;
    private EditText joinEdit;
    private EditText nameEdit;
    private EditText intervalEdit;
    private TextView statusView;
    private Button startBtn;
    private Button stopBtn;
    private Button nowBtn;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        p = new Prefs(this);
        setContentView(buildLayout());
        bindViews();
        load();
        requestPermissionsIfNeeded();
    }

    @Override
    protected void onResume() {
        super.onResume();
        load();
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private View label(String text) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setPadding(0, dp(10), 0, dp(4));
        t.setTextSize(13f);
        t.setAlpha(0.75f);
        return t;
    }

    private EditText edit(String hint, boolean numeric) {
        EditText e = new EditText(this);
        e.setHint(hint);
        e.setTextSize(15f);
        e.setSingleLine(true);
        if (numeric) e.setInputType(InputType.TYPE_CLASS_NUMBER);
        e.setPadding(dp(10), dp(8), dp(10), dp(8));
        return e;
    }

    private Button button(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(14f);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(8);
        b.setLayoutParams(lp);
        return b;
    }

    private View buildLayout() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(16);
        root.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("家人位置 · 定位上报");
        title.setTextSize(18f);
        title.setPadding(0, 0, 0, dp(4));

        TextView sub = new TextView(this);
        sub.setText("把老人手机的定位 / Wi-Fi / 电量，周期性地回传给家庭 Hub。取不到位置时自动跳过，省电。");
        sub.setTextSize(13f);
        sub.setAlpha(0.7f);
        sub.setLineSpacing(dp(2), 1.0f);
        sub.setPadding(0, 0, 0, dp(12));

        hubEdit = edit("Hub 地址  例：http://192.168.1.10:7317（外出需可达的公网地址）", false);
        joinEdit = edit("加入码（Hub 启动日志里的 joinCode）", false);
        nameEdit = edit("设备名称  例：爸妈的手机", false);
        intervalEdit = edit("上报间隔（分钟，≥15，省电建议 20~40）", true);

        Button registerBtn = button("注册并连接 Hub");
        Button batteryBtn = button("请求豁免电池优化（推荐）");

        startBtn = button("开启周期上报");
        stopBtn = button("停止周期上报");
        nowBtn = button("立即上报一次（测试）");

        statusView = new TextView(this);
        statusView.setTextSize(13f);
        statusView.setLineSpacing(dp(3), 1.0f);
        statusView.setAlpha(0.85f);
        statusView.setPadding(0, dp(8), 0, 0);

        root.addView(title);
        root.addView(sub);
        root.addView(label("Hub 与注册"));
        root.addView(hubEdit);
        root.addView(joinEdit);
        root.addView(nameEdit);
        root.addView(intervalEdit);
        root.addView(registerBtn);
        root.addView(batteryBtn);
        root.addView(Sep.sep(this));
        root.addView(label("周期上报"));
        root.addView(startBtn);
        root.addView(stopBtn);
        root.addView(nowBtn);
        root.addView(Sep.sep(this));
        root.addView(label("状态"));
        root.addView(statusView);

        registerBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { doRegister(); }
        });
        batteryBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { requestBatteryExemption(); }
        });
        startBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { doStart(); }
        });
        stopBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { doStop(); }
        });
        nowBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { doNow(); }
        });

        ScrollView scroll = new ScrollView(this);
        scroll.addView(root);
        return scroll;
    }

    private void bindViews() {
        // 无（已在 buildLayout 里绑定）
    }

    private void load() {
        hubEdit.setText(p.hubUrl());
        joinEdit.setText(p.joinCode());
        nameEdit.setText(p.deviceName());
        intervalEdit.setText(String.valueOf(p.intervalMinutes()));
        refreshStatus();
        boolean registered = !p.deviceId().isEmpty() && !p.deviceToken().isEmpty();
        startBtn.setEnabled(registered);
        stopBtn.setEnabled(registered);
        nowBtn.setEnabled(registered);
        if (registered) {
            statusView.setText(statusView.getText() + "\n已注册设备：" + p.deviceId());
        }
    }

    private void refreshStatus() {
        String base = "上次上报：" + (p.lastReportAt().isEmpty() ? "无" : p.lastReportAt());
        if (!p.lastReportMsg().isEmpty()) base += "\n" + p.lastReportMsg();
        if (!p.lastLocation().isEmpty()) base += "\n最近位置：" + p.lastLocation();
        statusView.setText(base);
    }

    private void requestPermissionsIfNeeded() {
        List<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.ACCESS_FINE_LOCATION);
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        if (!need.isEmpty()) {
            requestPermissions(need.toArray(new String[0]), 100);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        for (int r : grantResults) {
            if (r != PackageManager.PERMISSION_GRANTED) {
                toast("部分权限被拒绝：定位/通知权限会影响上报，请在系统设置里开启。");
                return;
            }
        }
    }

    private void saveBasic() {
        p.saveHubUrl(hubEdit.getText().toString());
        p.saveJoinCode(joinEdit.getText().toString());
        p.saveDeviceName(nameEdit.getText().toString());
        int interval;
        try {
            interval = Integer.parseInt(intervalEdit.getText().toString().trim());
        } catch (Exception e) {
            interval = Prefs.DEFAULT_INTERVAL_MIN;
        }
        p.saveIntervalMinutes(interval);
    }

    private void doRegister() {
        saveBasic();
        final String hub = p.hubUrl();
        final String join = p.joinCode();
        if (hub.isEmpty() || join.isEmpty()) {
            toast("请先填写 Hub 地址和加入码。");
            return;
        }
        statusView.setText("正在注册连接 " + hub + " …");
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                final HubApi.Result res = HubApi.register(hub, join, p.deviceName(), "0.1.0");
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (res.ok()) {
                            JSONObject j = res.json();
                            String deviceId = j.optString("deviceId", "");
                            String deviceToken = j.optString("deviceToken", "");
                            p.saveDevice(deviceId, deviceToken);
                            statusView.setText("已注册并连接成功。\n设备 ID：" + deviceId);
                            toast("注册成功，设备 ID：" + deviceId);
                            startBtn.setEnabled(true);
                            stopBtn.setEnabled(true);
                            nowBtn.setEnabled(true);
                        } else if (res.status == 401 || res.status == 403) {
                            statusView.setText("注册失败：加入码无效或 Hub 拒绝（403）。请检查加入码。");
                        } else if (res.status == -1) {
                            statusView.setText("注册失败：无法连接 " + hub + "（" + res.error() + "）");
                        } else {
                            statusView.setText("注册失败 HTTP " + res.status + "：" + res.error());
                        }
                    }
                });
            }
        });
        t.start();
    }

    private void doStart() {
        if (p.deviceId().isEmpty() || p.deviceToken().isEmpty()) {
            toast("请先「注册并连接 Hub」。");
            return;
        }
        p.setRunning(true);
        Scheduler.schedule(this);
        AlarmReceiver.startReport(this); // 立即先报一次
        refreshStatus();
        statusView.setText("已开启周期上报（每 " + p.intervalMinutes() + " 分钟一次）。");
        toast("周期上报已开启。");
    }

    private void doStop() {
        p.setRunning(false);
        Scheduler.cancel(this);
        refreshStatus();
        statusView.setText("已停止周期上报。");
        toast("周期上报已停止。");
    }

    private void doNow() {
        if (p.deviceId().isEmpty() || p.deviceToken().isEmpty()) {
            toast("请先「注册并连接 Hub」。");
            return;
        }
        AlarmReceiver.startReport(this);
        statusView.setText("正在立即上报一次…");
    }

    private void requestBatteryExemption() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (Build.VERSION.SDK_INT >= 23
                    && pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                intent.setData(Uri.parse("package:" + getPackageName()));
                startActivity(intent);
            } else {
                toast("已豁免或无需豁免电池优化。");
            }
        } catch (Exception e) {
            toast("请在系统设置 → 电池 里手动允许本应用忽略电池优化。");
        }
    }

    private void toast(String msg) {
        Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
    }

    /** 一行分隔线（避免与 android.view.View 冲突，命名 Sep）。 */
    private static class Sep {
        static View sep(Context c) {
            TextView v = new TextView(c);
            int pad = Math.round(c.getResources().getDisplayMetrics().density * 14);
            v.setPadding(0, pad, 0, pad);
            v.setText("──────────────────────────────");
            v.setAlpha(0.35f);
            v.setGravity(Gravity.CENTER);
            return v;
        }
    }
}
