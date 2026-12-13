#!/bin/bash
# Google Antigravity (application graphique) sur le téléphone : un écran virtuel (TigerVNC), un
# gestionnaire de fenêtres léger (Openbox) et noVNC, qui montre cet écran dans le navigateur.
# Réglages (variables d'environnement de l'app) :
#   PORT            port de la page web (6080)
#   RESOLUTION      taille de l'écran virtuel (1280x800 ; noVNC adapte ensuite à la fenêtre)
#   VNC_PASSWORD    mot de passe demandé par la page (généré à l'installation, 8 caractères utiles)
#   DISPLAY_NUM     numéro d'écran X (1) : à changer seulement pour lancer deux Antigravity
set -u
PORT="${PORT:-6080}"
RESOLUTION="${RESOLUTION:-1280x800}"
N="${DISPLAY_NUM:-1}"
VNC_PORT=$((5900 + N))
export DISPLAY=":$N" HOME="${HOME:-/root}" NO_AT_BRIDGE=1 XDG_RUNTIME_DIR=/tmp/runtime-root
mkdir -p "$XDG_RUNTIME_DIR" /tmp/.X11-unix "$HOME/.vnc" && chmod 700 "$XDG_RUNTIME_DIR"
chmod 1777 /tmp/.X11-unix 2>/dev/null || true
# restes d'un arrêt brutal (le conteneur garde /tmp entre deux lancements)
rm -f "/tmp/.X$N-lock" "/tmp/.X11-unix/X$N"

pids=()
cleanup() { kill "${pids[@]}" 2>/dev/null; wait 2>/dev/null; exit 0; }
trap cleanup TERM INT

auth=(-SecurityTypes None)
if [ -n "${VNC_PASSWORD:-}" ]; then
  printf '%s\n' "$VNC_PASSWORD" | vncpasswd -f > "$HOME/.vnc/passwd" && chmod 600 "$HOME/.vnc/passwd"
  auth=(-SecurityTypes VncAuth -PasswordFile "$HOME/.vnc/passwd")
else
  echo "[antigravity] Attention : pas de VNC_PASSWORD, la page n'a pas de mot de passe"
fi

echo "[antigravity] Écran virtuel $RESOLUTION (:$N)"
Xvnc "$DISPLAY" -geometry "$RESOLUTION" -depth 24 -localhost -rfbport "$VNC_PORT" "${auth[@]}" \
  -AlwaysShared -AcceptSetDesktopSize -dpi 96 >/tmp/xvnc.log 2>&1 &
pids+=($!)
for _ in $(seq 1 50); do [ -e "/tmp/.X11-unix/X$N" ] && break; sleep 0.2; done
[ -e "/tmp/.X11-unix/X$N" ] || { echo "[antigravity] L'écran virtuel n'a pas démarré :"; cat /tmp/xvnc.log; exit 1; }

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

# Antigravity relancé s'il est fermé (la fenêtre ne doit pas disparaître pour de bon)
(
  cd /workspace 2>/dev/null || cd "$HOME"
  while true; do
    echo "[antigravity] Lancement d'Antigravity $(cat /opt/antigravity/version 2>/dev/null)"
    /opt/antigravity/antigravity --no-sandbox --disable-gpu --disable-dev-shm-usage --password-store=basic \
      --start-maximized "$@"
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
