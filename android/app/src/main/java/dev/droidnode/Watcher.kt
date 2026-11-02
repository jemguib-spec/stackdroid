package dev.droidnode

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.service.quicksettings.TileService
import org.json.JSONObject
import kotlin.concurrent.thread

/**
 * Suit le démon depuis le service Android (toutes les 5 s, en local) :
 *  - événements importants → notifications (plantages répétés, mise à jour réussie ou annulée,
 *    app qui ne répond plus…) avec un bouton « Redémarrer » ;
 *  - résumé (apps en ligne) → texte de la notification permanente, widget et tuile des réglages rapides.
 */
class Watcher(private val ctx: Context, private val onSummary: (String) -> Unit) {
    companion object {
        const val CHANNEL_ALERTS = "alerts"
        const val ACTION_RESTART_APP = "dev.droidnode.RESTART_APP"
        const val EXTRA_APP = "app"
        /** Dernier résumé connu (pour le widget et la tuile, même quand le service vient de démarrer). */
        @Volatile var lastSummary: JSONObject? = null

        fun notifId(app: String?) = 1000 + ((app ?: "").hashCode() and 0xffff)
    }

    @Volatile private var running = true
    private var lastId = -1L
    private var lastText = ""

    fun start() {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL_ALERTS, "Alertes des apps", NotificationManager.IMPORTANCE_DEFAULT).apply {
            description = "Plantages, mises à jour, apps qui ne répondent plus"
        })
        thread(name = "droidnode-watcher", isDaemon = true) {
            while (running) {
                runCatching { tick() }
                Thread.sleep(5000)
            }
        }
    }

    fun stop() { running = false }

    private fun tick() {
        // résumé : notification permanente, widget, tuile
        NodeRuntime.api(ctx, "GET", "/api/summary")?.let { (code, body) ->
            if (code != 200) return@let
            val s = JSONObject(body)
            lastSummary = s
            Prefs.setSummary(ctx, body)
            val text = summaryText(s)
            if (text != lastText) {
                lastText = text
                onSummary(text)
                StatusWidget.updateAll(ctx)
                runCatching { TileService.requestListeningState(ctx, ComponentName(ctx, ServerTile::class.java)) }
            }
        }
        // événements à notifier
        val (code, body) = NodeRuntime.api(ctx, "GET", "/api/events?after=${maxOf(lastId, 0)}") ?: return
        if (code != 200) return
        val r = JSONObject(body)
        val last = r.optLong("last")
        if (lastId < 0) { lastId = last; return } // au démarrage : pas de rafale d'anciens événements
        if (last < lastId) lastId = 0 // le démon a redémarré : ses événements sont tous nouveaux
        val events = r.optJSONArray("events") ?: return
        for (i in 0 until events.length()) {
            val ev = events.getJSONObject(i)
            if (ev.optLong("id") <= lastId) continue
            if (ev.optBoolean("notify")) notify(ev)
        }
        lastId = last
    }

    private fun notify(ev: JSONObject) {
        val app = if (ev.isNull("app")) null else ev.optString("app")
        val type = ev.optString("type")
        val open = PendingIntent.getActivity(ctx, 2, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val b = Notification.Builder(ctx, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(app ?: "StackDroid")
            .setContentText(ev.optString("message"))
            .setStyle(Notification.BigTextStyle().bigText(ev.optString("message")))
            .setContentIntent(open)
            .setAutoCancel(true)
            .setCategory(if (ev.optString("level") == "error") Notification.CATEGORY_ERROR else Notification.CATEGORY_STATUS)
        if (app != null && type in setOf("crash", "health", "install-failed", "rollback-failed")) {
            val restart = PendingIntent.getService(ctx, notifId(app),
                Intent(ctx, NodeService::class.java).setAction(ACTION_RESTART_APP).putExtra(EXTRA_APP, app),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            b.addAction(Notification.Action.Builder(null, "Redémarrer", restart).build())
        }
        ctx.getSystemService(NotificationManager::class.java).notify(notifId(app), b.build())
    }
}

/** « 2 apps en ligne sur 3 » */
fun summaryText(s: JSONObject?): String {
    if (s == null) return "Vos serveurs Node.js tournent en arrière-plan"
    val total = s.optInt("total"); val on = s.optInt("running")
    return when {
        total == 0 -> "Aucune app pour l’instant"
        on == total -> if (total == 1) "1 app en ligne" else "$total apps en ligne"
        else -> "$on app${if (on > 1) "s" else ""} en ligne sur $total"
    }
}
