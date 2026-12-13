#!/bin/bash
# Bureau graphique Debian de StackDroid, partagé par toutes les apps « bureau » du catalogue
# (Antigravity, Debian bureau, LibreOffice, GIMP…) : un écran virtuel (TigerVNC), un gestionnaire de
# fenêtres (Openbox, ou le bureau XFCE complet) et noVNC, qui montre cet écran dans le navigateur.
# L'app StackDroid l'affiche aussi directement (bouton « Bureau », visionneuse VNC native).
#
# Réglages (variables d'environnement de l'app, onglet Réglages) :
#   DESKTOP_APP     programme affiché en plein écran et relancé s'il est fermé (ex. « gimp »). Vide :
#                   bureau complet (XFCE s'il est installé, sinon Openbox avec un terminal)
#   DESKTOP_WINDOW  classe des fenêtres à garder en plein écran (par défaut : nom du programme)
#   PACKAGES        paquets Debian ajoutés au premier démarrage (ex. « vlc inkscape »), séparés par
#                   des espaces ; réinstallés tout seuls après « Recréer »
#   PORT            port de la page web (6080)
#   RESOLUTION      taille de l'écran virtuel au démarrage (1280x800) ; ensuite il prend la taille de
#                   l'écran qui l'affiche (bureau de l'app StackDroid ou page noVNC)
#   SCALE           échelle de l'interface (2) : 2 = même taille de texte que les apps du téléphone ou de
#                   la tablette, net sur leurs écrans haute densité ; 1 pour un écran d'ordinateur
#   VNC_PASSWORD    mot de passe demandé par la page (généré à l'installation, 8 caractères utiles)
#   DISPLAY_NUM     numéro d'écran X (1) : à changer seulement pour lancer deux bureaux en même temps
#   AUDIO_PORT      son vers l'app StackDroid (4713 : sortie, 4714 : micro ; audio.sh)
# Arguments : ajoutés à la commande DESKTOP_APP.
set -u
T="${DESKTOP_TAG:-bureau}"
say() { echo "[$T] $*"; }
PORT="${PORT:-6080}"
RESOLUTION="${RESOLUTION:-1280x800}"
SCALE="${SCALE:-2}"
case "$SCALE" in ''|*[!0-9.]*|*.*.*) say "SCALE=$SCALE invalide : 2 utilisé"; SCALE=2 ;; esac
DPI="$(python3 -c 'import sys; print(max(48, min(384, round(96 * float(sys.argv[1])))))' "$SCALE" 2>/dev/null || echo 192)"
N="${DISPLAY_NUM:-1}"
VNC_PORT=$((5900 + N))
APP_CMD="${DESKTOP_APP:-}"
export DISPLAY=":$N" HOME="${HOME:-/root}" NO_AT_BRIDGE=1 XDG_RUNTIME_DIR=/tmp/runtime-root
export GDK_SCALE_HINT="$SCALE" BROWSER="${BROWSER:-/usr/local/bin/browser}"
mkdir -p "$XDG_RUNTIME_DIR" /tmp/.X11-unix "$HOME/.vnc" && chmod 700 "$XDG_RUNTIME_DIR"
chmod 1777 /tmp/.X11-unix 2>/dev/null || true
# restes d'un arrêt brutal (le conteneur garde /tmp entre deux lancements)
rm -f "/tmp/.X$N-lock" "/tmp/.X11-unix/X$N"

