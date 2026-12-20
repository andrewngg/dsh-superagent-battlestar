package com.superbutler.app;

import android.app.Activity;
import android.content.ComponentName;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.service.quicksettings.TileService;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

import moe.shizuku.server.IRemoteProcess;
import moe.shizuku.server.IShizukuService;
import rikka.shizuku.Shizuku;

/**
 * 手机本地「Mika 银行模式」入口。
 *
 * <p>由桌面快捷方式或 Quick Settings 磁贴启动，用 Shizuku 提供的 shell 身份临时冻结 Mika 的
 * 无障碍服务并冻结进程；解冻时重新启用、启动 Mika 清除 stopped 状态，再恢复无障碍设置。
 * 不依赖电脑常驻或 USB 连接，但要求 Shizuku 服务正在运行且已授权本应用。</p>
 */
public class MikaBankActivity extends Activity {

    public static final String ACTION_FREEZE = "com.superbutler.app.action.MIKA_BANK_FREEZE";
    public static final String ACTION_UNFREEZE = "com.superbutler.app.action.MIKA_BANK_UNFREEZE";
    public static final String ACTION_TOGGLE = "com.superbutler.app.action.MIKA_BANK_TOGGLE";
    public static final String PREFS = "mika_bank";
    public static final String KEY_FROZEN = "frozen";
    public static final String KEY_SERVICES = "services";
    public static final String KEY_ENABLED = "enabled";

    private static final String MIKA_PACKAGE = "com.wangzan101.mika";
    private static final String MIKA_SERVICE = "com.wangzan101.mika/.a11y.MikaAccessibilityService";
    private static final int REQ_PERMISSION = 7401;
    private static final long BINDER_TIMEOUT_MS = 5000L;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Object lock = new Object();
    private String action;
    private boolean started;
    private boolean finished;
    private boolean binderHandled;

    private final Runnable binderTimeout = new Runnable() {
        @Override
        public void run() {
            if (!binderHandled && !finished) {
                finishWithMessage("未检测到 Shizuku 服务，请先在 Shizuku 中启动服务");
            }
        }
    };

    private final Shizuku.OnBinderReceivedListener binderListener =
            new Shizuku.OnBinderReceivedListener() {
                @Override
                public void onBinderReceived() {
                    onBinderReady();
                }
            };

