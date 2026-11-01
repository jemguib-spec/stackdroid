package dev.droidnode

import android.content.Context
import android.system.Os
import org.json.JSONObject
import java.io.File
import java.util.zip.ZipInputStream

/**
 * Prépare et décrit l'environnement Node.js embarqué :
 *  - extrait le code de DroidNode (assets/nodejs-project.zip) dans les données de l'app ;
 *  - crée les liens node / npm / npx / dnsh vers libnodebin.so (seul endroit où Android permet l'exécution) ;
 *  - fournit les variables d'environnement du démon.
 */
object NodeRuntime {
    const val PORT = 8090

    fun projectDir(ctx: Context) = File(ctx.filesDir, "nodejs-project")
    fun homeDir(ctx: Context) = File(ctx.filesDir, "droidnode")
    fun binDir(ctx: Context) = File(ctx.filesDir, "bin")
    fun nodeBin(ctx: Context) = File(ctx.applicationInfo.nativeLibraryDir, "libnodebin.so")
    fun stdoutLog(ctx: Context) = File(homeDir(ctx), "logs/_stdout.log")

    @Synchronized
    fun prepare(ctx: Context) {
        val project = projectDir(ctx)
        val stamp = ctx.assets.open("nodejs-project.stamp").bufferedReader().use { it.readText().trim() }
        val stampFile = File(ctx.filesDir, "nodejs-project.stamp")
        if (!project.isDirectory || !stampFile.exists() || stampFile.readText().trim() != stamp) {
            project.deleteRecursively()
            unzip(ctx, project)
            stampFile.writeText(stamp)
        }
        for (d in listOf(homeDir(ctx), File(homeDir(ctx), "logs"), File(ctx.filesDir, "home"), File(ctx.filesDir, "npm-cache"))) d.mkdirs()
        preparePostgres(ctx)
        prepareNetworkFiles(ctx, project)

        // Liens recréés à chaque lancement : le dossier des bibliothèques change à chaque mise à jour de l'APK.
        val bin = binDir(ctx).apply { mkdirs() }
        for (name in listOf("node", "npm", "npx", "dnsh")) {
            val link = File(bin, name)
            link.delete()
            Os.symlink(nodeBin(ctx).path, link.path)
        }
    }

    /**
     * PostgreSQL (paquet Termux, voir scripts/termux-postgres.py) : archive livrée comme
     * libpgbundle.so dans les bibliothèques natives (une par architecture), extraite dans files/
     * (bin/, lib/, share/). Ses chemins intégrés ont été réécrits en « /data/data/dev.droidnode/files/ ».
     */
    private fun preparePostgres(ctx: Context) {
        val bundle = File(ctx.applicationInfo.nativeLibraryDir, "libpgbundle.so")
        if (!bundle.isFile) return
        val stamp = "${bundle.length()}-${bundle.lastModified()}"
        val stampFile = File(ctx.filesDir, "postgres.stamp")
        File(ctx.filesDir, "tmp").mkdirs() // dossier temporaire et des sockets de PostgreSQL ($PREFIX/tmp)
        if (stampFile.exists() && stampFile.readText() == stamp && File(ctx.filesDir, "bin/postgres").isFile) return
        val root = ctx.filesDir.canonicalPath + File.separator
        ZipInputStream(bundle.inputStream().buffered()).use { zip ->
            while (true) {
                val e = zip.nextEntry ?: break
                val out = File(ctx.filesDir, e.name)
                if (!out.canonicalPath.startsWith(root) || e.isDirectory) continue
                out.parentFile?.mkdirs()
                out.delete() // un binaire en cours d'utilisation est remplacé, pas réécrit
                out.outputStream().use { zip.copyTo(it) }
                if (e.name.startsWith("bin/") || e.name.endsWith(".so") || e.name.contains(".so.")) out.setExecutable(true, false)
            }
        }
        stampFile.writeText(stamp)
    }

    /**
     * Fichiers attendus par les binaires Termux (chemins réécrits en files/) : DNS et certificats racine.
     * cloudflared (Go) lit files//etc/resolv.conf ; Android n'a pas de /etc/resolv.conf utilisable.
     */
    private fun prepareNetworkFiles(ctx: Context, project: File) {
        val etc = File(ctx.filesDir, "etc").apply { mkdirs() }
        val resolv = File(etc, "resolv.conf")
        if (!resolv.exists()) resolv.writeText("nameserver 1.1.1.1\nnameserver 8.8.8.8\nnameserver 2606:4700:4700::1111\n")
        val ca = File(project, "etc/cacert.pem")
        if (ca.isFile) {
            val tls = File(etc, "tls").apply { mkdirs() }
            val cert = File(tls, "cert.pem")
            if (!cert.exists() || cert.length() != ca.length()) ca.copyTo(cert, overwrite = true)
        }
    }

