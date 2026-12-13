#!/bin/sh
# Antigravity tel que le lance le bureau commun (desktop/desktop.sh, variable DESKTOP_APP) : sans bac à
# sable (impossible sans root), rendu logiciel, interface à l'échelle SCALE, plein écran.
echo "[antigravity] Antigravity $(cat /opt/antigravity/version 2>/dev/null)"
exec /opt/antigravity/antigravity --no-sandbox --disable-gpu --disable-dev-shm-usage --password-store=basic \
  --force-device-scale-factor="${SCALE:-2}" --start-maximized "$@"
