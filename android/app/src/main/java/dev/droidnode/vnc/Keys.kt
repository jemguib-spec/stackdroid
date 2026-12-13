package dev.droidnode.vnc

import android.view.KeyEvent

/**
 * Touches Android → « keysyms » X11 envoyés au bureau VNC. Verr. Maj et Verr. Num restent à Android :
 * il les applique déjà aux caractères envoyés (les transmettre inverserait la casse).
 */
object Keys {
    const val SHIFT_L = 0xffe1
    const val CTRL_L = 0xffe3
    const val ALT_L = 0xffe9
    const val SUPER_L = 0xffeb
    const val ESCAPE = 0xff1b
    const val TAB = 0xff09
    const val RETURN = 0xff0d
    const val BACKSPACE = 0xff08

    private val special = mapOf(
        KeyEvent.KEYCODE_ESCAPE to ESCAPE,
        KeyEvent.KEYCODE_TAB to TAB,
        KeyEvent.KEYCODE_ENTER to RETURN,
        KeyEvent.KEYCODE_NUMPAD_ENTER to 0xff8d,
        KeyEvent.KEYCODE_DEL to BACKSPACE,
        KeyEvent.KEYCODE_FORWARD_DEL to 0xffff,
        KeyEvent.KEYCODE_INSERT to 0xff63,
        KeyEvent.KEYCODE_MOVE_HOME to 0xff50,
        KeyEvent.KEYCODE_MOVE_END to 0xff57,
        KeyEvent.KEYCODE_PAGE_UP to 0xff55,
        KeyEvent.KEYCODE_PAGE_DOWN to 0xff56,
        KeyEvent.KEYCODE_DPAD_LEFT to 0xff51,
        KeyEvent.KEYCODE_DPAD_UP to 0xff52,
        KeyEvent.KEYCODE_DPAD_RIGHT to 0xff53,
        KeyEvent.KEYCODE_DPAD_DOWN to 0xff54,
        KeyEvent.KEYCODE_SHIFT_LEFT to SHIFT_L,
        KeyEvent.KEYCODE_SHIFT_RIGHT to 0xffe2,
        KeyEvent.KEYCODE_CTRL_LEFT to CTRL_L,
        KeyEvent.KEYCODE_CTRL_RIGHT to 0xffe4,
        KeyEvent.KEYCODE_ALT_LEFT to ALT_L,
        KeyEvent.KEYCODE_META_LEFT to SUPER_L,
        KeyEvent.KEYCODE_META_RIGHT to 0xffec,
        KeyEvent.KEYCODE_SCROLL_LOCK to 0xff14,
        KeyEvent.KEYCODE_SYSRQ to 0xff61,
        KeyEvent.KEYCODE_BREAK to 0xff13,
        KeyEvent.KEYCODE_MENU to 0xff67,
        KeyEvent.KEYCODE_SPACE to 0x20,
    ) + (0 until 12).associate { (KeyEvent.KEYCODE_F1 + it) to (0xffbe + it) }

    /** Touche de commande (Échap, flèches, F1…, modificateurs) ; null pour une touche qui écrit. */
    fun special(keyCode: Int): Int? = special[keyCode]

    /** Caractère → keysym : Latin-1 tel quel, le reste en Unicode (TigerVNC les accepte). */
    fun ofChar(c: Int): Int = when {
        c == '\n'.code -> RETURN
        c == '\t'.code -> TAB
        c in 0x20..0x7e || c in 0xa0..0xff -> c
        else -> 0x01000000 or c
    }
}