    fun cloudflaredBin(ctx: Context) = File(ctx.applicationInfo.nativeLibraryDir, "libcloudflared.so")

    private fun unzip(ctx: Context, dest: File) {
        val root = dest.canonicalPath + File.separator
        ZipInputStream(ctx.assets.open("nodejs-project.zip").buffered()).use { zip ->
            while (true) {
                val e = zip.nextEntry ?: break
                val out = File(dest, e.name)
                if (!out.canonicalPath.startsWith(root)) continue // protection « zip slip »
                if (e.isDirectory) out.mkdirs()
                else {
                    out.parentFile?.mkdirs()
                    out.outputStream().use { zip.copyTo(it) }
                }
            }
        }
    }

    fun env(ctx: Context): Map<String, String> {
        val project = projectDir(ctx).path
        val bin = binDir(ctx).path
        val extra = if (cloudflaredBin(ctx).isFile) mapOf("DROIDNODE_CLOUDFLARED" to cloudflaredBin(ctx).path) else emptyMap()
        return extra + mapOf(
            "HOME" to File(ctx.filesDir, "home").path,
            "TMPDIR" to ctx.cacheDir.path,
            "PATH" to "$bin:/system/bin:/system/xbin:/vendor/bin",
            "LD_LIBRARY_PATH" to ctx.applicationInfo.nativeLibraryDir,
            "SHELL" to "/system/bin/sh",
            "LANG" to "C.UTF-8",
            // Node.js de Termux : certificats racine embarqués (pas de /data/data/com.termux ici)
            "SSL_CERT_FILE" to "$project/etc/cacert.pem",
            "NODE_EXTRA_CA_CERTS" to "$project/etc/cacert.pem",
            "DROIDNODE_ANDROID" to "1",
            "DROIDNODE_HOME" to homeDir(ctx).path,
            "DROIDNODE_SHELL" to "$bin/dnsh",
            "DROIDNODE_SH_JS" to "$project/src/android/sh.js",
            "DROIDNODE_PG_BIN" to File(ctx.filesDir, "bin").path,
            "DROIDNODE_NPM_CLI" to "$project/node_modules/npm/bin/npm-cli.js",
            "DROIDNODE_NPX_CLI" to "$project/node_modules/npm/bin/npx-cli.js",
            "npm_config_script_shell" to "$bin/dnsh",
            "npm_config_cache" to File(ctx.filesDir, "npm-cache").path,
            "npm_config_prefix" to File(ctx.filesDir, "npm-global").path,
            "npm_config_update_notifier" to "false",
            "npm_config_fund" to "false",
            "npm_config_audit" to "false",
        )
    }

    /** Port réellement utilisé par le démon (il en prend un autre si 8090 est occupé par un autre programme). */
    fun uiPort(ctx: Context): Int = try {
        JSONObject(File(homeDir(ctx), "ui.json").readText()).optInt("port", PORT)
    } catch (_: Exception) { PORT }

    /**
     * Vrai si c'est bien NOTRE démon qui répond sur ce port (il accepte notre token).
     * Évite d'afficher l'interface d'un autre programme qui occuperait le port (ancienne version Termux…).
     */
    fun isOurDaemon(port: Int, token: String): Boolean = try {
        val c = java.net.URL("http://127.0.0.1:$port/api/info").openConnection() as java.net.HttpURLConnection
        c.connectTimeout = 800
        c.readTimeout = 2000
        c.setRequestProperty("Authorization", "Bearer $token")
        try { c.responseCode == 200 } finally { c.disconnect() }
    } catch (_: Exception) { false }

    /**
     * Appel à l'API du démon (notifications, widget, tuile, import de sauvegarde).
     * Renvoie (code HTTP, corps), ou null si le démon est injoignable.
     */
    fun api(ctx: Context, method: String, path: String, body: ByteArray? = null, type: String = "application/json", timeoutMs: Int = 5000): Pair<Int, String>? {
        val token = token(ctx) ?: return null
        return try {
            val c = java.net.URL("http://127.0.0.1:${uiPort(ctx)}$path").openConnection() as java.net.HttpURLConnection
            c.requestMethod = method
            c.connectTimeout = 1500
            c.readTimeout = timeoutMs
            c.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", type)
                c.setFixedLengthStreamingMode(body.size)
                c.outputStream.use { it.write(body) }
            }
            try {
                val code = c.responseCode
                val text = (if (code < 400) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
                code to text
            } finally { c.disconnect() }
        } catch (_: Exception) { null }
    }

    /** Token d'accès à l'API, créé par le démon au premier démarrage. */
    fun token(ctx: Context): String? = try {
        JSONObject(File(homeDir(ctx), "config.json").readText()).optString("token").ifEmpty { null }
    } catch (_: Exception) { null }
}
