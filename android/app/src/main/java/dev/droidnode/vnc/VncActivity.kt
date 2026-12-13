package dev.droidnode.vnc

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Bureau d'une app (Antigravity…) affiché directement dans StackDroid, sans navigateur : connexion
 * VNC au conteneur sur le téléphone. La taille du bureau suit l'écran (rotation, multi-fenêtre).
 *
 * Extras : port (VNC), password, title, scale (facteur d'échelle de l'interface du conteneur,
 * variable SCALE), web (adresse noVNC, en secours), app (nom, pour retenir la taille choisie),
 * audio (port du son du conteneur, AUDIO_PORT : sortie, + 1 : micro).
 */
class VncActivity : Activity() {
    private lateinit var view: VncView
    private lateinit var status: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var retryBtn: Button
    private lateinit var ctrlBtn: Button
    private lateinit var altBtn: Button
    private var client: RfbClient? = null
    private var attempts = 0
    private var lastClip: String? = null

    private val port by lazy { intent.getIntExtra("port", 5901) }
    private val password by lazy { intent.getStringExtra("password") }
    private val remoteScale by lazy { intent.getStringExtra("scale")?.toFloatOrNull()?.takeIf { it in 0.5f..4f } ?: 2f }
    private val web by lazy { intent.getStringExtra("web") }
    private val prefKey by lazy { "size_" + (intent.getStringExtra("app") ?: port.toString()) }
    private val prefs by lazy { getSharedPreferences("vnc", Context.MODE_PRIVATE) }
    /** Son du bureau : haut-parleurs et micro de l'appareil (ports AUDIO_PORT et AUDIO_PORT + 1). */
    private val audio by lazy { AudioLink(intent.getIntExtra("audio", 4713)) }
    private lateinit var soundBtn: Button
    private lateinit var micBtn: Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        title = intent.getStringExtra("title") ?: "Bureau"
        window.statusBarColor = Color.BLACK
        window.navigationBarColor = Color.BLACK
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        view = VncView(this)
        view.remoteScale = remoteScale
        view.zoom = zoomFor(prefs.getFloat(prefKey, 1f))
        view.onStickyUsed = { runOnUiThread { paintSticky() } }