# paquets choisis par l'utilisateur : installés une fois (le système du conteneur est gardé entre deux
# démarrages ; après « Recréer », ils sont réinstallés ici)
if [ -n "${PACKAGES:-}" ]; then
  missing=""
  for p in $PACKAGES; do
    case "$p" in *[!a-zA-Z0-9.+:-]*) say "Paquet ignoré (nom invalide) : $p"; continue ;; esac
    dpkg -s "$p" >/dev/null 2>&1 || missing="$missing $p"
  done
  if [ -n "$missing" ]; then
    say "Installation des paquets :$missing (une seule fois, patientez)"
    # shellcheck disable=SC2086
    if apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing; then
      rm -rf /var/lib/apt/lists/*
      say "Paquets installés"
    else
      say "Installation des paquets incomplète (nom exact ? réseau ?) : le bureau démarre quand même"
    fi
  fi
fi

pids=()
cleanup() { kill "${pids[@]}" ${audio_pid:-} 2>/dev/null; pkill -x pulseaudio 2>/dev/null; wait 2>/dev/null; exit 0; }
trap cleanup TERM INT

auth=(-SecurityTypes None)
if [ -n "${VNC_PASSWORD:-}" ]; then
  printf '%s\n' "$VNC_PASSWORD" | vncpasswd -f > "$HOME/.vnc/passwd" && chmod 600 "$HOME/.vnc/passwd"
  auth=(-SecurityTypes VncAuth -PasswordFile "$HOME/.vnc/passwd")
else
  say "Attention : pas de VNC_PASSWORD, la page n'a pas de mot de passe"
fi

say "Écran virtuel $RESOLUTION (:$N), échelle $SCALE ($DPI dpi), port VNC $VNC_PORT"
# -AcceptSetDesktopSize : l'écran prend la taille de celui qui l'affiche (rotation comprise)
Xvnc "$DISPLAY" -geometry "$RESOLUTION" -depth 24 -localhost -rfbport "$VNC_PORT" "${auth[@]}" \
  -AlwaysShared -AcceptSetDesktopSize -dpi "$DPI" >/tmp/xvnc.log 2>&1 &
pids+=($!)
for _ in $(seq 1 50); do [ -e "/tmp/.X11-unix/X$N" ] && break; sleep 0.2; done
[ -e "/tmp/.X11-unix/X$N" ] || { say "L'écran virtuel n'a pas démarré :"; cat /tmp/xvnc.log; exit 1; }

# textes et fenêtres à l'échelle (GTK, Qt, Firefox, Openbox, XFCE lisent Xft.dpi)
printf 'Xft.dpi: %s\nXft.antialias: 1\nXft.hinting: 1\nXft.hintstyle: hintslight\nXft.rgba: none\n' "$DPI" \
  | xrdb -merge 2>/dev/null || true

# page noVNC (secours, dans le navigateur) : bureau à la taille de l'écran en pixels réels, net
web=/usr/share/novnc
if [ -w "$web" ] && [ -f "$web/stackdroid.html" ]; then
  sed "s/__SCALE__/$SCALE/" "$web/stackdroid.html" > "$web/index.html" 2>/dev/null || true
fi

# fenêtres gardées en plein écran : celles du programme choisi (sans barre de titre en double)
WIN="${DESKTOP_WINDOW:-}"
if [ -z "$WIN" ] && [ -n "$APP_CMD" ]; then WIN="$(basename "${APP_CMD%% *}")"; fi
WIN="$(printf '%s' "$WIN" | tr -cd 'a-zA-Z0-9._-')"

# son (haut-parleurs et micro de l'appareil) : PulseAudio et ses deux ports pour l'app StackDroid,
# démarré avant la session pour que les programmes le trouvent
if command -v stackdroid-audio >/dev/null; then
  export PULSE_SERVER="unix:/tmp/pulse/native"
  stackdroid-audio &
  audio_pid=$!
fi

# session : XFCE (bureau complet) si aucun programme n'est choisi et qu'il est installé, sinon Openbox
if [ -z "$APP_CMD" ] && command -v startxfce4 >/dev/null 2>&1; then
  say "Bureau XFCE"
  # pas d'économiseur ni de verrouillage d'écran (inutiles et lents dans un conteneur)
  mkdir -p "$HOME/.config/autostart"
  for a in xscreensaver xfce4-screensaver light-locker xfce4-power-manager; do
    printf '[Desktop Entry]\nHidden=true\n' > "$HOME/.config/autostart/$a.desktop"
  done
  dbus-launch --exit-with-session startxfce4 >/tmp/session.log 2>&1 &
  pids+=($!)
else
  if [ -f /etc/xdg/openbox/rc.xml ]; then
    mkdir -p "$HOME/.config/openbox"
    if [ -n "$WIN" ]; then
      # classe sans sa première lettre (Openbox distingue majuscules et minuscules : « Gimp », « gimp »)
      pat="${WIN#?}"; [ -n "$pat" ] || pat="$WIN"
      sed "s#</applications>#<application class=\"*$pat*\"><decor>no</decor><maximized>yes</maximized></application>\n</applications>#" \
        /etc/xdg/openbox/rc.xml > "$HOME/.config/openbox/rc.xml" 2>/dev/null || true
    else
      cp /etc/xdg/openbox/rc.xml "$HOME/.config/openbox/rc.xml" 2>/dev/null || true
    fi
  fi
  openbox >/tmp/session.log 2>&1 &
  pids+=($!)
fi

say "Page web : http://127.0.0.1:$PORT (mot de passe : variable VNC_PASSWORD, onglet Réglages de l'app)"
websockify --web /usr/share/novnc "0.0.0.0:$PORT" "127.0.0.1:$VNC_PORT" >/tmp/websockify.log 2>&1 &
pids+=($!)

# liens ouverts par les programmes (connexion à un compte…) : recopiés dans les logs de l'app, à toucher
# pour les ouvrir dans le navigateur du téléphone (voir browser.sh)
: > /tmp/stackdroid-links.log
tail -n 0 -F /tmp/stackdroid-links.log 2>/dev/null | while IFS= read -r l; do
  say "Lien à ouvrir : $l"
done &

if [ -n "$WIN" ]; then
  # les fenêtres du programme remplissent l'écran, aussi quand sa taille change (rotation, autre
  # appareil) : un programme peut se rouvrir à son ancienne taille, on le remaximise
  (
    last=""; again=0
    while sleep 2; do
      size="$(xrandr --current 2>/dev/null | sed -n 's/.*current \([0-9]*\) x \([0-9]*\).*/\1x\2/p')"
      wins="$(wmctrl -lx 2>/dev/null | awk -v c="$WIN" 'index(tolower($3), tolower(c)) {print $1}')"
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
fi

