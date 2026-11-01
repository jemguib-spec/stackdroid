package dev.droidnode

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.File
import java.net.InetSocketAddress
import java.net.Socket
import kotlin.concurrent.thread

/** Écran unique : l'interface web de DroidNode dans une WebView, servie par le démon local. */
class MainActivity : Activity() {
    private lateinit var web: WebView
    @Volatile private var waiting = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        val bg = if (night) Color.parseColor("#0c0c0d") else Color.parseColor("#fafaf9")
        window.statusBarColor = bg
        window.navigationBarColor = bg
        @Suppress("DEPRECATION")
        if (!night) window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR

        web = WebView(this).apply {
            setBackgroundColor(bg)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.setSupportMultipleWindows(false)
            addJavascriptInterface(Bridge(), "DroidNodeApp")
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val u = request.url
                    if (u.host == "127.0.0.1" && u.port == NodeRuntime.PORT) return false
                    // tout le reste (GitHub, apps partagées, liens externes) s'ouvre dans le navigateur
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, u)) }
                    return true
                }
            }
        }
        setContentView(web)
        splash("Démarrage du moteur Node.js…")

        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        // auto-test de la CI : accepté uniquement sur émulateur, pour qu'une autre app ne puisse pas l'activer
        val emulator = Build.HARDWARE in setOf("ranchu", "goldfish") || Build.FINGERPRINT.startsWith("generic")
        if (emulator && intent?.getBooleanExtra("selftest", false) == true) NodeService.selftest = true
        NodeService.start(this)
        waitForServer()
    }

    override fun onResume() {
        super.onResume()
        // revenu après « Arrêter » depuis la notification : on relance
        if (!NodeService.running && !waiting) {
            NodeService.start(this)
            splash("Redémarrage…")
            waitForServer()
        }
    }

    private fun splash(msg: String, detail: String = "") {
        val html = """
            <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
            <style>
              :root{color-scheme:light dark}
              body{margin:0;height:100vh;display:grid;place-items:center;font:15px system-ui,sans-serif;
                   background:#fafaf9;color:#1c1917;text-align:center}
              @media (prefers-color-scheme:dark){body{background:#0c0c0d;color:#ededec}}
              b{font-size:22px;letter-spacing:-.02em;display:block;margin-bottom:8px}
              p{opacity:.6;margin:0 24px}
              pre{opacity:.7;font-size:11px;text-align:left;white-space:pre-wrap;margin:16px;max-height:50vh;overflow:auto}
            </style>
            <div><b>droidnode</b><p>${esc(msg)}</p>${if (detail.isNotEmpty()) "<pre>${esc(detail)}</pre>" else ""}</div>
        """.trimIndent()
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
    }

    private fun esc(s: String) = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

    /** Attend que le démon réponde sur 127.0.0.1:8090 puis charge l'interface avec le token. */
    private fun waitForServer() {
        waiting = true
        thread(name = "droidnode-wait", isDaemon = true) {
            val deadline = System.currentTimeMillis() + 90_000 // la 1re extraction peut prendre un moment
            while (System.currentTimeMillis() < deadline) {
                val up = runCatching { Socket().use { it.connect(InetSocketAddress("127.0.0.1", NodeRuntime.PORT), 500) } }.isSuccess
                val token = NodeRuntime.token(this)
                if (up && token != null) {
                    runOnUiThread { web.loadUrl("http://127.0.0.1:${NodeRuntime.PORT}/#token=$token") }
                    waiting = false
                    return@thread
                }
                Thread.sleep(400)
            }
            val log = runCatching { NodeRuntime.stdoutLog(this).readText().takeLast(4000) }.getOrDefault("")
            runOnUiThread { splash("Le moteur Node.js ne démarre pas.", log) }
            waiting = false
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        web.evaluateJavascript("window.dnBack ? window.dnBack() : false") { r ->
            if (r != "true") moveTaskToBack(true) // l'app reste active en arrière-plan
        }
    }

    /** Fonctions natives accessibles depuis l'interface web (window.DroidNodeApp). */
    inner class Bridge {
        @JavascriptInterface fun copy(text: String) {
            getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("DroidNode", text))
        }
        @JavascriptInterface fun isBootEnabled() = Prefs.bootEnabled(this@MainActivity)
        @JavascriptInterface fun setBootEnabled(on: Boolean) = Prefs.setBootEnabled(this@MainActivity, on)
        @JavascriptInterface fun isBatteryOptimized() =
            !getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        @SuppressLint("BatteryLife")
        @JavascriptInterface fun requestBatteryExemption() = runOnUiThread {
            runCatching {
                startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
            }
        }
        @JavascriptInterface fun stopServer() = runOnUiThread {
            NodeService.stop(this@MainActivity)
            splash("DroidNode est arrêté.", "")
            finishAndRemoveTask()
        }
        @JavascriptInterface fun appVersion(): String = packageManager.getPackageInfo(packageName, 0).versionName ?: ""
        @JavascriptInterface fun stdoutLog(): String =
            runCatching { File(NodeRuntime.stdoutLog(this@MainActivity).path).readText().takeLast(20000) }.getOrDefault("")
    }
}
