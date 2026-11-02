package dev.droidnode

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.widget.RemoteViews
import org.json.JSONObject

/** Widget de l'écran d'accueil : état des apps (en ligne, plantée…), touche pour ouvrir StackDroid. */
class StatusWidget : AppWidgetProvider() {
    companion object {
        fun updateAll(ctx: Context) {
            val mgr = AppWidgetManager.getInstance(ctx)
            val ids = mgr.getAppWidgetIds(ComponentName(ctx, StatusWidget::class.java))
            if (ids.isNotEmpty()) for (id in ids) mgr.updateAppWidget(id, views(ctx))
        }

        private fun views(ctx: Context): RemoteViews {
            val v = RemoteViews(ctx.packageName, R.layout.widget_status)
            val s = Watcher.lastSummary ?: Prefs.summary(ctx)?.let { runCatching { JSONObject(it) }.getOrNull() }
            val active = NodeService.running
            v.setTextViewText(R.id.w_state, if (!active) "Arrêté · touchez pour démarrer" else summaryText(s))
            val list = SpannableStringBuilder()
            val apps = s?.optJSONArray("apps")
            if (active && apps != null) {
                for (i in 0 until minOf(apps.length(), 6)) {
                    val a = apps.getJSONObject(i)
                    val st = a.optString("status")
                    val color = when (st) {
                        "running" -> 0xFF16A34A.toInt()
                        "crashed", "failed" -> 0xFFDC2626.toInt()
                        "restarting", "busy" -> 0xFFD97706.toInt()
                        else -> 0xFF8A8580.toInt()
                    }
                    if (list.isNotEmpty()) list.append('\n')
                    val start = list.length
                    list.append("● ")
                    list.setSpan(ForegroundColorSpan(color), start, start + 1, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    list.append(a.optString("name"))
                    if (st == "running" && !a.isNull("mem")) list.append("  ${a.optDouble("mem").toInt()} Mo")
                }
                if (apps.length() > 6) list.append("\n+ ${apps.length() - 6} autre(s)")
            }
            v.setTextViewText(R.id.w_list, list)
            val open = PendingIntent.getActivity(ctx, 3, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
            v.setOnClickPendingIntent(R.id.w_root, open)
            return v
        }
    }

    override fun onUpdate(ctx: Context, mgr: AppWidgetManager, ids: IntArray) { updateAll(ctx) }
}