    private final Shizuku.OnRequestPermissionResultListener permissionListener =
            new Shizuku.OnRequestPermissionResultListener() {
                @Override
                public void onRequestPermissionResult(final int requestCode, final int grantResult) {
                    if (requestCode != REQ_PERMISSION) {
                        return;
                    }
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            if (grantResult == PackageManager.PERMISSION_GRANTED) {
                                startAction();
                            } else {
                                finishWithMessage("未获得 Shizuku 授权，请在 Shizuku 中允许 BattleStar");
                            }
                        }
                    });
                }
            };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setBackgroundDrawableResource(android.R.color.transparent);
        action = getIntent() == null ? null : getIntent().getAction();
        if (!ACTION_FREEZE.equals(action)
                && !ACTION_UNFREEZE.equals(action)
                && !ACTION_TOGGLE.equals(action)) {
            finish();
            return;
        }

        Shizuku.addBinderReceivedListenerSticky(binderListener);
        Shizuku.addRequestPermissionResultListener(permissionListener);
        if (Shizuku.pingBinder()) {
            handler.post(new Runnable() {
                @Override
                public void run() {
                    onBinderReady();
                }
            });
        } else {
            handler.postDelayed(binderTimeout, BINDER_TIMEOUT_MS);
        }
    }

    private void onBinderReady() {
        if (finished || binderHandled) {
            return;
        }
        binderHandled = true;
        handler.removeCallbacks(binderTimeout);
        if (!Shizuku.pingBinder()) {
            finishWithMessage("未检测到 Shizuku 服务，请先在 Shizuku 中启动服务");
            return;
        }
        try {
            if (Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) {
                startAction();
            } else {
                Toast.makeText(getApplicationContext(),
                        "请在 Shizuku 弹窗中允许 BattleStar 使用 Shizuku", Toast.LENGTH_SHORT).show();
                Shizuku.requestPermission(REQ_PERMISSION);
            }
        } catch (Throwable t) {
            finishWithMessage("Shizuku 授权失败：" + shortMessage(t.getMessage()));
        }
    }

    private void startAction() {
        if (finished || started) {
            return;
        }
        started = true;
        Toast.makeText(getApplicationContext(), "正在切换 Mika 银行模式…", Toast.LENGTH_SHORT).show();
        new Thread(new Runnable() {
            @Override
            public void run() {
                String result;
                try {
                    synchronized (lock) {
                        result = performAction();
                    }
                } catch (Throwable t) {
                    result = "操作失败：" + shortMessage(t.getMessage());
                }
                final String message = result;
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        finishWithMessage(message);
                    }
                });
            }
        }, "MikaBankAction").start();
    }

    private String performAction() throws Exception {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        if (ACTION_FREEZE.equals(action)) {
            return freeze(prefs);
        }
        if (ACTION_UNFREEZE.equals(action)) {
            return unfreeze(prefs);
        }
        return isFrozen(prefs) ? unfreeze(prefs) : freeze(prefs);
    }

    private String freeze(SharedPreferences prefs) throws Exception {
        if (isFrozen(prefs)) {
            return "已处于银行模式：Mika 已冻结。";
        }
        String services = getSetting("enabled_accessibility_services");
        String enabled = getSetting("accessibility_enabled");
        prefs.edit()
                .putBoolean(KEY_FROZEN, true)
                .putString(KEY_SERVICES, services)
                .putString(KEY_ENABLED, enabled)
                .commit();

        String remaining = removeMikaServices(services);
        if (!remaining.equals(services)) {
            if (remaining.isEmpty()) {
                sh("settings delete secure enabled_accessibility_services");
                if (!"0".equals(enabled)) {
                    sh("settings put secure accessibility_enabled 0");
                }
            } else {
                sh("settings put secure enabled_accessibility_services " + shellQuote(remaining));
            }
        }
        sh("am force-stop " + MIKA_PACKAGE);
        String disableOutput = sh("pm disable-user --user 0 " + MIKA_PACKAGE);
        if (!isPackageDisabled()) {
            throw new IllegalStateException("冻结 Mika 失败：" + shortMessage(disableOutput));
        }
        return "已进入银行模式：Mika 已强制停止并冻结，无障碍已临时移除。";
    }

    private String unfreeze(SharedPreferences prefs) throws Exception {
        String services = prefs.getString(KEY_SERVICES, null);
        String enabled = prefs.getString(KEY_ENABLED, null);
        if (services == null) {
            if (!isPackageDisabled()
                    && hasMikaAccessibility()
                    && "1".equals(getSetting("accessibility_enabled"))) {
                prefs.edit().putBoolean(KEY_FROZEN, false)
                        .remove(KEY_SERVICES).remove(KEY_ENABLED).commit();
                return "当前不在银行模式。";
            }
            services = MIKA_SERVICE;
            enabled = "1";
        }

        sh("pm enable --user 0 " + MIKA_PACKAGE);
        // pm enable 只恢复包状态；包仍保持 stopped，必须启动一次 Mika 才能让无障碍绑定恢复。
        sh("am start -n " + MIKA_PACKAGE + "/.ui.MainActivity");
        Thread.sleep(1800L);
        if (services.isEmpty()) {
            sh("settings delete secure enabled_accessibility_services");
        } else {
            sh("settings put secure enabled_accessibility_services " + shellQuote(services));
        }
        String targetEnabled = enabled == null ? "" : enabled;
        if (targetEnabled.isEmpty()) {
            targetEnabled = services.isEmpty() ? "0" : "1";
        }
        sh("settings put secure accessibility_enabled " + targetEnabled);
        Thread.sleep(1200L);
        sh("input keyevent KEYCODE_HOME");

        if (isPackageDisabled()) {
            throw new IllegalStateException("解冻失败：Mika 仍处于禁用状态");
        }
        if (!services.isEmpty()) {
            if (!hasMikaAccessibility()) {
                throw new IllegalStateException("解冻失败：无障碍服务未恢复");
            }
            if ("1".equals(targetEnabled)
                    && !"1".equals(getSetting("accessibility_enabled"))) {
                throw new IllegalStateException("解冻失败：无障碍开关未恢复");
            }
            if (sh("pidof " + MIKA_PACKAGE).isEmpty()) {
                throw new IllegalStateException("Mika 已解冻但未能启动，请手动打开 Mika");
            }
        }
        prefs.edit().putBoolean(KEY_FROZEN, false)
                .remove(KEY_SERVICES).remove(KEY_ENABLED).commit();
        return "已退出银行模式：Mika 已解冻，无障碍已恢复。";
    }

    private boolean isFrozen(SharedPreferences prefs) throws Exception {
        return prefs.getBoolean(KEY_FROZEN, false) || isPackageDisabled();
    }

    private boolean isPackageDisabled() throws Exception {
        String output = sh("pm list packages -d --user 0");
        for (String line : output.split("\\r?\\n")) {
            if (("package:" + MIKA_PACKAGE).equals(line.trim())) {
                return true;
            }
        }
        return false;
    }

    private boolean hasMikaAccessibility() throws Exception {
        return getSetting("enabled_accessibility_services").contains(MIKA_PACKAGE + "/");
    }

    private String getSetting(String key) throws Exception {
        String value = sh("settings get secure " + key);
        if (value == null) {
            return "";
        }
        value = value.trim();
        return "null".equals(value) ? "" : value;
    }

    private String sh(String command) throws Exception {
        IShizukuService service = IShizukuService.Stub.asInterface(Shizuku.getBinder());
        if (service == null) {
            throw new IllegalStateException("Shizuku 服务不可用");
        }
        IRemoteProcess process = service.newProcess(
                new String[]{"sh", "-c", command + " 2>&1"}, null, null);
        if (process == null) {
            throw new IllegalStateException("无法启动 shell 进程");
        }
        String output;
        try (InputStream input = new ParcelFileDescriptor.AutoCloseInputStream(
                process.getInputStream())) {
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            byte[] chunk = new byte[4096];
            int read;
            while ((read = input.read(chunk)) > 0) {
                buffer.write(chunk, 0, read);
            }
            output = new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        }
        process.waitFor();
        return output.trim();
    }

    private static String removeMikaServices(String services) {
        if (services == null || services.trim().isEmpty()) {
            return "";
        }
        StringBuilder result = new StringBuilder();
        for (String raw : services.split(":")) {
            String service = raw.trim();
            if (service.isEmpty() || service.startsWith(MIKA_PACKAGE + "/")) {
                continue;
            }
            if (result.length() > 0) {
                result.append(':');
            }
            result.append(service);
        }
        return result.toString();
    }

    private static String shellQuote(String value) {
        return "'" + value.replace("'", "'\"'\"'") + "'";
    }

    private static String shortMessage(String message) {
        if (message == null || message.trim().isEmpty()) {
            return "未知错误";
        }
        String clean = message.replace('\r', ' ').replace('\n', ' ').trim();
        return clean.length() > 180 ? clean.substring(0, 180) : clean;
    }

    private void finishWithMessage(String message) {
        if (finished) {
            return;
        }
        finished = true;
        Toast.makeText(getApplicationContext(), message, Toast.LENGTH_LONG).show();
        try {
            TileService.requestListeningState(getApplicationContext(),
                    new ComponentName(getApplicationContext(), MikaBankTileService.class));
        } catch (Throwable ignored) {
        }
        finish();
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(binderTimeout);
        Shizuku.removeBinderReceivedListener(binderListener);
        Shizuku.removeRequestPermissionResultListener(permissionListener);
        super.onDestroy();
    }
}
