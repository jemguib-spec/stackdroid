#!/usr/bin/env sh
# Test de l'APK dans un émulateur Android (CI) : installation, lancement, démon Node.js,
# auto-test node/npm/git, capture d'écran. Résultats dans out/.
set -u
APK="${1:?apk}"
mkdir -p out
adb install -r -g "$APK" || exit 1
adb shell am start -W -n com.droidnode.app/.MainActivity
code=000
for i in $(seq 1 120); do
  adb forward tcp:8090 tcp:8090 >/dev/null 2>&1
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 3 http://127.0.0.1:8090/api/info || true)
  [ "$code" = "401" ] && break
  sleep 2
done
echo "API du démon : HTTP $code (401 attendu = démon en ligne, token exigé)"
ok=0
for i in $(seq 1 60); do
  adb logcat -d -s DroidNode:I > out/logcat.txt
  if grep -q "auto-test" out/logcat.txt; then ok=1; break; fi
  sleep 2
done
grep -E "auto-test|en écoute|Erreur|Error|dnode:" out/logcat.txt | head -20
sleep 6
adb exec-out screencap -p > out/screen-apps.png
adb shell input keyevent KEYCODE_BACK
adb shell am start -n com.droidnode.app/.MainActivity >/dev/null
adb exec-out screencap -p > out/screen-2.png
adb logcat -d > out/logcat-full.txt
[ "$code" = "401" ] && [ "$ok" = 1 ] && grep -q "auto-test OK" out/logcat.txt
