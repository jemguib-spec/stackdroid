package dev.droidnode

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.Inet4Address
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * Service au premier plan qui fait tourner le démon StackDroid (node src/server.js) en continu :
 * notification permanente, verrous de veille CPU/Wi-Fi, relance automatique si le démon s'arrête.
 */
class NodeService : Service() {
    companion object {
        const val ACTION_STOP = "dev.droidnode.STOP"
        private const val CHANNEL = "droidnode"
        private const val NOTIF_ID = 1
        @Volatile var running = false
        /** Mode auto-test (CI sur émulateur) : activé par MainActivity avec l'extra « selftest ». */
        @Volatile var selftest = false

        fun start(ctx: Context) {
            ctx.startForegroundService(Intent(ctx, NodeService::class.java))
        }
        fun stop(ctx: Context) {
            ctx.startService(Intent(ctx, NodeService::class.java).setAction(ACTION_STOP))
        }
    }

    private val stopping = AtomicBoolean(false)
    @Volatile private var process: Process? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var netCallback: ConnectivityManager.NetworkCallback? = null
    private var defaultCallback: ConnectivityManager.NetworkCallback? = null
    private var batteryReceiver: BroadcastReceiver? = null
    private var watcher: Watcher? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        Prefs.setRunning(this, true)
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Serveur StackDroid", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Indique que les serveurs Node.js tournent en arrière-plan"
            setShowBadge(false)
        })
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIF_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTIF_ID, notification())

        wakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "droidnode:node").apply { setReferenceCounted(false); acquire() }
        @Suppress("DEPRECATION")
        wifiLock = (applicationContext.getSystemService(WIFI_SERVICE) as WifiManager)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "droidnode:wifi").apply { setReferenceCounted(false); acquire() }
        watchNetwork()
        watchBattery()
        thread(name = "droidnode-supervisor", isDaemon = true) { supervise() }
        // notifications d'alerte, texte de la notification permanente, widget et tuile
        watcher = Watcher(this) { text ->
            if (!stopping.get()) getSystemService(NotificationManager::class.java).notify(NOTIF_ID, notification(text))
        }.also { it.start() }
        StatusWidget.updateAll(this)
        refreshTile()
    }

    private fun refreshTile() {
        runCatching { android.service.quicksettings.TileService.requestListeningState(this, android.content.ComponentName(this, ServerTile::class.java)) }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            Prefs.setRunning(this, false) // arrêt voulu : ne pas relancer après une mise à jour
            shutdown()
            return START_NOT_STICKY
        }
        if (intent?.action == Watcher.ACTION_RESTART_APP) {
            val app = intent.getStringExtra(Watcher.EXTRA_APP)
            if (app != null) thread(name = "droidnode-restart") {
                val r = NodeRuntime.api(this, "POST", "/api/apps/${java.net.URLEncoder.encode(app, "UTF-8").replace("+", "%20")}/restart", ByteArray(0), timeoutMs = 60_000)
                val nm = getSystemService(NotificationManager::class.java)
                if (r != null && r.first == 200) nm.cancel(Watcher.notifId(app))
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        shutdown()
        super.onDestroy()
    }

    private fun notification(text: String = "Vos serveurs Node.js tournent en arrière-plan"): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 1, Intent(this, NodeService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("StackDroid est actif")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Arrêter", stop).build())
            .build()
    }

    /** Lance le démon et le relance s'il s'arrête (délai progressif en cas d'échecs répétés). */
    private fun supervise() {
        try {
            NodeRuntime.prepare(this)
        } catch (e: Exception) {
            NodeRuntime.stdoutLog(this).apply { parentFile?.mkdirs() }.appendText("Préparation impossible : $e\n")
            return
        }
        var failures = 0
        while (!stopping.get()) {
            val startedAt = SystemClock.elapsedRealtime()
            val code = try {
                val pb = ProcessBuilder(NodeRuntime.nodeBin(this).path, "src/server.js")
                    .directory(NodeRuntime.projectDir(this))
                    .redirectErrorStream(true)
                    .redirectOutput(ProcessBuilder.Redirect.appendTo(NodeRuntime.stdoutLog(this)))
                pb.environment().putAll(NodeRuntime.env(this))
                if (selftest) pb.environment()["DROIDNODE_SELFTEST"] = "1"
                val p = pb.start()
                process = p
                p.waitFor()
            } catch (e: Exception) {
                NodeRuntime.stdoutLog(this).appendText("Lancement de node impossible : $e\n")
                -1
            } finally {
                process = null
            }
            if (stopping.get()) break
            failures = if (SystemClock.elapsedRealtime() - startedAt > 60_000) 0 else failures + 1
            val delay = minOf(30_000L, 1000L shl minOf(failures, 5))
            NodeRuntime.stdoutLog(this).appendText("Démon arrêté (code $code), relance dans ${delay / 1000} s\n")
            SystemClock.sleep(delay)
        }
    }

    private fun shutdown() {
        if (!stopping.compareAndSet(false, true)) return
        running = false
        watcher?.stop()
        StatusWidget.updateAll(this)
        refreshTile()
        val p = process
        thread(name = "droidnode-stop") {
            // SIGTERM : le démon arrête proprement les apps et les partages, puis se termine
            p?.destroy()
            if (p != null && !p.waitFor(10, TimeUnit.SECONDS)) p.destroyForcibly()
            wakeLock?.let { if (it.isHeld) it.release() }
            wifiLock?.let { if (it.isHeld) it.release() }
            netCallback?.let { runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) } }
            defaultCallback?.let { runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) } }
            batteryReceiver?.let { runCatching { unregisterReceiver(it) } }
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    /**
     * Niveau de batterie et branchement, écrits pour le démon (battery.json) : il met en pause les apps
     * réglées « seulement sur secteur » ou « sous X % » (src/power.js), puis les relance.
     */
    private fun watchBattery() {
        val r = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context, intent: Intent) {
                if (intent.action == Intent.ACTION_BATTERY_CHANGED) writeBattery(intent)
                else registerBatterySticky()?.let { writeBattery(it) }
            }
        }
        val f = IntentFilter().apply {
            addAction(Intent.ACTION_BATTERY_CHANGED)
            addAction(Intent.ACTION_POWER_CONNECTED)
            addAction(Intent.ACTION_POWER_DISCONNECTED)
            addAction(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED)
        }
        runCatching {
            val sticky = if (Build.VERSION.SDK_INT >= 33) registerReceiver(r, f, Context.RECEIVER_NOT_EXPORTED) else registerReceiver(r, f)
            batteryReceiver = r
            sticky?.let { writeBattery(it) }
        }
    }

    private fun registerBatterySticky(): Intent? =
        runCatching { registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) }.getOrNull()

    private fun writeBattery(i: Intent) {
        val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100).takeIf { it > 0 } ?: 100
        if (level < 0) return
        val status = i.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        val plugged = i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        val saver = runCatching { getSystemService(PowerManager::class.java).isPowerSaveMode }.getOrDefault(false)
        val json = JSONObject()
            .put("level", level * 100 / scale)
            .put("charging", charging)
            .put("plugged", plugged)
            .put("saver", saver)
            .put("at", java.time.Instant.now().toString())
        runCatching {
            val f = File(NodeRuntime.homeDir(this), "battery.json")
            f.parentFile?.mkdirs()
            val tmp = File(f.parentFile, "battery.json.tmp")
            tmp.writeText(json.toString())
            tmp.renameTo(f)
        }
    }

    /** Écrit les adresses IPv4 du téléphone pour le démon (Android lui interdit de les lire lui-même). */
    private fun watchNetwork() {
        val cm = getSystemService(ConnectivityManager::class.java)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = writeIps(cm)
            override fun onLost(network: Network) = writeIps(cm)
            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) = writeIps(cm)
        }
        runCatching {
            cm.registerNetworkCallback(android.net.NetworkRequest.Builder().build(), cb)
            netCallback = cb
        }
        writeIps(cm)
        // Wi-Fi ou réseau mobile, pour la synchronisation « Wi-Fi seulement » (src/net-type.js)
        val def = object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = writeNet(caps)
            override fun onLost(network: Network) = writeNet(null)
        }
        runCatching {
            cm.registerDefaultNetworkCallback(def)
            defaultCallback = def
        }
        if (cm.activeNetwork == null) writeNet(null)
    }

    private var lastNet: String? = null
    @Synchronized private fun writeNet(caps: NetworkCapabilities?) {
        val type = when {
            caps == null -> "none"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "mobile"
            else -> "unknown" // VPN qui ne dit pas ce qu'il utilise
        }
        if (type == lastNet) return
        runCatching {
            val f = File(NodeRuntime.homeDir(this), "net.json")
            f.parentFile?.mkdirs()
            val tmp = File(f.parentFile, "net.json.tmp")
            tmp.writeText(JSONObject().put("type", type).toString())
            if (tmp.renameTo(f)) lastNet = type
        }
    }

    @Suppress("DEPRECATION")
    private fun writeIps(cm: ConnectivityManager) {
        val list = JSONArray()
        val seen = HashSet<String>()
        for (n in cm.allNetworks) {
            val lp = cm.getLinkProperties(n) ?: continue
            for (la in lp.linkAddresses) {
                val a = la.address
                if (a is Inet4Address && !a.isLoopbackAddress && seen.add(a.hostAddress ?: continue)) {
                    list.put(JSONObject().put("ip", a.hostAddress).put("iface", lp.interfaceName ?: "?"))
                }
            }
        }
        // Wi-Fi en premier
        val sorted = (0 until list.length()).map { list.getJSONObject(it) }
            .sortedByDescending { it.optString("iface").startsWith("wlan") }
        runCatching {
            val f = File(NodeRuntime.homeDir(this), "ips.json")
            f.parentFile?.mkdirs()
            f.writeText(JSONArray(sorted).toString())
        }
    }
}