        val bar = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setBackgroundColor(0xff1c1917.toInt()) }
        fun btn(label: String, desc: String, on: (Button) -> Unit) = Button(this, null, android.R.attr.borderlessButtonStyle).apply {
            text = label; contentDescription = desc; isAllCaps = false
            setTextColor(Color.WHITE); setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            minWidth = 0; minimumWidth = 0; minHeight = 0; minimumHeight = 0
            setPadding(dp(12), dp(6), dp(12), dp(6))
            isFocusable = false // le clavier physique reste sur le bureau
            setOnClickListener { on(this) }
            bar.addView(this)
        }
        btn("⌨", "Clavier de l'écran") { toggleKeyboard() }
        btn("Échap", "Échap") { view.tap(Keys.ESCAPE) }
        btn("Tab", "Tabulation") { view.tap(Keys.TAB) }
        ctrlBtn = btn("Ctrl", "Ctrl pour la prochaine touche") { view.stickyCtrl = !view.stickyCtrl; paintSticky() }
        altBtn = btn("Alt", "Alt pour la prochaine touche") { view.stickyAlt = !view.stickyAlt; paintSticky() }
        btn("Coller", "Envoyer le presse-papiers au bureau") { pasteToDesktop() }
        soundBtn = btn("Son", "Haut-parleurs (son du bureau)") { toggleSound() }
        micBtn = btn("Micro", "Micro de l'appareil vers le bureau") { toggleMic() }
        btn("Taille", "Taille de l'interface") { chooseSize() }
        btn("Vue entière", "Annuler la loupe (pincer pour zoomer)") { view.resetMagnify() }
        if (!web.isNullOrEmpty()) btn("Navigateur", "Ouvrir dans le navigateur (noVNC)") {
            runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(web))) }
        }
        btn("StackDroid", "Revenir à StackDroid (le bureau reste ouvert)") { backToStackDroid() }
        btn("Fermer", "Fermer le bureau") { finishAndRemoveTask() }
        val scroller = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            setBackgroundColor(0xff1c1917.toInt())
            addView(bar)
        }

        statusText = TextView(this).apply {
            setTextColor(Color.WHITE); setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f); gravity = Gravity.CENTER
            setPadding(dp(24), 0, dp(24), dp(12))
        }
        retryBtn = Button(this).apply { text = "Réessayer"; isAllCaps = false; setOnClickListener { attempts = 0; connect() } }
        status = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
            setBackgroundColor(0xcc000000.toInt())
            addView(TextView(context).apply {
                text = this@VncActivity.title; setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f); gravity = Gravity.CENTER; setPadding(0, 0, 0, dp(8))
            })
            addView(statusText)
            addView(retryBtn, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            if (!web.isNullOrEmpty()) addView(Button(context).apply {
                text = "Ouvrir dans le navigateur"; isAllCaps = false
                setOnClickListener { runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(web))) } }
            })
        }
        val stage = FrameLayout(this).apply {
            addView(view, FrameLayout.LayoutParams(-1, -1))
            addView(status, FrameLayout.LayoutParams(-1, -1))
        }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            addView(scroller, LinearLayout.LayoutParams(-1, -2))
            addView(stage, LinearLayout.LayoutParams(-1, 0, 1f))
        }
        setContentView(root)
        fullscreen(root)
        view.requestFocus()
        setTaskDescription(android.app.ActivityManager.TaskDescription(title.toString()))
        warnChildProcessLimit()
    }

    /** Le bureau reste dans sa tâche (écran des apps récentes) : rien n'est perdu en revenant. */
    private fun backToStackDroid() {
        runCatching {
            startActivity(Intent(this, dev.droidnode.MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() = backToStackDroid()

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent) // même app rouverte : la session en cours continue telle quelle
    }

    /**
     * Android 12 et plus arrêtent les processus d'une app au-delà de 32 « processus enfants » pour
     * tout le téléphone, surtout quand on la quitte (double authentification Google…) : Antigravity
     * était tué et relancé, la connexion perdue. Seul l'utilisateur peut lever cette limite.
     */
    private fun warnChildProcessLimit() {
        if (Build.VERSION.SDK_INT < 31 || prefs.getBoolean("phantomOk", false)) return
        val monitored = runCatching { android.provider.Settings.Global.getString(contentResolver, "settings_enable_monitor_phantom_procs") }.getOrNull()
        if (monitored == "false") return
        val a14 = Build.VERSION.SDK_INT >= 34
        val how = if (a14) "Options pour les développeurs → activez « Désactiver les restrictions des processus enfants » (Disable child process restrictions)."
            else "Depuis un ordinateur : adb shell settings put global settings_enable_monitor_phantom_procs false"
        val b = AlertDialog.Builder(this)
            .setTitle("Garder le bureau ouvert en arrière-plan")
            .setMessage("Android limite le nombre de programmes lancés par une app et peut fermer ceux du bureau quand vous quittez StackDroid (par exemple pour valider une connexion Google). Antigravity repart alors de zéro.\n\nPour l'éviter : $how")
            .setNegativeButton("Plus tard", null)
            .setNeutralButton("Ne plus afficher") { _, _ -> prefs.edit().putBoolean("phantomOk", true).apply() }
        if (a14) b.setPositiveButton("Ouvrir les options") { _, _ ->
            runCatching { startActivity(Intent(android.provider.Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)) }
                .onFailure { runCatching { startActivity(Intent(android.provider.Settings.ACTION_DEVICE_INFO_SETTINGS)) } }
        }
        b.show()
    }

    /** Plein écran (barres d'Android cachées, glisser depuis un bord pour les revoir). */
    private fun fullscreen(root: View) {
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            window.insetsController?.let {
                it.hide(WindowInsets.Type.systemBars())
                it.systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
            root.setOnApplyWindowInsetsListener { v, insets ->
                val cut = insets.getInsets(WindowInsets.Type.displayCutout())
                val ime = insets.getInsets(WindowInsets.Type.ime()).bottom
                v.setPadding(cut.left, cut.top, cut.right, maxOf(cut.bottom, ime))
                view.imeOpen = insets.isVisible(WindowInsets.Type.ime())
                insets
            }
        } else {
            // Android 8 à 10 : la fenêtre rapetisse quand le clavier de l'écran s'ouvre
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
            root.viewTreeObserver.addOnGlobalLayoutListener {
                val full = root.rootView.height
                view.imeOpen = full > 0 && full - root.height > full / 5
            }
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && Build.VERSION.SDK_INT >= 30) window.insetsController?.hide(WindowInsets.Type.systemBars())
    }

    override fun onStart() {
        super.onStart()
        attempts = 0
        connect()
        if (prefs.getBoolean("sound", true)) audio.startSpeaker()
        if (prefs.getBoolean("mic", false) && hasMicPermission()) audio.startMic()
        paintAudio()
    }

    override fun onStop() {
        super.onStop()
        disconnect()
        audio.stop() // le micro n'écoute jamais quand le bureau n'est pas à l'écran
    }

    private fun hasMicPermission() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun toggleSound() {
        val on = !audio.speaker
        prefs.edit().putBoolean("sound", on).apply()
        if (on) audio.startSpeaker() else audio.stopSpeaker()
        paintAudio()
    }

    private fun toggleMic() {
        if (audio.mic) { audio.stopMic(); prefs.edit().putBoolean("mic", false).apply(); paintAudio(); return }
        if (!hasMicPermission()) { requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQ_MIC); return }
        prefs.edit().putBoolean("mic", true).apply()
        audio.startMic(); paintAudio()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_MIC && hasMicPermission()) { prefs.edit().putBoolean("mic", true).apply(); audio.startMic(); paintAudio() }
    }

    private fun paintAudio() {
        soundBtn.text = if (audio.speaker) "Son" else "Son coupé"
        soundBtn.setBackgroundColor(if (audio.speaker) Color.TRANSPARENT else 0xff57534e.toInt())
        micBtn.text = if (audio.mic) "Micro actif" else "Micro"
        micBtn.setBackgroundColor(if (audio.mic) 0xffb91c1c.toInt() else Color.TRANSPARENT)
    }

    private companion object { const val REQ_MIC = 51 }

    private fun disconnect() {
        view.removeCallbacks(retryTask)
        client?.close(); client = null; view.client = null
    }

    private val retryTask = Runnable { connect() }

    private fun connect() {
        disconnect()
        showStatus(if (attempts == 0) "Connexion au bureau…" else "Le bureau démarre… (essai ${attempts + 1})", retry = false)
        val c = RfbClient("127.0.0.1", port, password, object : RfbClient.Listener {
            override fun onConnected(name: String, width: Int, height: Int) = runOnUiThread { if (client != null) { attempts = 0; status.visibility = View.GONE } }
            override fun onResize(width: Int, height: Int) = view.desktopResized()
            override fun onFrame(x: Int, y: Int, w: Int, h: Int) = view.frameChanged(x, y, w, h)
            override fun onCursor(pixels: IntArray, w: Int, h: Int, hotX: Int, hotY: Int) = view.cursorChanged(pixels, w, h, hotX, hotY)
            override fun onClipboard(text: String) = runOnUiThread {
                lastClip = text
                runCatching { getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Bureau", text)) }
            }
            override fun onDisconnected(error: String) = runOnUiThread { failed(error) }
        })
        client = c
        view.client = c
        c.start()
    }

    private fun failed(error: String) {
        if (client == null) return
        client = null; view.client = null
        // conteneur en cours de démarrage (ou redémarré) : on réessaie un moment avant d'abandonner
        val refused = error.contains("ne répond pas") || error.contains("fermé")
        if (refused && attempts < 30) {
            attempts++
            showStatus("Le bureau démarre… (essai ${attempts + 1})\n$error", retry = false)
            view.postDelayed(retryTask, 2000)
        } else showStatus(error, retry = true)
    }

    private fun showStatus(msg: String, retry: Boolean) {
        statusText.text = msg
        retryBtn.visibility = if (retry) View.VISIBLE else View.GONE
        status.visibility = View.VISIBLE
    }

    private fun paintSticky() {
        ctrlBtn.setBackgroundColor(if (view.stickyCtrl) 0xff57534e.toInt() else Color.TRANSPARENT)
        altBtn.setBackgroundColor(if (view.stickyAlt) 0xff57534e.toInt() else Color.TRANSPARENT)
    }

    private fun toggleKeyboard() {
        val imm = getSystemService(InputMethodManager::class.java)
        view.requestFocus()
        if (view.imeOpen) imm.hideSoftInputFromWindow(view.windowToken, 0)
        else imm.showSoftInput(view, InputMethodManager.SHOW_FORCED)
    }

    /** Presse-papiers du téléphone → bureau, puis Ctrl+V. */
    private fun pasteToDesktop() {
        val text = runCatching {
            getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.coerceToText(this)?.toString()
        }.getOrNull()
        val c = client ?: return
        if (text.isNullOrEmpty()) return
        c.clipboard(text)
        lastClip = text
        view.postDelayed({ client?.let { it.key(Keys.CTRL_L, true); it.key('v'.code, true); it.key('v'.code, false); it.key(Keys.CTRL_L, false) } }, 150)
    }

    /** Pixels de l'appareil par pixel du bureau : densité de l'écran / échelle de l'interface du bureau. */
    private fun zoomFor(factor: Float): Float {
        val z = resources.displayMetrics.density / remoteScale * factor
        // taille normale ou plus grande : jamais moins d'un pixel d'écran par pixel du bureau (net)
        return if (factor >= 1f) maxOf(1f, z) else maxOf(0.5f, z)
    }

    private fun chooseSize() {
        val labels = arrayOf("Plus petite (plus de place)", "Normale", "Plus grande", "Très grande")
        val values = floatArrayOf(0.75f, 1f, 1.3f, 1.6f)
        val cur = values.indexOfFirst { it == prefs.getFloat(prefKey, 1f) }.coerceAtLeast(0)
        AlertDialog.Builder(this)
            .setTitle("Taille de l'interface")
            .setSingleChoiceItems(labels, cur) { d, i ->
                prefs.edit().putFloat(prefKey, values[i]).apply()
                view.zoom = zoomFor(values[i])
                d.dismiss()
            }
            .setNegativeButton("Annuler", null)
            .show()
    }

    // touches qui n'arrivent pas jusqu'à la vue (focus ailleurs) : envoyées quand même au bureau
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode == KeyEvent.KEYCODE_BACK && !event.isFromSource(android.view.InputDevice.SOURCE_MOUSE)) return super.dispatchKeyEvent(event)
        if (client != null && view.handleKey(event)) return true
        return super.dispatchKeyEvent(event)
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
}
