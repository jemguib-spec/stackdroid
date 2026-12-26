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
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import kotlin.concurrent.thread

/** Écran unique : l'interface web de StackDroid dans une WebView, servie par le démon local. */
class MainActivity : Activity() {
    private lateinit var web: WebView
    @Volatile private var waiting = false
    /** Port de l'interface trouvé au démarrage (8090, ou un suivant si 8090 était occupé). */
    @Volatile private var uiPort = NodeRuntime.PORT
    /** Sauvegarde à enregistrer après le choix de l'emplacement (sélecteur de fichiers d'Android). */
    private var pendingExport: File? = null
    /** Réponse attendue par un <input type="file"> de l'interface (archive .zip à envoyer…). */
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    /** Demande de l'appareil photo (scan d'un QR code) en attente de la réponse de l'utilisateur. */
    private var cameraRequest: PermissionRequest? = null
    /** App demandée par un raccourci de l'écran d'accueil : l'interface la démarre puis l'ouvre. */
    @Volatile private var pendingLaunch: String? = null
    /** Installation d'une nouvelle version : l'avancement arrive dans window.dnUpdate({ state, message }). */
    private val updates = Updates(this) { state, message ->
        val r = JSONObject().put("state", state).put("message", message)
        runOnUiThread { web.evaluateJavascript("window.dnUpdate && window.dnUpdate($r)", null) }
    }

