package dev.droidnode

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.io.File
import java.security.MessageDigest
import kotlin.concurrent.thread

/**
 * Installation d'une nouvelle version de StackDroid, téléchargée par le démon (src/update.js).
 * L'APK est contrôlé avant d'ouvrir l'écran d'Android : même app, version plus récente, même clé de signature.
 * StackDroid ne propose jamais de désinstaller : cela effacerait les données.
 *
 * report(état, message) : "checking", "permission", "confirm", "cancelled" ou "error".
 */
class Updates(private val activity: MainActivity, private val report: (String, String) -> Unit) {
    companion object {
        private const val ACTION_STATUS = "dev.droidnode.INSTALL_STATUS"

        fun dir(ctx: Context) = File(ctx.cacheDir, "update")

        /** Empreintes de la clé qui signe l'app installée (transmises au démon, voir NodeRuntime.env). */
        fun certs(ctx: Context): Set<String> =
            runCatching { fingerprints(ctx.packageManager.getPackageInfo(ctx.packageName, FLAGS)) }.getOrDefault(emptySet())

        @Suppress("DEPRECATION")
        private val FLAGS = PackageManager.GET_SIGNATURES or (if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else 0)

        /** Empreintes SHA-256 des certificats de signature ; vide si Android ne les donne pas. */
        @Suppress("DEPRECATION")
        private fun fingerprints(p: PackageInfo): Set<String> {
            val list: Array<Signature>? = (if (Build.VERSION.SDK_INT >= 28) p.signingInfo?.apkContentsSigners else null) ?: p.signatures
            return list.orEmpty().map { s ->
                MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
            }.toSet()
        }

        @Suppress("DEPRECATION")
        private fun code(p: PackageInfo) = if (Build.VERSION.SDK_INT >= 28) p.longVersionCode else p.versionCode.toLong()
    }

    /** APK en attente de l'autorisation « Installer des applis inconnues ». */
    private var pending: File? = null
    @Volatile private var working = false

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                    @Suppress("DEPRECATION")
                    val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                    if (confirm != null && runCatching { activity.startActivity(confirm) }.isSuccess) report("confirm", "")
                    else report("error", "Android n’a pas pu ouvrir l’écran d’installation")
                }
                PackageInstaller.STATUS_SUCCESS -> Unit // Android a déjà remplacé (et relancé) l'app
                PackageInstaller.STATUS_FAILURE_ABORTED -> report("cancelled", "")
                else -> report("error", reason(status, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)))
            }
        }
    }

    fun register() {
        val f = IntentFilter(ACTION_STATUS)
        if (Build.VERSION.SDK_INT >= 33) activity.registerReceiver(receiver, f, Context.RECEIVER_NOT_EXPORTED)
        else @Suppress("UnspecifiedRegisterReceiverFlag") activity.registerReceiver(receiver, f)
    }
    fun unregister() { runCatching { activity.unregisterReceiver(receiver) } }

    private fun reason(status: Int, detail: String?) = when (status) {
        PackageInstaller.STATUS_FAILURE_CONFLICT -> "Cette version est signée avec une autre clé que l’app installée. Rien n’a changé. Ne désinstallez pas StackDroid : ses données seraient effacées."
        PackageInstaller.STATUS_FAILURE_STORAGE -> "Pas assez de place sur l’appareil"
        PackageInstaller.STATUS_FAILURE_BLOCKED -> "Installation bloquée par l’appareil (Play Protect ou réglage de sécurité)"
        PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> "Cette version ne convient pas à cet appareil"
        else -> "Installation refusée par Android" + if (detail.isNullOrEmpty()) "" else " ($detail)"
    }

    fun install(path: String) {
        val apk = File(path).canonicalFile
        if (apk.parentFile != dir(activity).canonicalFile || !apk.isFile) { report("error", "Fichier introuvable : téléchargez à nouveau"); return }
        if (!activity.packageManager.canRequestPackageInstalls()) {
            pending = apk
            report("permission", "")
            val i = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
            if (runCatching { activity.startActivity(i) }.isFailure) report("error", "Autorisez StackDroid à installer des applis dans les paramètres d’Android")
            return
        }
        pending = null
        if (working) return
        working = true
        report("checking", "")
        thread(name = "droidnode-update") {
            try {
                val problem = problem(apk)
                if (problem != null) report("error", problem) else commit(apk)
            } catch (e: Exception) {
                report("error", "Installation impossible : ${e.message}")
            } finally { working = false }
        }
    }

    /** Retour des paramètres d'Android : on continue si l'autorisation a été donnée. */
    fun resume() {
        val apk = pending ?: return
        pending = null
        if (activity.packageManager.canRequestPackageInstalls()) install(apk.path) else report("cancelled", "")
    }

    /** Raison pour laquelle Android refuserait cet APK, ou null. */
    private fun problem(apk: File): String? {
        val pm = activity.packageManager
        val next = pm.getPackageArchiveInfo(apk.path, FLAGS) ?: return "Fichier illisible : téléchargez à nouveau"
        if (next.packageName != activity.packageName) return "Ce fichier n’est pas StackDroid"
        if (code(next) <= code(pm.getPackageInfo(activity.packageName, 0))) return "Cette version n’est pas plus récente que celle installée"
        val mine = certs(activity)
        val theirs = fingerprints(next)
        if (mine.isNotEmpty() && theirs.isNotEmpty() && mine != theirs) return reason(PackageInstaller.STATUS_FAILURE_CONFLICT, null)
        return null
    }

    private fun commit(apk: File) {
        val installer = activity.packageManager.packageInstaller
        // restes d'un essai précédent (chacun garde une copie de l'APK)
        for (s in installer.mySessions) runCatching { installer.abandonSession(s.sessionId) }
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(activity.packageName)
            setSize(apk.length())
        }
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { s ->
                s.openWrite("stackdroid.apk", 0, apk.length()).use { out ->
                    apk.inputStream().use { it.copyTo(out, 1 shl 20) }
                    s.fsync(out)
                }
                // Android complète cet intent avec le résultat : il doit être modifiable
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                val back = PendingIntent.getBroadcast(activity, id, Intent(ACTION_STATUS).setPackage(activity.packageName), flags)
                s.commit(back.intentSender)
            }
        } catch (e: Exception) {
            runCatching { installer.abandonSession(id) }
            throw e
        }
    }
}
