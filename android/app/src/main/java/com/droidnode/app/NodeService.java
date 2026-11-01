package com.droidnode.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.wifi.WifiManager;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Service au premier plan : garde Node.js (le démon DroidNode) et vos serveurs en vie
 * en arrière-plan, et relance le démon s'il s'arrête (redémarrage demandé depuis l'interface,
 * crash…).
 */
public class NodeService extends Service {
    static final String TAG = Setup.TAG;
    static final String ACTION_STOP = "com.droidnode.app.STOP";
    private static final String CHANNEL = "droidnode";

    static volatile boolean running;
    private volatile boolean stopping;
    private volatile Process proc;
    private Thread runner;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    static void start(Context c) {
        c.startForegroundService(new Intent(c, NodeService.class));
    }

    static void stop(Context c) {
        c.startService(new Intent(c, NodeService.class).setAction(ACTION_STOP));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopping = true;
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        startForeground(1, notification());
        if (runner == null) {
            running = true;
            acquireLocks();
            runner = new Thread(this::loop, "droidnode-node");
            runner.start();
        }
        return START_STICKY;
    }

    /** Lance le démon et le relance tant que le service tourne (délai progressif en cas d'échecs rapides). */
    private void loop() {
        long delay = 1000;
        while (!stopping) {
            long t0 = System.currentTimeMillis();
            try {
                Setup.prepare(this);
                runNode();
            } catch (Exception e) {
                Log.e(TAG, "Démon : " + e);
            }
            if (stopping) break;
            delay = System.currentTimeMillis() - t0 > 30000 ? 1000 : Math.min(delay * 2, 30000);
            Log.i(TAG, "Relance du démon dans " + delay + " ms");
            try { Thread.sleep(delay); } catch (InterruptedException ignored) { break; }
        }
        running = false;
    }

    private void runNode() throws Exception {
        ProcessBuilder pb = new ProcessBuilder(Setup.nodeExe(this).getAbsolutePath(), Setup.serverJs(this).getAbsolutePath());
        pb.directory(Setup.home(this));
        Setup.env(this, pb.environment());
        pb.redirectErrorStream(true);
        Log.i(TAG, "Démarrage de Node.js");
        proc = pb.start();
        File log = new File(Setup.dataDir(this), "logs/_daemon.log");
        try (BufferedReader r = new BufferedReader(new InputStreamReader(proc.getInputStream(), StandardCharsets.UTF_8));
             OutputStream out = new FileOutputStream(log, true)) {
            String line;
            while ((line = r.readLine()) != null) {
                Log.i(TAG, line);
                out.write((line + "\n").getBytes(StandardCharsets.UTF_8));
                out.flush();
            }
        }
        int code = proc.waitFor();
        Log.i(TAG, "Node.js terminé (code " + code + ")");
        proc = null;
    }

    @Override
    public void onDestroy() {
        stopping = true;
        final Process p = proc;
        if (p != null) {
            // arrêt propre : le démon arrête d'abord les apps qu'il supervise
            new Thread(() -> {
                try {
                    String[] panel = Setup.panel(this);
                    if (panel != null) {
                        HttpURLConnection c = (HttpURLConnection) new URL("http://" + panel[0] + ":" + panel[1] + "/api/shutdown").openConnection();
                        c.setRequestMethod("POST");
                        c.setRequestProperty("Authorization", "Bearer " + panel[2]);
                        c.setConnectTimeout(2000);
                        c.setReadTimeout(2000);
                        c.getResponseCode();
                        c.disconnect();
                    } else {
                        p.destroy();
                    }
                    for (int i = 0; i < 100 && p.isAlive(); i++) Thread.sleep(100);
                } catch (Exception ignored) {
                    p.destroy();
                }
                if (p.isAlive()) p.destroyForcibly();
            }, "droidnode-stop").start();
        }
        if (runner != null) runner.interrupt();
        releaseLocks();
        running = false;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    // ------------------------------------------------------------------ notification & verrous
    private Notification notification() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Serveurs en arrière-plan", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Garde vos serveurs Node.js actifs");
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);

        PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        PendingIntent stop = PendingIntent.getService(this, 1,
                new Intent(this, NodeService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);

        return new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("DroidNode est actif")
                .setContentText("Vos serveurs Node.js tournent en arrière-plan")
                .setContentIntent(open)
                .setOngoing(true)
                .setColor(0xFF10B981)
                .addAction(new Notification.Action.Builder(null, "Arrêter", stop).build())
                .build();
    }

    private void acquireLocks() {
        try {
            PowerManager pm = getSystemService(PowerManager.class);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "DroidNode::node");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire();
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "DroidNode::wifi");
            wifiLock.setReferenceCounted(false);
            wifiLock.acquire();
        } catch (Exception e) {
            Log.w(TAG, "Verrous : " + e);
        }
    }

    private void releaseLocks() {
        try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Exception ignored) {}
        try { if (wifiLock != null && wifiLock.isHeld()) wifiLock.release(); } catch (Exception ignored) {}
    }
}
