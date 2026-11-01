package com.droidnode.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.Window;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.net.InetSocketAddress;
import java.net.Socket;

/** Écran principal : l'interface DroidNode servie par le Node.js embarqué, en plein écran. */
public class MainActivity extends Activity {
    private WebView web;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private volatile String origin = null;
    private volatile boolean waiting;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0B0F14"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportMultipleWindows(false);
        s.setTextZoom(100);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setWebChromeClient(new WebChromeClient()); // boîtes confirm()/alert()
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if (origin != null && u.toString().startsWith(origin)) return false;
                // liens vers vos serveurs (autres ports) ou le web : navigateur du téléphone
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) {}
                return true;
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame() && origin != null) waitForServer(); // démon en cours de redémarrage
            }
        });
        web.addJavascriptInterface(new Bridge(this), "DroidNodeApp");
        setContentView(web);
        splash("Démarrage de Node.js…");

        NodeService.start(this);
        waitForServer();
    }

    /** Attend que le démon réponde puis charge l'interface avec son token. */
    private void waitForServer() {
        if (waiting) return;
        waiting = true;
        new Thread(() -> {
            long t0 = System.currentTimeMillis();
            while (!isFinishing()) {
                String[] p = Setup.panel(this);
                if (p != null && portOpen(p[0], Integer.parseInt(p[1]))) {
                    String base = "http://" + p[0] + ":" + p[1];
                    origin = base;
                    String url = base + "/#token=" + Uri.encode(p[2]);
                    ui.post(() -> { waiting = false; web.loadUrl(url); });
                    return;
                }
                if (System.currentTimeMillis() - t0 > 90000) {
                    ui.post(() -> { waiting = false; splash("Node.js ne démarre pas. Fermez l'app et réessayez."); });
                    return;
                }
                if (!NodeService.running) NodeService.start(this);
                try { Thread.sleep(400); } catch (InterruptedException e) { return; }
            }
        }, "droidnode-wait").start();
    }

    private static boolean portOpen(String host, int port) {
        try (Socket so = new Socket()) {
            so.connect(new InetSocketAddress(host, port), 400);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private void splash(String msg) {
        String html = "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'>"
                + "<style>body{margin:0;height:100vh;display:grid;place-items:center;background:#0b0f14;color:#e6ebf1;font:15px system-ui,sans-serif}"
                + ".l{width:44px;height:44px;margin:0 auto 18px;border-radius:50%;border:3px solid #1f2731;border-top-color:#10b981;animation:s .8s linear infinite}"
                + "@keyframes s{to{transform:rotate(360deg)}}svg{display:block;margin:0 auto 22px}</style>"
                + "<div style='text-align:center'><svg width=64 height=64 viewBox='0 0 24 24' fill=none stroke='#34d399' stroke-width=1.6 stroke-linejoin=round>"
                + "<path d='M12 2.6l8.2 4.7v9.4L12 21.4l-8.2-4.7V7.3z'/><circle cx=12 cy=12 r=2.8 fill='#34d399' stroke=none /></svg>"
                + "<div class=l></div>" + msg + "</div>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    /** Couleur des barres système, envoyée par l'interface quand le thème change. */
    void setBars(String color, boolean light) {
        ui.post(() -> {
            try {
                int c = Color.parseColor(color);
                Window w = getWindow();
                w.setStatusBarColor(c);
                w.setNavigationBarColor(c);
                int f = w.getDecorView().getSystemUiVisibility();
                int lightFlags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                w.getDecorView().setSystemUiVisibility(light ? f | lightFlags : f & ~lightFlags);
            } catch (Exception ignored) {}
        });
    }

    @Override
    public void onBackPressed() {
        // l'interface ferme d'abord un panneau ouvert ou revient à l'onglet Apps
        web.evaluateJavascript("window.dnBack ? dnBack() : false", v -> {
            if (!"true".equals(v)) moveTaskToBack(true);
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
        if (!NodeService.running) NodeService.start(this);
    }

    @Override
    protected void onPause() {
        web.onPause();
        super.onPause();
    }
}
