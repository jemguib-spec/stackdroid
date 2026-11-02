import java.security.MessageDigest

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Racine du dépôt : le code Node.js de StackDroid (src/, public/, node_modules/) est embarqué tel quel.
val repoRoot: File = rootProject.projectDir.parentFile
// Node.js pour Android (paquets Termux) préparé par scripts/termux-node.py : termux/<abi>/libnodeexe.so + lib*.so
val termuxDir: File = file("termux")
val abis = listOf("arm64-v8a", "armeabi-v7a", "x86_64")
val genJniDir: File = layout.buildDirectory.dir("generated/droidnode/jniLibs").get().asFile
val genAssetsDir: File = layout.buildDirectory.dir("generated/droidnode/assets").get().asFile

val pkgVersion: String = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"")
    .find(File(repoRoot, "package.json").readText())?.groupValues?.get(1) ?: "0.0.0"

android {
    namespace = "dev.droidnode"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.droidnode"
        minSdk = 26
        // 28 : dernière cible où Android autorise l'exécution de binaires placés dans les données de l'app
        // (esbuild, rolldown… installés par npm dans node_modules). Même choix que Termux.
        targetSdk = 28
        versionCode = (System.getenv("VERSION_CODE") ?: "1").toInt()
        versionName = pkgVersion
    }

    // Signature : clé fournie par l'environnement (secret GitHub en CI), jamais stockée dans le dépôt.
    // Garder la même clé d'une version à l'autre permet d'installer les mises à jour par-dessus.
    val keystorePath = System.getenv("DROIDNODE_KEYSTORE")
    signingConfigs {
        if (keystorePath != null) {
            create("droidnode") {
                storeFile = file(keystorePath)
                storePassword = System.getenv("DROIDNODE_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("DROIDNODE_KEY_ALIAS") ?: "droidnode"
                keyPassword = System.getenv("DROIDNODE_KEYSTORE_PASSWORD")
            }
        }
    }
    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            // sans clé fournie : clé de debug locale (suffisant pour installer, pas pour mettre à jour d'une machine à l'autre)
            signingConfig = if (keystorePath != null) signingConfigs.getByName("droidnode") else signingConfigs.getByName("debug")
        }
    }

    lint {
        disable += "ExpiredTargetSdkVersion"
        checkReleaseBuilds = false
    }

    // Un APK par architecture (Node.js et ses bibliothèques pèsent ~60 Mo par ABI)
    splits {
        abi {
            isEnable = true
            reset()
            include(*abis.toTypedArray())
            isUniversalApk = false
        }
    }

    sourceSets["main"].jniLibs.srcDir(genJniDir)
    sourceSets["main"].assets.srcDir(genAssetsDir)

    // Les .so doivent exister en vrais fichiers sur le téléphone : libnodebin.so y est exécuté.
    packaging {
        jniLibs { useLegacyPackaging = true }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

/** Compile le lanceur « node » (libnodebin.so) avec le NDK et place à côté Node.js et ses bibliothèques. */
val buildNodeBin by tasks.registering {
    val src = file("src/main/cpp/nodebin.c")
    // pseudo-terminal du terminal interactif (code partagé avec la version ordinateur, compilée à la volée)
    val ptySrc = File(repoRoot, "src/native/dnpty.c")
    inputs.file(src)
    inputs.file(ptySrc)
    inputs.dir(termuxDir)
    outputs.dir(genJniDir)
    doLast {
        for (abi in abis) check(File(termuxDir, "$abi/libnodeexe.so").isFile) {
            "Node.js introuvable dans ${termuxDir}/$abi : lancez scripts/termux-node.py (voir README)."
        }
        // NDK : variable d'environnement (préinstallé sur GitHub Actions), sinon celui du SDK
        val ndk = listOf("ANDROID_NDK_HOME", "ANDROID_NDK_LATEST_HOME", "ANDROID_NDK_ROOT")
            .mapNotNull { System.getenv(it) }.map(::File).firstOrNull { it.isDirectory }
            ?: android.ndkDirectory
        val os = System.getProperty("os.name").lowercase()
        val host = when {
            os.contains("mac") -> "darwin-x86_64"
            os.contains("win") -> "windows-x86_64"
            else -> "linux-x86_64"
        }
        val clang = File(ndk, "toolchains/llvm/prebuilt/$host/bin/clang" + if (os.contains("win")) ".exe" else "")
        val target = mapOf(
            "arm64-v8a" to "aarch64-linux-android26",
            "armeabi-v7a" to "armv7a-linux-androideabi26",
            "x86_64" to "x86_64-linux-android26",
        )
        for (abi in abis) {
            val out = File(genJniDir, abi).apply { deleteRecursively(); mkdirs() }
            File(termuxDir, abi).listFiles()!!.filter { it.name.endsWith(".so") }
                .forEach { it.copyTo(File(out, it.name), overwrite = true) }
            val cmd = listOf(clang.path, "--target=${target[abi]}", "-O2", "-fPIE", "-pie", src.path, "-o", File(out, "libnodebin.so").path)
            val p = ProcessBuilder(cmd).redirectErrorStream(true).start()
            val log = p.inputStream.bufferedReader().readText()
            check(p.waitFor() == 0) { "Compilation de nodebin ($abi) échouée :\n$log" }
            val ptyCmd = listOf(clang.path, "--target=${target[abi]}", "-O2", "-fPIE", "-pie", ptySrc.path, "-o", File(out, "libdnpty.so").path)
            val pp = ProcessBuilder(ptyCmd).redirectErrorStream(true).start()
            val ptyLog = pp.inputStream.bufferedReader().readText()
            check(pp.waitFor() == 0) { "Compilation de dnpty ($abi) échouée :\n$ptyLog" }
        }
    }
}

/** Empaquette le code Node.js de StackDroid (+ node_modules : isomorphic-git, npm) dans les assets. */
val packNodeProject by tasks.registering(Zip::class) {
    archiveFileName.set("nodejs-project.zip")
    destinationDirectory.set(genAssetsDir)
    from(repoRoot) {
        include("package.json", "CHANGELOG.md", "src/**", "public/**", "templates/**", "node_modules/**")
        exclude("**/.git/**", "**/test/**", "**/tests/**", "**/.github/**")
        // documentation des paquets inutile sur le téléphone ; les notes de version servent à « Quoi de neuf »
        exclude { it.name.endsWith(".md") && it.path != "CHANGELOG.md" }
    }
    // certificats racine pour HTTPS (npm, fetch…), identiques pour toutes les architectures
    from(File(termuxDir, "arm64-v8a/cacert.pem")) { into("etc") }
    isPreserveFileTimestamps = false
    isReproducibleFileOrder = true
    doLast {
        val zip = File(genAssetsDir, "nodejs-project.zip")
        check(File(repoRoot, "node_modules/isomorphic-git").isDirectory) { "Lancez « npm ci --omit=dev » à la racine du dépôt." }
        check(File(repoRoot, "node_modules/npm/bin/npm-cli.js").isFile) { "npm doit être présent dans node_modules/npm (voir la CI)." }
        val digest = MessageDigest.getInstance("SHA-256").digest(zip.readBytes()).joinToString("") { "%02x".format(it) }
        File(genAssetsDir, "nodejs-project.stamp").writeText(digest)
    }
}

tasks.named("preBuild") { dependsOn(buildNodeBin, packNodeProject) }
