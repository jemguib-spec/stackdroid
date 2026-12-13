package dev.droidnode.vnc

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket

/**
 * Son du bureau : le conteneur (PulseAudio, audio.sh) expose deux ports locaux.
 *  - [port]     : sortie, PCM 16 bits 48 kHz stéréo → haut-parleurs de l'appareil (AudioTrack)
 *  - [port] + 1 : micro de l'appareil (AudioRecord), PCM 16 bits 48 kHz mono → source « mic »
 * Chaque sens se reconnecte tout seul (conteneur qui redémarre, image sans son : rien ne se passe).
 */
class AudioLink(private val port: Int) {
    @Volatile private var speakerOn = false
    @Volatile private var micOn = false
    private var speakerThread: Thread? = null
    private var micThread: Thread? = null
    @Volatile private var speakerSocket: Socket? = null
    @Volatile private var micSocket: Socket? = null

    val speaker get() = speakerOn
    val mic get() = micOn

    fun startSpeaker() {
        if (speakerOn) return
        speakerOn = true
        speakerThread = Thread({ speakerLoop() }, "vnc-audio-out").apply { isDaemon = true; start() }
    }

    fun stopSpeaker() {
        speakerOn = false
        runCatching { speakerSocket?.close() }
        speakerThread?.interrupt(); speakerThread = null
    }

    /** Micro : l'autorisation RECORD_AUDIO doit déjà être accordée. */
    fun startMic() {
        if (micOn) return
        micOn = true
        micThread = Thread({ micLoop() }, "vnc-audio-mic").apply { isDaemon = true; start() }
    }

    fun stopMic() {
        micOn = false
        runCatching { micSocket?.close() }
        micThread?.interrupt(); micThread = null
    }

    fun stop() { stopSpeaker(); stopMic() }

    private fun connect(p: Int): Socket = Socket().apply { tcpNoDelay = true; connect(InetSocketAddress("127.0.0.1", p), 3000) }

    private fun pause() = try { Thread.sleep(2000); true } catch (_: InterruptedException) { false }

    private fun speakerLoop() {
        val rate = 48000
        val min = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_16BIT)
        while (speakerOn) {
            var track: AudioTrack? = null
            try {
                val s = connect(port); speakerSocket = s
                track = AudioTrack.Builder()
                    .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                    .setAudioFormat(AudioFormat.Builder().setSampleRate(rate).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_STEREO).build())
                    .setBufferSizeInBytes(maxOf(min * 2, rate)) // ≈ 0,25 s : peu de retard, pas de coupures
                    .setTransferMode(AudioTrack.MODE_STREAM)
                    .build()
                track.play()
                val input = s.getInputStream()
                val buf = ByteArray(4096)
                var carry = -1 // octet seul gardé pour rester aligné sur les échantillons de 16 bits
                while (speakerOn) {
                    var off = 0
                    if (carry >= 0) { buf[0] = carry.toByte(); off = 1; carry = -1 }
                    val n = input.read(buf, off, buf.size - off)
                    if (n < 0) break
                    var len = off + n
                    if (len % 2 == 1) { carry = buf[len - 1].toInt() and 0xff; len-- }
                    if (len > 0) track.write(buf, 0, len)
                }
            } catch (_: IOException) {
            } catch (_: IllegalStateException) {
            } finally {
                runCatching { track?.stop() }; runCatching { track?.release() }
                runCatching { speakerSocket?.close() }; speakerSocket = null
            }
            if (!speakerOn || !pause()) break
        }
    }

    @SuppressLint("MissingPermission") // demandée par VncActivity avant startMic()
    private fun micLoop() {
        val rate = 48000
        val min = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        while (micOn) {
            var rec: AudioRecord? = null
            try {
                val s = connect(port + 1); micSocket = s
                rec = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min * 2, 9600))
                if (rec.state != AudioRecord.STATE_INITIALIZED) throw IOException("micro indisponible")
                rec.startRecording()
                val out = s.getOutputStream()
                val buf = ByteArray(1920) // 20 ms
                while (micOn) {
                    val n = rec.read(buf, 0, buf.size)
                    if (n < 0) break
                    if (n > 0) out.write(buf, 0, n)
                }
            } catch (_: IOException) {
            } catch (_: IllegalStateException) {
            } catch (_: SecurityException) {
                micOn = false
            } finally {
                runCatching { rec?.stop() }; runCatching { rec?.release() }
                runCatching { micSocket?.close() }; micSocket = null
            }
            if (!micOn || !pause()) break
        }
    }
}
