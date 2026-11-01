package com.droidnode.app;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.wifi.ScanResult;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.webkit.JavascriptInterface;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;

/**
 * Fonctions Android exposées à l'interface web (window.DroidNodeApp) :
 * batterie, Wi-Fi, ouverture de liens, réglages système, arrêt de l'app.
 * Seule la page du démon local est chargée dans la WebView.
 */
public class Bridge {
    private final MainActivity act;

    Bridge(MainActivity act) { this.act = act; }

    private WifiManager wifiManager() { return (WifiManager) act.getApplicationContext().getSystemService(Context.WIFI_SERVICE); }

    @JavascriptInterface
    public String info() {
        try {
            JSONObject j = new JSONObject();
            j.put("version", act.getPackageManager().getPackageInfo(act.getPackageName(), 0).versionName);
            j.put("abi", Build.SUPPORTED_ABIS[0]);
            j.put("device", Build.MANUFACTURER + " " + Build.MODEL);
            j.put("android", Build.VERSION.RELEASE);
            j.put("batteryOptimized", !act.getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(act.getPackageName()));
            j.put("location", act.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED);
            return j.toString();
        } catch (Exception e) { return "{}"; }
    }

    /** Même format que termux-battery-status. */
    @JavascriptInterface
    public String battery() {
        try {
            Intent b = act.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (b == null) return "null";
            int level = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
            int scale = b.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
            int st = b.getIntExtra(BatteryManager.EXTRA_STATUS, -1);
            JSONObject j = new JSONObject();
            j.put("percentage", Math.round(level * 100f / scale));
            j.put("status", st == BatteryManager.BATTERY_STATUS_CHARGING ? "CHARGING" : st == BatteryManager.BATTERY_STATUS_FULL ? "FULL" : "DISCHARGING");
            j.put("temperature", b.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) / 10.0);
            j.put("plugged", b.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0);
            return j.toString();
        } catch (Exception e) { return "null"; }
    }

    /** Même format que termux-wifi-connectioninfo. */
    @JavascriptInterface
    public String wifi() {
        try {
            WifiManager wm = wifiManager();
            JSONObject j = new JSONObject();
            j.put("enabled", wm.isWifiEnabled());
            WifiInfo i = wm.getConnectionInfo();
            if (i == null || i.getNetworkId() == -1) { j.put("supplicant_state", wm.isWifiEnabled() ? "DISCONNECTED" : "DISABLED"); return j.toString(); }
            int ip = i.getIpAddress();
            j.put("ssid", i.getSSID());
            j.put("bssid", i.getBSSID());
            j.put("ip", (ip & 0xff) + "." + (ip >> 8 & 0xff) + "." + (ip >> 16 & 0xff) + "." + (ip >> 24 & 0xff));
            j.put("rssi", i.getRssi());
            j.put("link_speed_mbps", i.getLinkSpeed());
            j.put("frequency_mhz", i.getFrequency());
            j.put("supplicant_state", i.getSupplicantState().toString());
            return j.toString();
        } catch (Exception e) { return "null"; }
    }

    @JavascriptInterface
    public boolean setWifi(boolean on) {
        try { return wifiManager().setWifiEnabled(on); } catch (Exception e) { return false; }
    }

    @JavascriptInterface
    public String scan() {
        try {
            WifiManager wm = wifiManager();
            wm.startScan();
            List<ScanResult> list = wm.getScanResults();
            JSONArray a = new JSONArray();
            for (ScanResult r : list) {
                JSONObject j = new JSONObject();
                j.put("ssid", r.SSID);
                j.put("bssid", r.BSSID);
                j.put("rssi", r.level);
                j.put("frequency", r.frequency);
                j.put("security", r.capabilities);
                a.put(j);
            }
            return a.toString();
        } catch (Exception e) { return "[]"; }
    }

    /** Autorisation de localisation : Android l'exige pour lire le nom du Wi-Fi et scanner. */
    @JavascriptInterface
    public void requestLocation() {
        act.runOnUiThread(() -> act.requestPermissions(new String[] { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }, 1));
    }

    /** Demande à Android de ne pas endormir l'app (indispensable pour les serveurs en arrière-plan). */
    @JavascriptInterface
    public void requestBatteryExemption() {
        act.runOnUiThread(() -> {
            try {
                act.startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + act.getPackageName())));
            } catch (Exception e) {
                act.startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            }
        });
    }

    @JavascriptInterface
    public void openUrl(String url) {
        act.runOnUiThread(() -> { try { act.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception ignored) {} });
    }

    @JavascriptInterface
    public void share(String text) {
        act.runOnUiThread(() -> act.startActivity(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), "Partager")));
    }

    @JavascriptInterface
    public void setBars(String color, boolean light) { act.setBars(color, light); }

    /** Arrête les serveurs et ferme l'app. */
    @JavascriptInterface
    public void quit() {
        act.runOnUiThread(() -> { NodeService.stop(act); act.finishAndRemoveTask(); });
    }
}