    companion object {
        private const val REQ_EXPORT = 41
        private const val REQ_IMPORT = 42
        private const val REQ_CHOOSE = 43
        private const val REQ_STORAGE = 44
        private const val REQ_CAMERA = 45
    }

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
            // la WebView suit la taille de police d'Android (jusqu'à 200 %) : on la respecte,
            // mais plafonnée à 150 % pour que l'interface reste utilisable sur tous les écrans
            settings.textZoom = settings.textZoom.coerceIn(100, 150)
            addJavascriptInterface(Bridge(), "DroidNodeApp")
            // sans WebChromeClient, confirm() / prompt() / alert() ne s'affichent pas dans une WebView
            webChromeClient = object : WebChromeClient() {
                // appareil photo : seulement l'image, et seulement pour l'interface de StackDroid
                override fun onPermissionRequest(request: PermissionRequest) = runOnUiThread {
                    val ours = request.origin.host == "127.0.0.1" && request.origin.port == uiPort
                    if (!ours || !request.resources.contentEquals(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))) request.deny()
                    else if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) request.grant(request.resources)
                    else {
                        cameraRequest?.deny()
                        cameraRequest = request
                        requestPermissions(arrayOf(Manifest.permission.CAMERA), REQ_CAMERA)
                    }
                }
                override fun onPermissionRequestCanceled(request: PermissionRequest) { if (cameraRequest === request) cameraRequest = null }
                // <input type="file"> : ouvre le sélecteur de fichiers d'Android (archives, sauvegardes…)
                override fun onShowFileChooser(view: WebView?, callback: ValueCallback<Array<Uri>>?, params: FileChooserParams?): Boolean {
                    fileCallback?.onReceiveValue(null)
                    fileCallback = callback
                    val i = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                    return try {
                        @Suppress("DEPRECATION")
                        startActivityForResult(Intent.createChooser(i, "Choisir un fichier"), REQ_CHOOSE)
                        true
                    } catch (e: Exception) { fileCallback = null; false }
                }
            }
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val u = request.url
                    if (u.host == "127.0.0.1" && u.port == uiPort) return false
                    // tout le reste (GitHub, apps partagées, liens externes) s'ouvre dans le navigateur
                    runCatching { startActivity(Intent(Intent.ACTION_VIEW, u)) }
                    return true
                }
            }
        }
        setContentView(web)
        updates.register()
        splash("Démarrage du moteur Node.js…")

        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        // auto-test de la CI : accepté uniquement sur émulateur, pour qu'une autre app ne puisse pas l'activer
        val emulator = Build.HARDWARE in setOf("ranchu", "goldfish") || Build.FINGERPRINT.startsWith("generic")
        if (emulator && intent?.getBooleanExtra("selftest", false) == true) NodeService.selftest = true
        pendingLaunch = AppShortcuts.appOf(intent)
        NodeService.start(this)
        waitForServer()
    }

    /** Raccourci touché alors que StackDroid était déjà ouvert. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val app = AppShortcuts.appOf(intent) ?: return
        pendingLaunch = app
        if (!waiting) web.evaluateJavascript("window.dnCheckLaunch && window.dnCheckLaunch()", null)
    }

    override fun onDestroy() {
        updates.unregister()
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        updates.resume()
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
            <div><b>stackdroid</b><p>${esc(msg)}</p>${if (detail.isNotEmpty()) "<pre>${esc(detail)}</pre>" else ""}</div>
        """.trimIndent()
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
    }

    private fun esc(s: String) = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

    /** Attend que NOTRE démon réponde (il doit accepter notre token) puis charge l'interface. */
    private fun waitForServer() {
        waiting = true
        thread(name = "droidnode-wait", isDaemon = true) {
            val deadline = System.currentTimeMillis() + 90_000 // la 1re extraction peut prendre un moment
            while (System.currentTimeMillis() < deadline) {
                val token = NodeRuntime.token(this)
                val port = NodeRuntime.uiPort(this)
                if (token != null && NodeRuntime.isOurDaemon(port, token)) {
                    uiPort = port
                    runOnUiThread { web.loadUrl("http://127.0.0.1:$port/#token=$token") }
                    waiting = false
                    return@thread
                }
                if (!NodeService.running) NodeService.start(this)
                Thread.sleep(400)
            }
            val log = runCatching { NodeRuntime.stdoutLog(this).readText().takeLast(4000) }.getOrDefault("")
            runOnUiThread { splash("Le moteur Node.js ne démarre pas.", log) }
            waiting = false
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_CAMERA) return
        val r = cameraRequest ?: return
        cameraRequest = null
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) r.grant(r.resources) else r.deny()
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_CHOOSE) {
            val uri = data?.data
            fileCallback?.onReceiveValue(if (resultCode == RESULT_OK && uri != null) arrayOf(uri) else null)
            fileCallback = null
            return
        }
        val uri = data?.data
        if (resultCode != RESULT_OK || uri == null) { pendingExport = null; return }
        when (requestCode) {
            REQ_EXPORT -> {
                val src = pendingExport ?: return
                pendingExport = null
                Toast.makeText(this, "Enregistrement en cours, gardez StackDroid ouvert…", Toast.LENGTH_LONG).show()
                thread(name = "droidnode-export") {
                    // plusieurs Go possibles : copie au fil de l'eau, et un fichier incomplet n'est pas laissé en place
                    val ok = runCatching {
                        contentResolver.openOutputStream(uri)!!.use { out -> src.inputStream().use { it.copyTo(out, 1 shl 20) } } == src.length()
                    }.getOrDefault(false)
                    if (!ok) runCatching { android.provider.DocumentsContract.deleteDocument(contentResolver, uri) }
                    runOnUiThread { Toast.makeText(this, if (ok) "Sauvegarde enregistrée" else "Enregistrement impossible (place insuffisante ?)", Toast.LENGTH_LONG).show() }
                }
            }
            REQ_IMPORT -> {
                Toast.makeText(this, "Lecture du fichier…", Toast.LENGTH_LONG).show()
                thread(name = "droidnode-import") {
                    // le fichier choisi est envoyé au démon au fil de l'eau, qui le vérifie et le range avec les sauvegardes
                    val resp = try {
                        contentResolver.openInputStream(uri)!!.use { NodeRuntime.upload(this, "/api/backups/upload", it) }
                            ?: JSONObject().put("error", "StackDroid ne répond pas").toString()
                    } catch (e: Exception) { JSONObject().put("error", "Lecture du fichier impossible : ${e.message}").toString() }
                    runOnUiThread { web.evaluateJavascript("window.dnImported && window.dnImported(${JSONObject.quote(resp)})", null) }
                }
            }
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
            getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("StackDroid", text))
        }
        /** Partage un texte (logs…) vers une autre app : messagerie, e-mail, Drive… */
        @JavascriptInterface fun share(title: String, text: String) = runOnUiThread {
            val send = Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_SUBJECT, title).putExtra(Intent.EXTRA_TEXT, text)
            runCatching { startActivity(Intent.createChooser(send, title)) }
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
            splash("StackDroid est arrêté.", "")
            finishAndRemoveTask()
        }
        /** Token de l'API : l'interface n'a jamais besoin de le demander à l'utilisateur. */
        @JavascriptInterface fun token(): String = NodeRuntime.token(this@MainActivity) ?: ""
        /** Démon injoignable ou token refusé : on recherche le démon et on recharge l'interface. */
        @JavascriptInterface fun reconnect() = runOnUiThread {
            if (!waiting) { splash("Reconnexion au moteur Node.js…"); waitForServer() }
        }
        /** Enregistre une sauvegarde (fichier de StackDroid) où l'utilisateur veut : Téléchargements, Drive… */
        @JavascriptInterface fun exportFile(path: String, name: String) = runOnUiThread {
            val f = File(path).canonicalFile
            val dir = File(NodeRuntime.homeDir(this@MainActivity), "backups").canonicalPath + File.separator
            if (!f.path.startsWith(dir) || !f.isFile) return@runOnUiThread // seulement les sauvegardes
            pendingExport = f
            val i = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, name)
            @Suppress("DEPRECATION")
            runCatching { startActivityForResult(i, REQ_EXPORT) }
        }
        /** Choisit un fichier de sauvegarde ; la réponse arrive dans window.dnImported(json). */
        @JavascriptInterface fun importFile() = runOnUiThread {
            val i = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            @Suppress("DEPRECATION")
            runCatching { startActivityForResult(i, REQ_IMPORT) }
        }
        /** Lecture des dossiers du téléphone (/sdcard…) pour les apps « Dossier ». */
        @JavascriptInterface fun hasStorage(): Boolean =
            checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        @JavascriptInterface fun requestStorage() = runOnUiThread {
            requestPermissions(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE), REQ_STORAGE)
        }
        /** Épingle un raccourci de l'app sur l'écran d'accueil ("ok", "updated" ou "unsupported"). */
        @JavascriptInterface fun pinShortcut(name: String, color: String): String =
            runCatching { AppShortcuts.pin(this@MainActivity, name, color) }.getOrDefault("unsupported")
        /** Même chose avec le logo de l'app (PNG en base64), fourni par l'image de son conteneur. */
        @JavascriptInterface fun pinShortcutIcon(name: String, color: String, pngBase64: String): String = runCatching {
            val bytes = android.util.Base64.decode(pngBase64, android.util.Base64.DEFAULT)
            AppShortcuts.pin(this@MainActivity, name, color, android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size))
        }.getOrDefault("unsupported")
        /** App demandée par un raccourci (vide s'il n'y en a pas) ; la demande n'est rendue qu'une fois. */
        @JavascriptInterface fun takeLaunch(): String { val a = pendingLaunch ?: ""; pendingLaunch = null; return a }
        /** Liste des apps existantes (JSON) : grise les raccourcis des apps supprimées. */
        @JavascriptInterface fun syncShortcuts(namesJson: String) {
            runCatching {
                val arr = org.json.JSONArray(namesJson)
                AppShortcuts.sync(this@MainActivity, (0 until arr.length()).map { arr.getString(it) }.toSet())
            }
        }
        /** Ouvre une adresse dans le navigateur d'Android (interface web d'une app). */
        @JavascriptInterface fun openUrl(url: String) = runOnUiThread {
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
        }
        /** Installe la nouvelle version téléchargée par le démon (contrôlée, puis confirmée par l'utilisateur). */
        @JavascriptInterface fun installUpdate(path: String) = runOnUiThread { updates.install(path) }
        /** Réseau facturé au volume (mobile, partage de connexion) : à signaler avant un gros téléchargement. */
        @JavascriptInterface fun isMetered(): Boolean =
            getSystemService(android.net.ConnectivityManager::class.java).isActiveNetworkMetered
        @JavascriptInterface fun appVersion(): String = packageManager.getPackageInfo(packageName, 0).versionName ?: ""
        @JavascriptInterface fun stdoutLog(): String =
            runCatching { File(NodeRuntime.stdoutLog(this@MainActivity).path).readText().takeLast(20000) }.getOrDefault("")
        /** Bureau d'une app (VNC du conteneur, ex. Antigravity) affiché dans StackDroid, sans navigateur. */
        @JavascriptInterface fun openVnc(port: Int, password: String, title: String, scale: String, web: String, app: String) =
            openVncAudio(port, password, title, scale, web, app, 4713)
        /** Même chose avec le port du son du conteneur (variable AUDIO_PORT). */
        @JavascriptInterface fun openVncAudio(port: Int, password: String, title: String, scale: String, web: String, app: String, audio: Int) = runOnUiThread {
            if (port !in 1..65535) return@runOnUiThread
            // une tâche à part par app (comme une fenêtre) : revenir à StackDroid, valider une double
            // authentification ou ouvrir StackDroid par son icône ne ferme jamais le bureau
            startActivity(Intent(this@MainActivity, dev.droidnode.vnc.VncActivity::class.java)
                .setData(Uri.parse("stackdroid-desktop://app/" + Uri.encode(app.ifEmpty { port.toString() })))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_DOCUMENT)
                .putExtra("port", port).putExtra("password", password).putExtra("title", title)
                .putExtra("scale", scale).putExtra("web", web).putExtra("app", app)
                .putExtra("audio", if (audio in 1..65534) audio else 4713))
        }
    }
}
