package dev.droidnode.vnc

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.text.InputType
import android.view.HapticFeedbackConstants
import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.PointerIcon
import android.view.View
import android.view.ViewConfiguration
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Affiche le bureau VNC et lui transmet les gestes, la souris et le clavier.
 *
 * - Doigt : toucher = clic gauche, appui long = clic droit, glisser = glisser-déposer (bouton
 *   gauche tenu), deux doigts = molette.
 * - Souris (Bluetooth / USB) : position, trois boutons et molette, avec la forme du curseur du bureau.
 * - Clavier physique : toutes les touches (Échap, Tab, flèches, F1…F12, Ctrl, Alt, Super), AltGr et
 *   accents (AZERTY compris) ; clavier de l'écran pour taper sans clavier physique.
 *
 * Le bureau est redimensionné à la taille de la vue divisée par [zoom] (pixels de l'appareil par
 * pixel du bureau) : à 1, chaque pixel du bureau est un pixel de l'écran, l'image est nette.
 */
@SuppressLint("ViewConstructor")
class VncView(context: Context) : View(context) {
    @Volatile var client: RfbClient? = null
        set(v) { field = v; asked = null; resizeChecked = false; synchronized(pending) { full = true } }

    /** Pixels de l'appareil par pixel du bureau souhaités (règle la taille demandée au bureau). */
    var zoom = 1f
        set(v) { field = v; scheduleResize() }

    /** Clavier de l'écran ouvert : la vue rapetisse mais le bureau garde sa taille (pas de va-et-vient). */
    var imeOpen = false
        set(v) { if (field != v) { field = v; if (!v) scheduleResize(); invalidate() } }

    /** Ctrl / Alt « collants » de la barre d'outils, appliqués à la prochaine touche. */
    var stickyCtrl = false
    var stickyAlt = false
    var onStickyUsed: (() -> Unit)? = null

    private var bmp: Bitmap? = null
    private val pending = Rect()
    private var full = true
    private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
    private var scale = 1f
    private var offX = 0f
    private var offY = 0f
    private var asked: Pair<Int, Int>? = null
    @Volatile private var resizeChecked = false
    private var cursorIcon: PointerIcon? = null

    init {
        isFocusable = true
        isFocusableInTouchMode = true
        setBackgroundColor(Color.BLACK)
    }

    // ---------- image ----------

    /** Appelé par le fil de lecture VNC. */
    fun frameChanged(x: Int, y: Int, w: Int, h: Int) {
        // première image : on sait maintenant si le bureau accepte de prendre la taille de l'écran
        if (!resizeChecked && client?.canResize == true) { resizeChecked = true; post { scheduleResize() } }
        synchronized(pending) { pending.union(x, y, x + w, y + h) }
        postInvalidateOnAnimation()
    }

    fun desktopResized() {
        synchronized(pending) { full = true }
        post { scheduleResize() }
        postInvalidateOnAnimation()
    }

    fun cursorChanged(pixels: IntArray, w: Int, h: Int, hotX: Int, hotY: Int) { post {
        cursorIcon = runCatching {
            if (w == 0 || h == 0) PointerIcon.getSystemIcon(context, PointerIcon.TYPE_NULL)
            else {
                val b = Bitmap.createBitmap(pixels, w, h, Bitmap.Config.ARGB_8888)
                val s = scale.coerceIn(0.5f, 4f)
                val sb = if (abs(s - 1f) < 0.05f) b else Bitmap.createScaledBitmap(b, maxOf(1, (w * s).roundToInt()), maxOf(1, (h * s).roundToInt()), true)
                PointerIcon.create(sb, (hotX * s).coerceIn(0f, sb.width - 1f), (hotY * s).coerceIn(0f, sb.height - 1f))
            }
        }.getOrNull()
        pointerIcon = cursorIcon
    } }

