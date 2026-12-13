package dev.droidnode.vnc

import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.Executors
import java.util.zip.Inflater

/**
 * Client VNC (protocole RFB 3.3 à 3.8) écrit pour StackDroid, sans dépendance : le bureau virtuel
 * d'un conteneur (TigerVNC) affiché directement dans l'app, sans navigateur ni noVNC.
 *
 * Pris en charge : authentification aucune / VNC (mot de passe), encodages Raw, CopyRect et ZRLE,
 * redimensionnement du bureau par le client (ExtendedDesktopSize, l'écran du conteneur suit celui
 * de l'appareil), curseur fourni par le serveur, presse-papiers texte, bip.
 *
 * Aucune classe Android ici : la même logique est testée sur ordinateur contre un vrai Xvnc.
 * L'image est gardée dans [fb] (0xAARRGGBB, largeur [width]) ; la lire sous [lock].
 */
class RfbClient(
    private val host: String,
    private val port: Int,
    private val password: String?,
    private val listener: Listener,
    /** Raw d'abord : le bureau est sur le même appareil, compresser coûterait du processeur pour rien. */
    private val encodings: IntArray = intArrayOf(ENC_COPYRECT, ENC_RAW, ENC_ZRLE),
) {
    interface Listener {
        /** Connexion établie (nom du bureau, taille initiale). */
        fun onConnected(name: String, width: Int, height: Int) {}
        /** Nouvelle taille du bureau : [fb] a été recréé. */
        fun onResize(width: Int, height: Int) {}
        /** Fin d'une mise à jour de l'image ; (x, y, w, h) englobe tout ce qui a changé. */
        fun onFrame(x: Int, y: Int, w: Int, h: Int) {}
        /** Forme du curseur (pixels 0xAARRGGBB, transparents hors du masque) ; w = 0 : curseur caché. */
        fun onCursor(pixels: IntArray, w: Int, h: Int, hotX: Int, hotY: Int) {}
        fun onClipboard(text: String) {}
        fun onBell() {}
        /** Connexion perdue ou refusée (message lisible), jamais appelé après [close]. */
        fun onDisconnected(error: String) {}
    }

    val lock = Any()
    @Volatile var fb = IntArray(0); private set
    @Volatile var width = 0; private set
    @Volatile var height = 0; private set
    @Volatile var name = ""; private set
    /** Le serveur accepte de changer la taille du bureau (ExtendedDesktopSize reçu). */
    @Volatile var canResize = false; private set

    @Volatile private var closed = false
    private var socket: Socket? = null
    private lateinit var input: DataInputStream
    private lateinit var output: DataOutputStream
    /** Envois sur un fil à part : Android interdit le réseau sur le fil de l'interface. */
    private val sender = Executors.newSingleThreadExecutor { r -> Thread(r, "vnc-send").apply { isDaemon = true } }
    private val inflater = Inflater()
    private var screenId = 0L
    private var screenFlags = 0L
    private var buttons = 0
    // zone modifiée depuis la dernière image complète
    private var dx0 = Int.MAX_VALUE; private var dy0 = Int.MAX_VALUE; private var dx1 = 0; private var dy1 = 0

    fun start(): Thread = Thread({ run() }, "vnc-read").apply { isDaemon = true; start() }

    fun close() {
        closed = true
        runCatching { socket?.close() }
        sender.shutdownNow()
    }

    private fun run() {
        try {
            val s = Socket()
            s.tcpNoDelay = true
            s.connect(InetSocketAddress(host, port), 5000)
            socket = s
            if (closed) { s.close(); return }
            input = DataInputStream(BufferedInputStream(s.getInputStream(), 1 shl 16))
            output = DataOutputStream(BufferedOutputStream(s.getOutputStream(), 1 shl 14))
            handshake()
            while (!closed) readMessage()
        } catch (e: Exception) {
            if (!closed) {
                closed = true
                runCatching { socket?.close() }
                sender.shutdownNow()
                listener.onDisconnected(describe(e))
            }
        } finally {
            inflater.end()
        }
    }

    private fun describe(e: Exception): String = when (e) {
        is java.net.ConnectException -> "Le bureau ne répond pas sur le port $port (app arrêtée ou encore en démarrage)."
        is java.net.SocketTimeoutException -> "Le bureau ne répond pas (délai dépassé)."
        is EOFException -> "Le bureau a fermé la connexion."
        is RfbException -> e.message ?: "Erreur VNC"
        else -> e.message ?: e.javaClass.simpleName
    }

    class RfbException(msg: String) : IOException(msg)

    // ---------- ouverture de session ----------

    private fun handshake() {
        val ver = ByteArray(12).also { input.readFully(it) }.toString(Charsets.US_ASCII)
        val m = Regex("""RFB (\d{3})\.(\d{3})""").find(ver) ?: throw RfbException("Ce port n'est pas un serveur VNC.")
        val minor = if (m.groupValues[1].toInt() > 3) 8 else m.groupValues[2].toInt().let { if (it >= 8) 8 else if (it >= 7) 7 else 3 }
        output.write("RFB 003.00$minor\n".toByteArray(Charsets.US_ASCII)); output.flush()

        val type: Int
        if (minor == 3) {
            type = input.readInt()
            if (type == 0) throw RfbException("Connexion refusée : " + readString())
        } else {
            val n = input.readUnsignedByte()
            if (n == 0) throw RfbException("Connexion refusée : " + readString())
            val types = ByteArray(n).also { input.readFully(it) }.map { it.toInt() and 0xff }
            type = when {
                2 in types && !password.isNullOrEmpty() -> 2
                1 in types -> 1
                2 in types -> 2
                else -> throw RfbException("Méthode d'authentification non prise en charge (${types.joinToString()}).")
            }
            output.writeByte(type); output.flush()
        }
        if (type == 2) {
            if (password.isNullOrEmpty()) throw RfbException("Mot de passe demandé : variable VNC_PASSWORD vide.")
            val challenge = ByteArray(16).also { input.readFully(it) }
            output.write(vncAuthResponse(password, challenge)); output.flush()
        }
        if (type == 2 || minor == 8) {
            if (input.readInt() != 0) {
                val why = if (minor == 8) runCatching { readString() }.getOrDefault("") else ""
                throw RfbException(if (type == 2) "Mot de passe refusé (variable VNC_PASSWORD).${if (why.isNotEmpty()) " $why" else ""}" else "Connexion refusée. $why")
            }
        }
        output.writeByte(1); output.flush() // partagé : un autre écran (noVNC) peut rester ouvert

        val w = input.readUnsignedShort(); val h = input.readUnsignedShort()
        input.skipFully(16) // format du serveur : remplacé par le nôtre
        name = readString()
        synchronized(lock) { allocate(w, h) }

        // 32 bits par pixel, petit-boutiste, rouge << 16 | vert << 8 | bleu : comme un int Android sans alpha
        send {
            writeByte(0); write(ByteArray(3))
            writeByte(32); writeByte(24); writeByte(0); writeByte(1)
            writeShort(255); writeShort(255); writeShort(255)
            writeByte(16); writeByte(8); writeByte(0); write(ByteArray(3))
            val enc = encodings + intArrayOf(ENC_EXT_DESKTOP_SIZE, ENC_DESKTOP_SIZE, ENC_CURSOR, ENC_LAST_RECT)
            writeByte(2); writeByte(0); writeShort(enc.size); enc.forEach { writeInt(it) }
        }
        listener.onConnected(name, w, h)
        requestUpdate(false)
    }

    private fun readString(): String {
        val n = input.readInt()
        if (n < 0 || n > 1 shl 24) throw RfbException("Réponse VNC invalide")
        return ByteArray(n).also { input.readFully(it) }.toString(Charsets.ISO_8859_1)
    }

    private fun DataInputStream.skipFully(n: Int) { var left = n; while (left > 0) { val k = skipBytes(left); if (k <= 0) { readByte(); left-- } else left -= k } }

    private fun allocate(w: Int, h: Int) {
        width = w; height = h
        fb = IntArray(w * h)
    }

    // ---------- messages du serveur ----------

    private fun readMessage() {
        when (val t = input.readUnsignedByte()) {
            0 -> readUpdate()
            1 -> { input.readByte(); input.readUnsignedShort(); input.skipFully(6 * input.readUnsignedShort()) }
            2 -> listener.onBell()
            3 -> {
                input.skipFully(3)
                val n = input.readInt()
                if (n < 0 || n > 1 shl 24) throw RfbException("Presse-papiers VNC invalide")
                listener.onClipboard(ByteArray(n).also { input.readFully(it) }.toString(Charsets.ISO_8859_1))
            }
            else -> throw RfbException("Message VNC inconnu ($t)")
        }
    }

    private fun readUpdate() {
        input.readByte()
        val n = input.readUnsignedShort()
        var resized = false
        for (i in 0 until n) {
            val x = input.readUnsignedShort(); val y = input.readUnsignedShort()
            val w = input.readUnsignedShort(); val h = input.readUnsignedShort()
            val enc = input.readInt()
            when (enc) {
                ENC_RAW -> synchronized(lock) { checkRect(x, y, w, h); readRaw(x, y, w, h); dirty(x, y, w, h) }
                ENC_COPYRECT -> {
                    val sx = input.readUnsignedShort(); val sy = input.readUnsignedShort()
                    synchronized(lock) { checkRect(x, y, w, h); checkRect(sx, sy, w, h); copyRect(sx, sy, x, y, w, h); dirty(x, y, w, h) }
                }
                ENC_ZRLE -> {
                    val len = input.readInt()
                    if (len < 0 || len > 1 shl 28) throw RfbException("Image VNC invalide")
                    val data = ByteArray(len).also { input.readFully(it) }
                    synchronized(lock) { checkRect(x, y, w, h); readZrle(data, x, y, w, h); dirty(x, y, w, h) }
                }
                ENC_CURSOR -> readCursor(x, y, w, h)
                ENC_DESKTOP_SIZE -> { synchronized(lock) { allocate(w, h) }; resized = true }
                ENC_EXT_DESKTOP_SIZE -> {
                    val screens = input.readUnsignedByte(); input.skipFully(3)
                    for (k in 0 until screens) {
                        val id = input.readInt().toLong() and 0xffffffffL
                        input.skipFully(8)
                        val flags = input.readInt().toLong() and 0xffffffffL
                        if (k == 0) { screenId = id; screenFlags = flags }
                    }
                    canResize = true
                    // y : 0 si accepté (ou changement venu d'ailleurs) ; sinon le serveur garde sa taille
                    if (w != width || h != height) { synchronized(lock) { allocate(w, h) }; resized = true }
                }
                ENC_LAST_RECT -> break
                else -> throw RfbException("Encodage VNC inattendu ($enc)")
            }
        }
        if (resized) {
            dx0 = Int.MAX_VALUE; dx1 = 0
            listener.onResize(width, height)
            listener.onFrame(0, 0, width, height)
        } else if (dx1 > dx0) {
            listener.onFrame(dx0, dy0, dx1 - dx0, dy1 - dy0)
        }
        dx0 = Int.MAX_VALUE; dy0 = Int.MAX_VALUE; dx1 = 0; dy1 = 0
        requestUpdate(!resized)
    }

    private fun checkRect(x: Int, y: Int, w: Int, h: Int) {
        if (x + w > width || y + h > height) throw RfbException("Image VNC hors du bureau")
    }

    private fun dirty(x: Int, y: Int, w: Int, h: Int) {
        if (w == 0 || h == 0) return
        if (x < dx0) dx0 = x; if (y < dy0) dy0 = y
        if (x + w > dx1) dx1 = x + w; if (y + h > dy1) dy1 = y + h
    }

    private var rowBuf = ByteArray(0)

    private fun readRaw(x: Int, y: Int, w: Int, h: Int) {
        val n = w * 4
        if (rowBuf.size < n) rowBuf = ByteArray(n)
        val b = rowBuf; val f = fb; val stride = width
        for (r in 0 until h) {
            input.readFully(b, 0, n)
            var o = (y + r) * stride + x; var i = 0
            while (i < n) {
                f[o++] = OPAQUE or ((b[i + 2].toInt() and 0xff) shl 16) or ((b[i + 1].toInt() and 0xff) shl 8) or (b[i].toInt() and 0xff)
                i += 4
            }
        }
    }

    private fun copyRect(sx: Int, sy: Int, x: Int, y: Int, w: Int, h: Int) {
        val f = fb; val stride = width
        if (sy < y) for (r in h - 1 downTo 0) System.arraycopy(f, (sy + r) * stride + sx, f, (y + r) * stride + x, w)
        else for (r in 0 until h) System.arraycopy(f, (sy + r) * stride + sx, f, (y + r) * stride + x, w)
    }

    private fun readCursor(hotX: Int, hotY: Int, w: Int, h: Int) {
        val px = ByteArray(w * h * 4).also { input.readFully(it) }
        val rowMask = (w + 7) / 8
        val mask = ByteArray(rowMask * h).also { input.readFully(it) }
        val out = IntArray(w * h)
        for (r in 0 until h) for (c in 0 until w) {
            val visible = (mask[r * rowMask + c / 8].toInt() shr (7 - c % 8)) and 1 == 1
            if (!visible) continue
            val i = (r * w + c) * 4
            out[r * w + c] = OPAQUE or ((px[i + 2].toInt() and 0xff) shl 16) or ((px[i + 1].toInt() and 0xff) shl 8) or (px[i].toInt() and 0xff)
        }
        listener.onCursor(out, w, h, hotX, hotY)
    }

    // ZRLE : tuiles de 64 × 64, pixels « compacts » de 3 octets (bleu, vert, rouge), flux zlib continu
    private var zbuf = ByteArray(0)

    private fun readZrle(data: ByteArray, x: Int, y: Int, w: Int, h: Int) {
        inflater.setInput(data)
        // taille décompressée inconnue : on lit tout ce que ce morceau donne
        var len = 0
        if (zbuf.isEmpty()) zbuf = ByteArray(1 shl 16)
        while (true) {
            if (len == zbuf.size) zbuf = zbuf.copyOf(zbuf.size * 2)
            val k = inflater.inflate(zbuf, len, zbuf.size - len)
            if (k == 0) { if (inflater.needsInput() || inflater.finished()) break; if (inflater.needsDictionary()) throw RfbException("ZRLE invalide") }
            len += k
        }
        val z = ByteArrayInputStream(zbuf, 0, len)
        val palette = IntArray(128)
        val tile = IntArray(64 * 64)
        var ty = y
        while (ty < y + h) {
            val th = minOf(64, y + h - ty)
            var tx = x
            while (tx < x + w) {
                val tw = minOf(64, x + w - tx)
                val sub = z.u8()
                when {
                    sub == 0 -> for (i in 0 until tw * th) tile[i] = z.cpixel()
                    sub == 1 -> { val c = z.cpixel(); java.util.Arrays.fill(tile, 0, tw * th, c) }
                    sub in 2..16 -> {
                        for (i in 0 until sub) palette[i] = z.cpixel()
                        val bits = if (sub == 2) 1 else if (sub <= 4) 2 else 4
                        var i = 0
                        for (r in 0 until th) {
                            var shift = 8; var byte = 0
                            for (c in 0 until tw) {
                                if (shift == 0 || shift == 8) { byte = z.u8(); shift = 8 }
                                shift -= bits
                                tile[i++] = palette[(byte shr shift) and ((1 shl bits) - 1)]
                            }
                        }
                    }
                    sub == 128 -> {
                        var i = 0
                        while (i < tw * th) { val c = z.cpixel(); val run = z.runLength(); fillRun(tile, i, run, c, tw * th); i += run }
                    }
                    sub >= 130 -> {
                        val n = sub - 128
                        for (k in 0 until n) palette[k] = z.cpixel()
                        var i = 0
                        while (i < tw * th) {
                            val b = z.u8()
                            if (b and 0x80 == 0) tile[i++] = palette[b]
                            else { val run = z.runLength(); fillRun(tile, i, run, palette[b and 0x7f], tw * th); i += run }
                        }
                    }
                    else -> throw RfbException("ZRLE : sous-encodage $sub inconnu")
                }
                for (r in 0 until th) System.arraycopy(tile, r * tw, fb, (ty + r) * width + tx, tw)
                tx += 64
            }
            ty += 64
        }
    }

    private fun fillRun(t: IntArray, i: Int, run: Int, c: Int, max: Int) {
        if (i + run > max) throw RfbException("ZRLE invalide")
        java.util.Arrays.fill(t, i, i + run, c)
    }

    private fun ByteArrayInputStream.u8(): Int { val b = read(); if (b < 0) throw RfbException("ZRLE tronqué"); return b }
    private fun ByteArrayInputStream.cpixel(): Int { val b = u8(); val g = u8(); val r = u8(); return OPAQUE or (r shl 16) or (g shl 8) or b }
    private fun ByteArrayInputStream.runLength(): Int { var n = 1; while (true) { val b = u8(); n += b; if (b != 255) return n } }

    // ---------- messages du client (fil d'envoi) ----------

    private fun send(block: DataOutputStream.() -> Unit) {
        if (closed) return
        runCatching {
            sender.execute {
                try { synchronized(output) { output.block(); output.flush() } }
                catch (_: IOException) { runCatching { socket?.close() } } // le fil de lecture signale l'erreur
            }
        }
    }

    private fun requestUpdate(incremental: Boolean) {
        val w = width; val h = height
        send { writeByte(3); writeByte(if (incremental) 1 else 0); writeShort(0); writeShort(0); writeShort(w); writeShort(h) }
    }

    /** Position du pointeur et boutons (bit 0 gauche, 1 milieu, 2 droit, 3/4 molette haut/bas, 5/6 gauche/droite). */
    fun pointer(x: Int, y: Int, mask: Int) {
        buttons = mask
        val px = x.coerceIn(0, maxOf(0, width - 1)); val py = y.coerceIn(0, maxOf(0, height - 1))
        send { writeByte(5); writeByte(mask); writeShort(px); writeShort(py) }
    }

    /** Un cran de molette : bouton 4 (haut), 5 (bas), 6 (gauche), 7 (droite). */
    fun wheel(x: Int, y: Int, button: Int) {
        val bit = 1 shl (button - 1)
        pointer(x, y, buttons or bit); pointer(x, y, buttons and bit.inv())
    }

    fun key(keysym: Int, down: Boolean) {
        send { writeByte(4); writeByte(if (down) 1 else 0); writeShort(0); writeInt(keysym) }
    }

    /** Texte copié sur l'appareil, envoyé au bureau (Latin-1, comme le prévoit RFB). */
    fun clipboard(text: String) {
        val b = text.map { if (it.code < 256) it.code.toByte() else '?'.code.toByte() }.toByteArray()
        send { writeByte(6); write(ByteArray(3)); writeInt(b.size); write(b) }
    }

    /** Demande au serveur de passer le bureau à w × h (sans effet si [canResize] est faux). */
    fun resize(w: Int, h: Int) {
        if (!canResize || w <= 0 || h <= 0 || (w == width && h == height)) return
        val id = screenId; val flags = screenFlags
        send {
            writeByte(251); writeByte(0); writeShort(w); writeShort(h)
            writeByte(1); writeByte(0)
            writeInt(id.toInt()); writeShort(0); writeShort(0); writeShort(w); writeShort(h); writeInt(flags.toInt())
        }
    }

    companion object {
        const val ENC_RAW = 0
        const val ENC_COPYRECT = 1
        const val ENC_ZRLE = 16
        const val ENC_CURSOR = -239
        const val ENC_DESKTOP_SIZE = -223
        const val ENC_LAST_RECT = -224
        const val ENC_EXT_DESKTOP_SIZE = -308
        private const val OPAQUE = -0x1000000 // 0xFF000000

        /** Réponse à l'épreuve VNC : DES du défi avec le mot de passe (8 caractères, bits inversés). */
        fun vncAuthResponse(password: String, challenge: ByteArray): ByteArray {
            val key = ByteArray(8)
            val p = password.toByteArray(Charsets.ISO_8859_1)
            for (i in 0 until minOf(8, p.size)) key[i] = (Integer.reverse(p[i].toInt() and 0xff) ushr 24).toByte()
            val des = Des(key)
            return des.encrypt(challenge.copyOfRange(0, 8)) + des.encrypt(challenge.copyOfRange(8, 16))
        }
    }
}
