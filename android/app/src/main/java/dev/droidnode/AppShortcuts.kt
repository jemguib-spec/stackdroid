package dev.droidnode

import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.Icon

/**
 * Raccourcis d'apps sur l'écran d'accueil d'Android : un appui ouvre StackDroid, qui démarre l'app
 * si elle est arrêtée puis l'ouvre (interface web ou visionneuse VNC). Chaque raccourci est choisi
 * par l'utilisateur, depuis la fiche de l'app.
 */
object AppShortcuts {
    const val EXTRA_APP = "dev.droidnode.APP"
    private const val ACTION_LAUNCH = "dev.droidnode.LAUNCH_APP"

    private fun id(name: String) = "app:$name"

    /** Nom de l'app demandée par un raccourci, ou null si l'intent ne vient pas d'un raccourci. */
    fun appOf(intent: Intent?): String? =
        intent?.takeIf { it.action == ACTION_LAUNCH }?.getStringExtra(EXTRA_APP)?.takeIf { it.isNotBlank() }

    /** Demande au lanceur d'épingler le raccourci. Retourne "ok", "updated" ou "unsupported". */
    fun pin(ctx: Context, name: String, color: String, logo: Bitmap? = null): String {
        val sm = ctx.getSystemService(ShortcutManager::class.java) ?: return "unsupported"
        val intent = Intent(ACTION_LAUNCH).setClass(ctx, MainActivity::class.java)
            .putExtra(EXTRA_APP, name)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val info = ShortcutInfo.Builder(ctx, id(name))
            .setShortLabel(name.take(24))
            .setLongLabel("Ouvrir $name")
            .setIcon(Icon.createWithAdaptiveBitmap(if (logo != null) logoIcon(logo) else icon(name, color)))
            .setIntent(intent)
            .build()
        // déjà épinglé : on met à jour son icône et son nom plutôt que d'en demander un deuxième
        if (sm.pinnedShortcuts.any { it.id == info.id }) {
            sm.enableShortcuts(listOf(info.id))
            sm.updateShortcuts(listOf(info))
            return "updated"
        }
        if (!sm.isRequestPinShortcutSupported) return "unsupported"
        return if (sm.requestPinShortcut(info, null)) "ok" else "unsupported"
    }

    /** Apps supprimées : leurs raccourcis restent sur l'écran d'accueil mais sont grisés. */
    fun sync(ctx: Context, names: Set<String>) {
        val sm = ctx.getSystemService(ShortcutManager::class.java) ?: return
        val pinned = sm.pinnedShortcuts.filter { it.id.startsWith("app:") }
        val gone = pinned.filter { it.id.removePrefix("app:") !in names && it.isEnabled }.map { it.id }
        if (gone.isNotEmpty()) sm.disableShortcuts(gone, "Cette app n'existe plus dans StackDroid")
        val back = pinned.filter { it.id.removePrefix("app:") in names && !it.isEnabled }.map { it.id }
        if (back.isNotEmpty()) sm.enableShortcuts(back)
    }

    /** Icône adaptative avec le logo de l'app, centré sur fond blanc dans la zone toujours visible. */
    private fun logoIcon(logo: Bitmap): Bitmap {
        val size = 432
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        c.drawColor(Color.WHITE)
        val box = size * 0.5f // le logo dans le cercle central (72 dp sur 108)
        val s = box / maxOf(logo.width, logo.height)
        val w = logo.width * s; val h = logo.height * s
        val dst = android.graphics.RectF((size - w) / 2f, (size - h) / 2f, (size + w) / 2f, (size + h) / 2f)
        c.drawBitmap(logo, null, dst, Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG))
        return bmp
    }

    /** Icône adaptative : initiales de l'app en blanc sur la couleur de son type (Node, Python, conteneur). */
    private fun icon(name: String, color: String): Bitmap {
        val size = 432 // 108 dp × 4 : icône adaptative, seul le cercle central de 72 dp est toujours visible
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        c.drawColor(runCatching { Color.parseColor(color) }.getOrDefault(Color.parseColor("#2563eb")))
        val words = name.split(Regex("[^\\p{L}\\p{N}]+")).filter { it.isNotEmpty() }
        val letters = (if (words.size >= 2) "${words[0][0]}${words[1][0]}" else name.filter { it.isLetterOrDigit() }.take(2))
            .ifEmpty { "?" }.uppercase()
        val p = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            this.color = Color.WHITE
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            textAlign = Paint.Align.CENTER
            textSize = if (letters.length > 1) size * 0.26f else size * 0.32f
        }
        val y = size / 2f - (p.descent() + p.ascent()) / 2f
        c.drawText(letters, size / 2f, y, p)
        return bmp
    }
}
