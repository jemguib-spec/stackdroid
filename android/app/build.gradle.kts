import java.security.MessageDigest

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Racine du dépôt : le code Node.js de DroidNode (src/, public/, node_modules/) est embarqué tel quel.
val repoRoot: File = rootProject.projectDir.parentFile
// nodejs-mobile extrait ici par la CI (bin/<abi>/libnode.so + include/) — voir .github/workflows/android.yml
val libnodeDir: File = file("libnode")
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
        targetSdk = 34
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

    // Un APK par architecture (libnode.so pèse ~60 Mo par ABI)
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

/** Compile l'exécutable « node » (libnodebin.so) avec le NDK et place libnode.so + libc++_shared.so à côté. */
val buildNodeBin by tasks.registering {
    val src = file("src/main/cpp/nodebin.c")
    inputs.file(src)
    inputs.dir(libnodeDir)
    outputs.dir(genJniDir)
    doLast {
        check(File(libnodeDir, "bin").isDirectory) {
            "nodejs-mobile introuvable dans ${libnodeDir} : téléchargez nodejs-mobile-v18.20.4-android.zip et extrayez-le ici."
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
        val toolchain = File(ndk, "toolchains/llvm/prebuilt/$host")
        val clang = File(toolchain, "bin/clang" + if (os.contains("win")) ".exe" else "")
        val target = mapOf(
            "arm64-v8a" to "aarch64-linux-android26",
            "armeabi-v7a" to "armv7a-linux-androideabi26",
            "x86_64" to "x86_64-linux-android26",
        )
        val sysroot = mapOf(
            "arm64-v8a" to "aarch64-linux-android",
            "armeabi-v7a" to "arm-linux-androideabi",
            "x86_64" to "x86_64-linux-android",
        )
        for (abi in abis) {
            val out = File(genJniDir, abi).apply { mkdirs() }
            File(libnodeDir, "bin/$abi/libnode.so").copyTo(File(out, "libnode.so"), overwrite = true)
            File(toolchain, "sysroot/usr/lib/${sysroot[abi]}/libc++_shared.so").copyTo(File(out, "libc++_shared.so"), overwrite = true)
            val cmd = listOf(
                clang.path, "--target=${target[abi]}", "-O2", "-fPIE", "-pie",
                src.path, "-L", out.path, "-lnode",
                "-Wl,--allow-shlib-undefined", "-Wl,-rpath,\$ORIGIN",
                "-o", File(out, "libnodebin.so").path,
            )
            val p = ProcessBuilder(cmd).redirectErrorStream(true).start()
            val log = p.inputStream.bufferedReader().readText()
            check(p.waitFor() == 0) { "Compilation de nodebin ($abi) échouée :\n$log" }
        }
    }
}

/** Empaquette le code Node.js de DroidNode (+ node_modules : isomorphic-git, npm) dans les assets. */
val packNodeProject by tasks.registering(Zip::class) {
    archiveFileName.set("nodejs-project.zip")
    destinationDirectory.set(genAssetsDir)
    from(repoRoot) {
        include("package.json", "src/**", "public/**", "node_modules/**")
        exclude("**/.git/**", "**/*.md", "**/test/**", "**/tests/**", "**/.github/**")
    }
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
