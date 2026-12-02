package com.trenaza.app;

import android.content.Intent;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.PluginHandle;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ShareInPlugin.class);
        super.onCreate(savedInstanceState);
        // the app was opened by «Share → Trenaza»
        ShareInPlugin.receive(getIntent(), getContentResolver(), null);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        // a share while the app is already open
        PluginHandle handle = getBridge() != null ? getBridge().getPlugin("ShareIn") : null;
        ShareInPlugin live = handle != null ? (ShareInPlugin) handle.getInstance() : null;
        ShareInPlugin.receive(intent, getContentResolver(), live);
    }
}
