package com.droidnode.app;

import android.content.Context;
import android.content.res.AssetManager;
import android.system.Os;
import android.util.Log;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Prépare l'environnement Node.js embarqué :
 *  - extrait le code de DroidNode et npm (assets/bundle.zip) dans le dossier privé de l'app ;
 *  - crée les commandes « node », « npm » et « npx » dans files/bin ;
 *  - construit les variables d'environnement du démon.
 */
final class Setup {
    static final String TAG = "DroidNode";

    private Setup() {}

    static File home(Context c) { return new File(c.getFilesDir(), "home"); }
    static File bundle(Context c) { return new File(c.getFilesDir(), "bundle"); }
    static File bin(Context c) { return new File(c.getFilesDir(), "bin"); }
    static File dataDir(Context c) { return new File(home(c), ".droidnode"); }
    static File nodeExe(Context c) { return new File(c.getApplicationInfo().nativeLibraryDir, "libdnode.so"); }
    static File serverJs(Context c) { return new File(bundle(c), "droidnode/src/server.js"); }

    /** Extrait le bundle si sa version a changé, puis (re)crée les commandes. */
    static synchronized void prepare(Context c) throws IOException {
        File home = home(c);
        if (!home.isDirectory() && !home.mkdirs()) throw new IOException("Impossible de créer " + home);
        new File(dataDir(c), "logs").mkdirs();

        String wanted = readAsset(c.getAssets(), "bundle.version").trim();
        File bundleDir = bundle(c);
        File stamp = new File(bundleDir, ".version");
        if (!wanted.equals(readFile(stamp).trim()) || !serverJs(c).isFile()) {
            Log.i(TAG, "Extraction du bundle " + wanted);
            deleteTree(bundleDir);
            unzip(c.getAssets().open("bundle.zip"), bundleDir);
            writeFile(stamp, wanted);
        }

        File bin = bin(c);
        bin.mkdirs();
        File node = new File(bin, "node");
        node.delete();
        try {
            Os.symlink(nodeExe(c).getAbsolutePath(), node.getAbsolutePath());
        } catch (Exception e) {
            // repli : petit script qui relance le vrai binaire
            script(node, "exec \"" + nodeExe(c).getAbsolutePath() + "\" \"$@\"");
        }
        String npmDir = new File(bundleDir, "npm/bin").getAbsolutePath();
        script(new File(bin, "npm"), "exec \"" + node.getAbsolutePath() + "\" \"" + npmDir + "/npm-cli.js\" \"$@\"");
        script(new File(bin, "npx"), "exec \"" + node.getAbsolutePath() + "\" \"" + npmDir + "/npx-cli.js\" \"$@\"");
    }

    /** Variables d'environnement du démon (héritées par npm et les apps). */
    static void env(Context c, Map<String, String> env) {
        String home = home(c).getAbsolutePath();
        env.put("HOME", home);
        env.put("DROIDNODE_APP", "1");
        env.put("DROIDNODE_HOME", dataDir(c).getAbsolutePath());
        env.put("PATH", bin(c).getAbsolutePath() + ":/system/bin:/system/xbin");
        env.put("LD_LIBRARY_PATH", c.getApplicationInfo().nativeLibraryDir);
        env.put("TMPDIR", c.getCacheDir().getAbsolutePath());
        env.put("SHELL", "/system/bin/sh");
        env.put("LANG", "C.UTF-8");
        env.put("npm_config_script_shell", "/system/bin/sh");
        env.put("npm_config_cache", home + "/.npm");
        env.put("npm_config_prefix", home + "/.npm-global");
        env.put("npm_config_update_notifier", "false");
        env.put("npm_config_fund", "false");
        env.put("npm_config_audit", "false");
        env.put("npm_config_loglevel", "warn");
    }

    /** Adresse du panneau d'après ~/.droidnode/config.json (écrit par le démon au 1er lancement). */
    static String[] panel(Context c) {
        try {
            org.json.JSONObject j = new org.json.JSONObject(readFile(new File(dataDir(c), "config.json")));
            String host = j.optString("host", "127.0.0.1");
            if (host.isEmpty() || host.equals("0.0.0.0") || host.equals("localhost")) host = "127.0.0.1";
            String token = j.optString("token", "");
            if (token.isEmpty()) return null;
            return new String[] { host, String.valueOf(j.optInt("port", 8090)), token };
        } catch (Exception e) {
            return null;
        }
    }

    // ------------------------------------------------------------------ utilitaires
    private static void script(File f, String body) throws IOException {
        writeFile(f, "#!/system/bin/sh\n" + body + "\n");
        f.setExecutable(true, false);
        f.setReadable(true, false);
    }

    private static void unzip(InputStream raw, File dest) throws IOException {
        String root = dest.getCanonicalPath() + File.separator;
        byte[] buf = new byte[1 << 16];
        try (ZipInputStream zin = new ZipInputStream(raw)) {
            ZipEntry e;
            while ((e = zin.getNextEntry()) != null) {
                File out = new File(dest, e.getName());
                if (!out.getCanonicalPath().startsWith(root)) throw new IOException("Entrée zip invalide : " + e.getName());
                if (e.isDirectory()) { out.mkdirs(); continue; }
                out.getParentFile().mkdirs();
                try (OutputStream os = new FileOutputStream(out)) {
                    int n;
                    while ((n = zin.read(buf)) > 0) os.write(buf, 0, n);
                }
            }
        }
    }

    static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.isDirectory() && !isSymlink(f) ? f.listFiles() : null;
        if (kids != null) for (File k : kids) deleteTree(k);
        f.delete();
    }

    private static boolean isSymlink(File f) {
        try { return !f.getCanonicalFile().equals(f.getAbsoluteFile()); } catch (IOException e) { return false; }
    }

    static String readAsset(AssetManager am, String name) {
        try (InputStream in = am.open(name)) { return readAll(in); } catch (IOException e) { return ""; }
    }

    static String readFile(File f) {
        try (InputStream in = new FileInputStream(f)) { return readAll(in); } catch (IOException e) { return ""; }
    }

    static void writeFile(File f, String s) throws IOException {
        try (OutputStream os = new FileOutputStream(f)) { os.write(s.getBytes(StandardCharsets.UTF_8)); }
    }

    private static String readAll(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            char[] b = new char[4096];
            int n;
            while ((n = r.read(b)) > 0) sb.append(b, 0, n);
        }
        return sb.toString();
    }
}
