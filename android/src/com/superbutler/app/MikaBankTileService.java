package com.superbutler.app;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;
import android.service.quicksettings.Tile;
import android.service.quicksettings.TileService;

/**
 * Quick Settings 磁贴：点击后交给 {@link MikaBankActivity} 做真正的切换。
 *
 * <p>把所有 Shizuku 授权和 shell 操作集中在一个带界面的透明 Activity 里，
 * 可以确保 Shizuku 的权限回调与 binder 注册在所有 Android 版本上都可靠；
 * 该磁贴只显示状态和发起切换。</p>
 */
public class MikaBankTileService extends TileService {

    @Override
    public void onStartListening() {
        super.onStartListening();
        updateTile();
    }

    @Override
    public void onClick() {
        super.onClick();
        Intent intent = new Intent(this, MikaBankActivity.class);
        intent.setAction(MikaBankActivity.ACTION_TOGGLE);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (Build.VERSION.SDK_INT >= 34) {
            PendingIntent pendingIntent = PendingIntent.getActivity(this, 0, intent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            startActivityAndCollapse(pendingIntent);
        } else {
            startActivityAndCollapse(intent);
        }
    }

    private void updateTile() {
        Tile tile = getQsTile();
        if (tile == null) {
            return;
        }
        boolean frozen = getSharedPreferences(MikaBankActivity.PREFS, MODE_PRIVATE)
                .getBoolean(MikaBankActivity.KEY_FROZEN, false);
        tile.setLabel(getString(R.string.mika_bank_tile_label));
        if (Build.VERSION.SDK_INT >= 29) {
            tile.setSubtitle(getString(frozen
                    ? R.string.mika_bank_tile_frozen
                    : R.string.mika_bank_tile_ready));
        }
        tile.setState(frozen ? Tile.STATE_ACTIVE : Tile.STATE_INACTIVE);
        tile.updateTile();
    }
}
