#!/usr/bin/env sh
# Installe l'APK dans l'émulateur, lance l'app en mode auto-test et attend le verdict
# (GET /selftest). Résultats, capture d'écran et logcat dans out/.
set -u
APK="${1:?chemin de l'APK}"
mkdir -p out
adb install -r -g "$APK" || exit 1
adb shell am start -W -n dev.droidnode/.MainActivity --ez selftest true
for i in $(seq 1 500); do  # jusqu'à ~25 min (1re extraction, npm install, Rust téléchargé et compilé, clone)
  adb forward tcp:18090 tcp:18090 >/dev/null 2>&1
  # écrit tel quel (echo de dash interpréterait les \n du JSON)
  curl -s -m 15 -o out/selftest.json http://127.0.0.1:18090/selftest || true
  grep -q '"done":true' out/selftest.json 2>/dev/null && break
  sleep 3
done
adb exec-out screencap -p > out/screen.png
adb logcat -d > out/logcat.txt
node -e '
  const fs = require("fs");
  let raw = ""; try { raw = fs.readFileSync("out/selftest.json", "utf8"); } catch (_) {}
  let s; try { s = JSON.parse(raw); } catch (_) {
    console.log("✖ le démon ne répond pas ou réponse illisible :\n" + raw.slice(0, 4000));
    const lc = fs.readFileSync("out/logcat.txt", "utf8").split("\n").filter((l) => /droidnode|linker|postgres|AndroidRuntime|FATAL/i.test(l));
    console.log("\n--- logcat (extrait) ---\n" + lc.slice(-80).join("\n"));
    process.exit(1); }
  for (const r of s.results) console.log(`${r.soft ? "⚠" : r.ok ? "✔" : "✖"} ${r.name} (${r.ms} ms) ${r.detail}`);
  console.log("\n--- journal du démon ---\n" + (s.log || []).join("\n"));
  process.exit(s.done && s.ok ? 0 : 1);'
