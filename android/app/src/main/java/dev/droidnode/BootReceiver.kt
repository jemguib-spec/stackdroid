package dev.droidnode

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Relance StackDroid au démarrage du téléphone et après une mise à jour de l'APK (si activé). */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED -> if (Prefs.bootEnabled(ctx)) NodeService.start(ctx)
            Intent.ACTION_MY_PACKAGE_REPLACED -> if (Prefs.wasRunning(ctx)) NodeService.start(ctx)
        }
    }
}

object Prefs {
    private fun p(ctx: Context) = ctx.getSharedPreferences("droidnode", Context.MODE_PRIVATE)
    fun bootEnabled(ctx: Context) = p(ctx).getBoolean("boot", true)
    fun setBootEnabled(ctx: Context, on: Boolean) = p(ctx).edit().putBoolean("boot", on).apply()
    fun wasRunning(ctx: Context) = p(ctx).getBoolean("running", false)
    fun setRunning(ctx: Context, on: Boolean) = p(ctx).edit().putBoolean("running", on).apply()
    /** Dernier résumé des apps (JSON de /api/summary), pour le widget. */
    fun summary(ctx: Context): String? = p(ctx).getString("summary", null)
    fun setSummary(ctx: Context, json: String) = p(ctx).edit().putString("summary", json).apply()
}