    override fun onResolvePointerIcon(event: MotionEvent, pointerIndex: Int): PointerIcon? =
        cursorIcon ?: super.onResolvePointerIcon(event, pointerIndex)

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        scheduleResize()
    }

    private val resizeTask = Runnable {
        val c = client ?: return@Runnable
        if (imeOpen || width == 0 || height == 0 || !c.canResize) return@Runnable
        // dimensions paires, bornées : Xvnc et Electron préfèrent, et un écran minuscule n'a pas de sens
        val tw = ((width / zoom).toInt() and 1.inv()).coerceIn(480, 8192)
        val th = ((height / zoom).toInt() and 1.inv()).coerceIn(360, 8192)
        if (tw == c.width && th == c.height) { asked = null; return@Runnable }
        if (asked == tw to th) return@Runnable // déjà demandé (refusé ?) : pas de boucle
        asked = tw to th
        c.resize(tw, th)
    }

    fun scheduleResize() {
        removeCallbacks(resizeTask)
        postDelayed(resizeTask, 250)
    }

    override fun onDraw(canvas: Canvas) {
        val c = client ?: return
        var b = bmp
        synchronized(c.lock) {
            val w = c.width; val h = c.height
            if (w == 0 || h == 0) return
            var r: Rect
            synchronized(pending) {
                if (b == null || b!!.width != w || b!!.height != h) {
                    b = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).apply { setHasAlpha(false) }
                    bmp = b; full = true
                }
                r = if (full) Rect(0, 0, w, h) else Rect(pending).apply { if (!intersect(0, 0, w, h)) setEmpty() }
                full = false; pending.setEmpty()
            }
            if (!r.isEmpty) b!!.setPixels(c.fb, r.top * w + r.left, w, r.left, r.top, r.width(), r.height())
        }
        val bm = b ?: return
        place(bm.width, bm.height)
        canvas.save()
        canvas.translate(offX, offY)
        canvas.scale(scale, scale)
        paint.isFilterBitmap = scale != 1f
        canvas.drawBitmap(bm, 0f, 0f, paint)
        canvas.restore()
    }

    /** Échelle et position : le bureau entier, centré ; clavier de l'écran ouvert : le bas reste visible. */
    private fun place(fw: Int, fh: Int) {
        val vw = width.toFloat(); val vh = height.toFloat()
        if (imeOpen) {
            // même échelle qu'avant l'ouverture du clavier : on montre le bas (zone de saisie)
            offX = ((vw - fw * scale) / 2f).roundToInt().toFloat()
            offY = if (fh * scale > vh) (vh - fh * scale).roundToInt().toFloat() else ((vh - fh * scale) / 2f).roundToInt().toFloat()
            return
        }
        var s = min(vw / fw, vh / fh)
        if (abs(s - 1f) < 0.01f) s = 1f // pixel pour pixel : net
        scale = s
        offX = ((vw - fw * s) / 2f).roundToInt().toFloat()
        offY = ((vh - fh * s) / 2f).roundToInt().toFloat()
    }

    private fun rx(x: Float) = ((x - offX) / scale).toInt()
    private fun ry(y: Float) = ((y - offY) / scale).toInt()

    // ---------- souris ----------

    private fun isMouse(e: MotionEvent) =
        e.isFromSource(InputDevice.SOURCE_MOUSE) || e.getToolType(0) == MotionEvent.TOOL_TYPE_MOUSE

    private fun mouseMask(e: MotionEvent): Int {
        val s = e.buttonState
        var m = 0
        if (s and MotionEvent.BUTTON_PRIMARY != 0) m = m or 1
        if (s and MotionEvent.BUTTON_TERTIARY != 0) m = m or 2
        if (s and MotionEvent.BUTTON_SECONDARY != 0) m = m or 4
        return m
    }

    override fun onGenericMotionEvent(e: MotionEvent): Boolean {
        val c = client ?: return super.onGenericMotionEvent(e)
        if (!e.isFromSource(InputDevice.SOURCE_CLASS_POINTER)) return super.onGenericMotionEvent(e)
        when (e.actionMasked) {
            MotionEvent.ACTION_HOVER_MOVE, MotionEvent.ACTION_HOVER_ENTER,
            MotionEvent.ACTION_BUTTON_PRESS, MotionEvent.ACTION_BUTTON_RELEASE -> c.pointer(rx(e.x), ry(e.y), mouseMask(e))
            MotionEvent.ACTION_SCROLL -> {
                scroll(c, rx(e.x), ry(e.y), e.getAxisValue(MotionEvent.AXIS_VSCROLL), 4, 5)
                scroll(c, rx(e.x), ry(e.y), e.getAxisValue(MotionEvent.AXIS_HSCROLL), 7, 6)
            }
            else -> return super.onGenericMotionEvent(e)
        }
        return true
    }

    private fun scroll(c: RfbClient, x: Int, y: Int, v: Float, positive: Int, negative: Int) {
        if (v == 0f) return
        repeat(abs(v).roundToInt().coerceIn(1, 10)) { c.wheel(x, y, if (v > 0) positive else negative) }
    }

    // ---------- doigt ----------

    private enum class Mode { NONE, PENDING, DRAG, SCROLL, DONE }
    private var mode = Mode.NONE
    private var downX = 0f; private var downY = 0f
    private var lastX = 0f; private var lastY = 0f
    private var scrollAcc = 0f
    private val slop = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
    private val scrollStep = 28f * resources.displayMetrics.density

    private val longPress = Runnable {
        val c = client ?: return@Runnable
        if (mode != Mode.PENDING) return@Runnable
        mode = Mode.DONE
        performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        val x = rx(downX); val y = ry(downY)
        c.pointer(x, y, 4); c.pointer(x, y, 0)
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(e: MotionEvent): Boolean {
        val c = client ?: return true
        if (isMouse(e)) { c.pointer(rx(e.x), ry(e.y), mouseMask(e)); return true }
        when (e.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                if (!hasFocus()) requestFocus()
                downX = e.x; downY = e.y; lastX = e.x; lastY = e.y
                mode = Mode.PENDING
                c.pointer(rx(e.x), ry(e.y), 0)
                postDelayed(longPress, ViewConfiguration.getLongPressTimeout().toLong())
            }
            MotionEvent.ACTION_POINTER_DOWN -> {
                removeCallbacks(longPress)
                if (mode == Mode.DRAG) c.pointer(rx(lastX), ry(lastY), 0)
                mode = Mode.SCROLL; scrollAcc = 0f
                lastY = avgY(e)
            }
            MotionEvent.ACTION_MOVE -> when (mode) {
                Mode.PENDING -> if (abs(e.x - downX) > slop || abs(e.y - downY) > slop) {
                    removeCallbacks(longPress)
                    mode = Mode.DRAG
                    c.pointer(rx(downX), ry(downY), 1)
                    c.pointer(rx(e.x), ry(e.y), 1)
                    lastX = e.x; lastY = e.y
                }
                Mode.DRAG -> { c.pointer(rx(e.x), ry(e.y), 1); lastX = e.x; lastY = e.y }
                Mode.SCROLL -> {
                    val y = avgY(e)
                    scrollAcc += y - lastY; lastY = y
                    // le doigt monte : le contenu monte (molette vers le bas), comme sur le téléphone
                    while (scrollAcc <= -scrollStep) { c.wheel(rx(downX), ry(downY), 5); scrollAcc += scrollStep }
                    while (scrollAcc >= scrollStep) { c.wheel(rx(downX), ry(downY), 4); scrollAcc -= scrollStep }
                }
                else -> {}
            }
            MotionEvent.ACTION_UP -> {
                removeCallbacks(longPress)
                when (mode) {
                    Mode.PENDING -> { val x = rx(downX); val y = ry(downY); c.pointer(x, y, 1); c.pointer(x, y, 0) }
                    Mode.DRAG -> c.pointer(rx(e.x), ry(e.y), 0)
                    else -> {}
                }
                mode = Mode.NONE
            }
            MotionEvent.ACTION_CANCEL -> {
                removeCallbacks(longPress)
                if (mode == Mode.DRAG) c.pointer(rx(lastX), ry(lastY), 0)
                mode = Mode.NONE
            }
        }
        return true
    }

    private fun avgY(e: MotionEvent): Float { var s = 0f; for (i in 0 until e.pointerCount) s += e.getY(i); return s / e.pointerCount }

    // ---------- clavier ----------

    private val pressed = HashMap<Int, Int>()
    private var deadAccent = 0

    override fun onKeyDown(keyCode: Int, event: KeyEvent) = handleKey(event) || super.onKeyDown(keyCode, event)
    override fun onKeyUp(keyCode: Int, event: KeyEvent) = handleKey(event) || super.onKeyUp(keyCode, event)
    override fun onKeyMultiple(keyCode: Int, repeatCount: Int, event: KeyEvent) = handleKey(event) || super.onKeyMultiple(keyCode, repeatCount, event)

    /** Touche (clavier physique ou de l'écran) envoyée au bureau ; false : laissée à Android. */
    fun handleKey(e: KeyEvent): Boolean {
        val c = client ?: return false
        val code = e.keyCode
        when (code) {
            // clic droit d'une souris : Android le transforme en « retour », on l'ignore
            KeyEvent.KEYCODE_BACK -> return e.isFromSource(InputDevice.SOURCE_MOUSE)
            KeyEvent.KEYCODE_VOLUME_UP, KeyEvent.KEYCODE_VOLUME_DOWN, KeyEvent.KEYCODE_VOLUME_MUTE,
            KeyEvent.KEYCODE_POWER, KeyEvent.KEYCODE_HOME, KeyEvent.KEYCODE_APP_SWITCH -> return false
            // AltGr : seul le caractère produit (@, €, #…) compte, pas un « Alt » pour le bureau
            KeyEvent.KEYCODE_ALT_RIGHT -> return true
        }
        if (e.action == KeyEvent.ACTION_MULTIPLE) {
            if (code == KeyEvent.KEYCODE_UNKNOWN) e.characters?.let { type(it) }
            return true
        }
        val down = e.action == KeyEvent.ACTION_DOWN
        if (!down) {
            val sym = pressed.remove(code) ?: return true
            c.key(sym, false)
            if (!isModifier(sym)) releaseSticky(c)
            return true
        }
        var sym = Keys.special(code)
        if (sym == null) {
            var meta = e.metaState and (KeyEvent.META_CTRL_MASK or KeyEvent.META_META_MASK).inv()
            if (meta and KeyEvent.META_ALT_RIGHT_ON == 0) meta = meta and KeyEvent.META_ALT_MASK.inv()
            var uc = e.getUnicodeChar(meta)
            if (uc == 0) return false
            if (uc and KeyCharacterMap.COMBINING_ACCENT != 0) { deadAccent = uc and KeyCharacterMap.COMBINING_ACCENT_MASK; return true }
            if (deadAccent != 0) {
                val composed = KeyEvent.getDeadChar(deadAccent, uc)
                if (composed != 0) uc = composed else tap(c, Keys.ofChar(deadAccent))
                deadAccent = 0
            }
            sym = Keys.ofChar(uc)
        }
        if (!isModifier(sym) && e.repeatCount == 0) pressSticky(c)
        pressed[code] = sym
        c.key(sym, true)
        return true
    }

    private fun isModifier(sym: Int) = sym in 0xffe1..0xffee

    private fun pressSticky(c: RfbClient) {
        if (stickyCtrl) c.key(Keys.CTRL_L, true)
        if (stickyAlt) c.key(Keys.ALT_L, true)
    }

    private fun releaseSticky(c: RfbClient) {
        if (!stickyCtrl && !stickyAlt) return
        if (stickyCtrl) c.key(Keys.CTRL_L, false)
        if (stickyAlt) c.key(Keys.ALT_L, false)
        stickyCtrl = false; stickyAlt = false
        onStickyUsed?.invoke()
    }

    /** Appuie et relâche une touche (avec Ctrl / Alt collants s'ils sont actifs). */
    fun tap(keysym: Int) { client?.let { tap(it, keysym) } }

    private fun tap(c: RfbClient, keysym: Int) {
        pressSticky(c)
        c.key(keysym, true); c.key(keysym, false)
        releaseSticky(c)
    }

    /** Texte tapé au clavier de l'écran ou collé. */
    fun type(text: String) {
        val c = client ?: return
        text.codePoints().forEach { tap(c, Keys.ofChar(it)) }
    }

    override fun onCheckIsTextEditor() = true

    override fun onCreateInputConnection(out: EditorInfo): InputConnection {
        // « mot de passe visible » : le clavier envoie chaque lettre tout de suite, sans suggestions
        out.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        out.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_ACTION_NONE
        return object : BaseInputConnection(this, false) {
            private var composing = ""
            private fun replace(text: String) {
                var p = 0
                while (p < composing.length && p < text.length && composing[p] == text[p]) p++
                repeat(composing.length - p) { tap(Keys.BACKSPACE) }
                type(text.substring(p))
            }
            override fun commitText(text: CharSequence, newCursorPosition: Int): Boolean { replace(text.toString()); composing = ""; return true }
            override fun setComposingText(text: CharSequence, newCursorPosition: Int): Boolean { replace(text.toString()); composing = text.toString(); return true }
            override fun finishComposingText(): Boolean { composing = ""; return true }
            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
                repeat(beforeLength.coerceAtMost(200)) { tap(Keys.BACKSPACE) }
                repeat(afterLength.coerceAtMost(200)) { tap(0xffff) }
                return true
            }
            override fun sendKeyEvent(event: KeyEvent): Boolean { handleKey(event); return true }
            override fun performEditorAction(actionCode: Int): Boolean { tap(Keys.RETURN); return true }
        }
    }
}
