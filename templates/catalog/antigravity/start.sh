#!/bin/bash
# Google Antigravity (application graphique) sur le téléphone : un écran virtuel (TigerVNC), un
# gestionnaire de fenêtres léger (Openbox) et noVNC, qui montre cet écran dans le navigateur.
# Réglages (variables d'environnement de l'app) :
#   PORT            port de la page web (6080)
#   RESOLUTION      taille de l'écran virtuel au démarrage (1280x800) ; ensuite il prend la taille de
#                   l'écran qui l'affiche (bureau de l'app StackDroid ou page noVNC)
#   SCALE           échelle de l'interface (2) : 2 = même taille de texte que les apps du téléphone ou de
#                   la tablette, net sur leurs écrans haute densité ; 1 pour un écran d'ordinateur
#   VNC_PASSWORD    mot de passe demandé par la page (généré à l'installation, 8 caractères utiles)
#   DISPLAY_NUM     numéro d'écran X (1) : à changer seulement pour lancer deux Antigravity
#   AUDIO_PORT      son vers l'app StackDroid (4713 : sortie, 4714 : micro)
set -u
PORT="${PORT:-6080}"
RESOLUTION="${RESOLUTION:-1280x800}"
SCALE="${SCALE:-2}"
case "$SCALE" in ''|*[!0-9.]*|*.*.*) echo "[antigravity] SCALE=$SCALE invalide : 2 utilisé"; SCALE=2 ;; esac
DPI="$(python3 -c 'import sys; print(max(48, min(384, round(96 * float(sys.argv[1])))))' "$SCALE" 2>/dev/null || echo 192)"
N="${DISPLAY_NUM:-1}"
VNC_PORT=$((5900 + N))
export DISPLAY=":$N" HOME="${HOME:-/root}" NO_AT_BRIDGE=1 XDG_RUNTIME_DIR=/tmp/runtime-root
mkdir -p "$XDG_RUNTIME_DIR" /tmp/.X11-unix "$HOME/.vnc" && chmod 700 "$XDG_RUNTIME_DIR"
chmod 1777 /tmp/.X11-unix 2>/dev/null || true
# restes d'un arrêt brutal (le conteneur garde /tmp entre deux lancements)
rm -f "/tmp/.X$N-lock" "/tmp/.X11-unix/X$N"

pids=()
cleanup() { kill "${pids[@]}" ${audio_pid:-} 2>/dev/null; pkill -x pulseaudio 2>/dev/null; wait 2>/dev/null; exit 0; }
trap cleanup TERM INT

auth=(-SecurityTypes None)
if [ -n "${VNC_PASSWORD:-}" ]; then
  printf '%s\n' "$VNC_PASSWORD" | vncpasswd -f > "$HOME/.vnc/passwd" && chmod 600 "$HOME/.vnc/passwd"
  auth=(-SecurityTypes VncAuth -PasswordFile "$HOME/.vnc/passwd")
else
  echo "[antigravity] Attention : pas de VNC_PASSWORD, la page n'a pas de mot de passe"
fi

echo "[antigravity] Écran virtuel $RESOLUTION (:$N), échelle $SCALE ($DPI dpi), port VNC $VNC_PORT"
# -AcceptSetDesktopSize : l'écran prend la taille de celui qui l'affiche (rotation comprise)
Xvnc "$DISPLAY" -geometry "$RESOLUTION" -depth 24 -localhost -rfbport "$VNC_PORT" "${auth[@]}" \
  -AlwaysShared -AcceptSetDesktopSize -dpi "$DPI" >/tmp/xvnc.log 2>&1 &
pids+=($!)
for _ in $(seq 1 50); do [ -e "/tmp/.X11-unix/X$N" ] && break; sleep 0.2; done
[ -e "/tmp/.X11-unix/X$N" ] || { echo "[antigravity] L'écran virtuel n'a pas démarré :"; cat /tmp/xvnc.log; exit 1; }

# textes et fenêtres à l'échelle (GTK, Firefox, Openbox lisent Xft.dpi)
printf 'Xft.dpi: %s\nXft.antialias: 1\nXft.hinting: 1\nXft.hintstyle: hintslight\nXft.rgba: none\n' "$DPI" \
  | xrdb -merge 2>/dev/null || true

