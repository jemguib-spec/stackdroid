#!/usr/bin/env sh
# Installation de DroidNode dans Termux (Android) — fonctionne aussi sur Linux.
#   curl -fsSL https://raw.githubusercontent.com/jemguib-spec/npm/main/install.sh | sh
set -e

REPO="${DROIDNODE_REPO:-https://github.com/jemguib-spec/npm.git}"
DEST="${DROIDNODE_SRC:-$HOME/droidnode}"

say() { printf '\033[36m→\033[0m %s\n' "$*"; }

if [ -n "$PREFIX" ] && echo "$PREFIX" | grep -q com.termux; then
  say "Termux détecté : installation de nodejs, git, openssh, termux-api"
  pkg update -y
  pkg install -y nodejs git openssh termux-api || pkg install -y nodejs git openssh
  BIN="$PREFIX/bin"
else
  command -v node >/dev/null || { echo "Node.js est requis (https://nodejs.org)"; exit 1; }
  command -v git  >/dev/null || { echo "git est requis"; exit 1; }
  BIN="$HOME/.local/bin"
  mkdir -p "$BIN"
fi

# Si le script est lancé depuis un clone existant, on l'utilise directement.
HERE="$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)"
if [ -n "$HERE" ] && [ -f "$HERE/src/cli.js" ]; then
  DEST="$HERE"
elif [ -d "$DEST/.git" ]; then
  say "Mise à jour de $DEST"
  git -C "$DEST" pull --ff-only
else
  say "Clonage de DroidNode dans $DEST"
  git clone "$REPO" "$DEST"
fi

chmod +x "$DEST/src/cli.js" "$DEST/src/server.js"
ln -sf "$DEST/src/cli.js" "$BIN/droidnode"
say "Commande installée : $BIN/droidnode"

droidnode daemon start || "$BIN/droidnode" daemon start

cat <<EOF

✔ DroidNode est prêt !

  droidnode add mon-api https://github.com/moi/mon-api.git --port 3000 --start
  droidnode ls
  droidnode ui            # interface web dans le navigateur du téléphone
  droidnode boot on       # démarrage auto au boot (app Termux:Boot requise)

Conseil : dans les réglages Android, désactivez l'optimisation de batterie
pour Termux afin que vos serveurs ne soient pas tués en arrière-plan.
EOF
