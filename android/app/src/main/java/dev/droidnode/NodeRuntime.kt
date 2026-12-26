package dev.droidnode

import android.content.Context
import android.system.Os
import org.json.JSONObject
import java.io.File
import java.util.zip.ZipInputStream

/**
 * Prépare et décrit l'environnement Node.js embarqué :
 *  - extrait le code de StackDroid (assets/nodejs-project.zip) dans les données de l'app ;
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
        prepareProot(ctx)
        extractBundle(ctx, "libpybundle.so", "python.stamp", "bin/python3") // Python (scripts/termux-python.py)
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
        File(ctx.filesDir, "tmp").mkdirs() // dossier temporaire et des sockets de PostgreSQL ($PREFIX/tmp)
        extractBundle(ctx, "libpgbundle.so", "postgres.stamp", "bin/postgres")
    }

    /**
     * proot (paquet Termux, voir scripts/termux-proot.py) pour les conteneurs : bin/proot,
     * lib/libtalloc.so.2 et libexec/proot/loader extraits dans files/ comme PostgreSQL.
     */
    private fun prepareProot(ctx: Context) {
        extractBundle(ctx, "libprootbundle.so", "proot.stamp", "bin/proot")
    }

    fun prootBin(ctx: Context) = File(ctx.filesDir, "bin/proot")

    /** Extrait une archive livrée comme bibliothèque native dans files/ (une fois par version de l'APK). */
    private fun extractBundle(ctx: Context, lib: String, stampName: String, check: String) {
        val bundle = File(ctx.applicationInfo.nativeLibraryDir, lib)
        if (!bundle.isFile) return
        val stamp = "${bundle.length()}-${bundle.lastModified()}"
        val stampFile = File(ctx.filesDir, stampName)
        if (stampFile.exists() && stampFile.readText() == stamp && File(ctx.filesDir, check).isFile) return
        val root = ctx.filesDir.canonicalPath + File.separator
        ZipInputStream(bundle.inputStream().buffered()).use { zip ->
            while (true) {
                val e = zip.nextEntry ?: break
                val out = File(ctx.filesDir, e.name)
                if (!out.canonicalPath.startsWith(root) || e.isDirectory) continue
                out.parentFile?.mkdirs()
                out.delete() // un binaire en cours d'utilisation est remplacé, pas réécrit
                out.outputStream().use { zip.copyTo(it) }
                if (e.name.startsWith("bin/") || e.name.startsWith("libexec/") || e.name.endsWith(".so") || e.name.contains(".so.")) out.setExecutable(true, false)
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
    /** Liaison chiffrée entre deux appareils (iroh), voir src/link.js. */
    fun dumbpipeBin(ctx: Context) = File(ctx.applicationInfo.nativeLibraryDir, "libdumbpipe.so")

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
        val extra = mutableMapOf<String, String>()
        if (cloudflaredBin(ctx).isFile) extra["DROIDNODE_CLOUDFLARED"] = cloudflaredBin(ctx).path
        if (dumbpipeBin(ctx).isFile) extra["DROIDNODE_DUMBPIPE"] = dumbpipeBin(ctx).path
        val python = File(ctx.filesDir, "bin/python3")
        if (python.exists()) extra["DROIDNODE_PYTHON"] = python.path
        // terminal interactif : vrai pseudo-terminal (src/native/dnpty.c)
        val pty = File(ctx.applicationInfo.nativeLibraryDir, "libdnpty.so")
        if (pty.isFile) extra["DROIDNODE_PTY"] = pty.path
        if (prootBin(ctx).isFile) {
            extra["DROIDNODE_PROOT"] = prootBin(ctx).path
            val loader = File(ctx.filesDir, "libexec/proot/loader")
            val loader32 = File(ctx.filesDir, "libexec/proot/loader32")
            if (loader.isFile) extra["DROIDNODE_PROOT_LOADER"] = loader.path
            if (loader32.isFile) extra["DROIDNODE_PROOT_LOADER32"] = loader32.path
            extra["DROIDNODE_PROOT_LIBS"] = File(ctx.filesDir, "lib").path
        }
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
            // mise à jour de StackDroid (src/update.js) : clé de l'app installée, dossier de l'APK téléchargé
            "DROIDNODE_CERTS" to Updates.certs(ctx).joinToString(","),
            "DROIDNODE_UPDATE_DIR" to Updates.dir(ctx).path,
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

    /** Envoie un flux au démon sans le charger en mémoire (sauvegarde de plusieurs Go). Renvoie le corps de la réponse. */
    fun upload(ctx: Context, path: String, input: java.io.InputStream): String? {
        val token = token(ctx) ?: return null
        val c = java.net.URL("http://127.0.0.1:${uiPort(ctx)}$path").openConnection() as java.net.HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 1500
            c.readTimeout = 120_000
            c.setRequestProperty("Authorization", "Bearer $token")
            c.setRequestProperty("Content-Type", "application/octet-stream")
            c.doOutput = true
            c.setChunkedStreamingMode(1 shl 20)
            c.outputStream.use { input.copyTo(it, 1 shl 20) }
            return (if (c.responseCode < 400) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() }
        } finally { c.disconnect() }
    }

    /** Token d'accès à l'API, créé par le démon au premier démarrage. */
    fun token(ctx: Context): String? = try {
        JSONObject(File(homeDir(ctx), "config.json").readText()).optString("token").ifEmpty { null }
    } catch (_: Exception) { null }
}