if [ -n "$APP_CMD" ]; then
  # le programme est relancé s'il est fermé (la fenêtre ne doit pas disparaître pour de bon)
  (
    cd /workspace 2>/dev/null || cd "$HOME"
    while true; do
      say "Lancement : $APP_CMD $*"
      # shellcheck disable=SC2086
      eval "$APP_CMD" '"$@"'
      code=$?
      if [ "$code" -eq 137 ] || [ "$code" -eq 265 ]; then
        # tué par SIGKILL sans qu'on le demande : sur Android 12 et plus, c'est presque toujours la
        # limite des « processus enfants » (32 pour tout le téléphone), surtout quand on quitte l'app
        say "Programme arrêté par Android (limite des processus enfants, Android 12+). Pour l'éviter :"
        say "  Android 14+ : Options pour les développeurs → « Désactiver les restrictions des processus enfants »"
        say "  Android 12-13 : adb shell settings put global settings_enable_monitor_phantom_procs false"
      fi
      say "Programme fermé (code $code) : relance dans 3 s"
      sleep 3
    done
  ) &
elif ! command -v startxfce4 >/dev/null 2>&1; then
  # Openbox seul : un terminal pour commencer (clic droit sur le bureau : menu d'Openbox)
  (cd "$HOME"; for t in xfce4-terminal lxterminal xterm; do command -v "$t" >/dev/null && exec "$t"; done) &
fi

# un des services de base s'arrête : le conteneur s'arrête aussi (StackDroid le relance)
wait -n "${pids[0]}" "${pids[1]}" "${pids[2]}"
say "Un service s'est arrêté (écran, fenêtres ou page web) :"
tail -n 20 /tmp/xvnc.log /tmp/session.log /tmp/websockify.log 2>/dev/null
cleanup
