package com.droidnode.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

import java.io.File;

/** Démarre DroidNode au démarrage du téléphone si l'option est activée dans les Réglages. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        if (new File(Setup.dataDir(c), "boot.enabled").exists()) {
            Log.i(Setup.TAG, "Démarrage automatique (" + intent.getAction() + ")");
            NodeService.start(c);
        }
    }
}
