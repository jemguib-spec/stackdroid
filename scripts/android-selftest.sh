#!/usr/bin/env sh
# Installe l'APK dans l'émulateur, lance l'app en mode auto-test et attend le verdict
# (GET /selftest). Résultats, capture d'écran et logcat dans out/.
set -u
APK="${1:?chemin de l'APK}"
mkdir -p out
adb install -r -g "$APK" || exit 1
adb shell am start -W -n dev.droidnode/.MainActivity --ez selftest true
res=""
for i in $(seq 1 200); do  # jusqu'à ~10 min (1re extraction + npm install + clone)
  adb forward tcp:8090 tcp:8090 >/dev/null 2>&1
  res=$(curl -s -m 5 http://127.0.0.1:8090/selftest || true)
  echo "$res" | grep -q '"done":true' && break
  sleep 3
done
echo "$res" > out/selftest.json
adb exec-out screencap -p > out/screen.png
adb logcat -d > out/logcat.txt
node -e '
  let s; try { s = JSON.parse(require("fs").readFileSync("out/selftest.json", "utf8")); } catch (_) {
    console.log("✖ le démon ne répond pas"); process.exit(1); }
  for (const r of s.results) console.log(`${r.ok ? "✔" : "✖"} ${r.name} (${r.ms} ms) ${r.detail}`);
  console.log("\n--- journal du démon ---\n" + (s.log || []).join("\n"));
  process.exit(s.done && s.ok ? 0 : 1);'