# page noVNC (secours, dans le navigateur) : bureau à la taille de l'écran en pixels réels, net
web=/usr/share/novnc
if [ -w "$web" ] && [ -f "$web/stackdroid.html" ]; then
  sed "s/__SCALE__/$SCALE/" "$web/stackdroid.html" > "$web/index.html" 2>/dev/null || true
fi

# Openbox : Antigravity sans barre de titre (il a la sienne) et toujours en plein écran
if [ -f /etc/xdg/openbox/rc.xml ]; then
  mkdir -p "$HOME/.config/openbox"
  sed 's#</applications>#<application class="*ntigravity*"><decor>no</decor><maximized>yes</maximized></application>\n</applications>#' \
    /etc/xdg/openbox/rc.xml > "$HOME/.config/openbox/rc.xml" 2>/dev/null || true
fi
# son (haut-parleurs et micro de l'appareil) : PulseAudio et ses deux ports pour l'app StackDroid
if command -v stackdroid-audio >/dev/null; then
  export PULSE_SERVER="unix:/tmp/pulse/native"
  stackdroid-audio &
  audio_pid=$!
fi

openbox >/tmp/openbox.log 2>&1 &
pids+=($!)

echo "[antigravity] Page web : http://127.0.0.1:$PORT (mot de passe : variable VNC_PASSWORD, onglet Réglages de l'app)"
websockify --web /usr/share/novnc "0.0.0.0:$PORT" "127.0.0.1:$VNC_PORT" >/tmp/websockify.log 2>&1 &
pids+=($!)

# liens ouverts par Antigravity (connexion Google) : recopiés dans les logs de l'app, à toucher pour
# les ouvrir dans le navigateur du téléphone si Firefox ne suffit pas
: > /tmp/antigravity-links.log
tail -n 0 -F /tmp/antigravity-links.log 2>/dev/null | while IFS= read -r l; do
  echo "[antigravity] Lien à ouvrir (connexion Google) : $l"
done &

# la fenêtre d'Antigravity remplit l'écran, aussi quand sa taille change (rotation, autre appareil) :
# l'application peut se rouvrir à son ancienne taille, on la remaximise
(
  last=""; again=0
  while sleep 2; do
    size="$(xrandr --current 2>/dev/null | sed -n 's/.*current \([0-9]*\) x \([0-9]*\).*/\1x\2/p')"
    wins="$(wmctrl -lx 2>/dev/null | awk 'tolower($3) ~ /antigravity/ {print $1}')"
    # nouvelle fenêtre ou nouvel écran : remaximisée pendant 10 s (l'app peut remettre sa taille après)
    if [ "$size $wins" != "$last" ]; then last="$size $wins"; again=5; fi
    [ "$again" -gt 0 ] || continue
    again=$((again - 1))
    for w in $wins; do
      # déjà à la taille de l'écran : rien à faire (pas de clignotement)
      [ "$(wmctrl -lG 2>/dev/null | awk -v w="$w" '$1 == w {print $5 "x" $6}')" = "$size" ] && continue
      wmctrl -i -r "$w" -b remove,maximized_vert,maximized_horz 2>/dev/null
      wmctrl -i -r "$w" -b add,maximized_vert,maximized_horz 2>/dev/null
    done
  done
) &

# Antigravity relancé s'il est fermé (la fenêtre ne doit pas disparaître pour de bon)
(
  cd /workspace 2>/dev/null || cd "$HOME"
  while true; do
    echo "[antigravity] Lancement d'Antigravity $(cat /opt/antigravity/version 2>/dev/null)"
    /opt/antigravity/antigravity --no-sandbox --disable-gpu --disable-dev-shm-usage --password-store=basic \
      --force-device-scale-factor="$SCALE" --start-maximized "$@"
    echo "[antigravity] Antigravity fermé : relance dans 3 s"
    sleep 3
  done
) &
pids+=($!)

# un des services de base s'arrête : le conteneur s'arrête aussi (StackDroid le relance)
wait -n "${pids[0]}" "${pids[1]}" "${pids[2]}"
echo "[antigravity] Un service s'est arrêté (écran, fenêtres ou page web) :"
tail -n 20 /tmp/xvnc.log /tmp/websockify.log 2>/dev/null
cleanup
