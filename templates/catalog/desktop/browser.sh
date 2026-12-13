#!/bin/sh
# Navigateur appelé par les programmes du bureau (connexion à un compte, liens) : dans le conteneur, Firefox sans bac à
# sable (impossible sans root). Le lien est aussi :
#  - écrit dans les logs de l'app StackDroid : touchez-le pour l'ouvrir dans le navigateur du
#    téléphone (le conteneur partage le réseau du téléphone : le retour sur 127.0.0.1 arrive bien) ;
#  - copié dans le presse-papiers (panneau Presse-papiers de noVNC, à gauche).
url="${1:-}"
if [ -n "$url" ]; then
  printf '%s\n' "$url" >> /tmp/stackdroid-links.log
  command -v xclip >/dev/null 2>&1 && printf '%s' "$url" | xclip -selection clipboard 2>/dev/null &
fi
export MOZ_DISABLE_CONTENT_SANDBOX=1 MOZ_DISABLE_GMP_SANDBOX=1 MOZ_DISABLE_RDD_SANDBOX=1 \
  MOZ_DISABLE_SOCKET_PROCESS_SANDBOX=1 MOZ_DISABLE_UTILITY_SANDBOX=1 MOZ_FAKE_NO_SANDBOX=1 \
  MOZ_CRASHREPORTER_DISABLE=1 MOZ_ENABLE_WAYLAND=0
# sans Firefox dans ce bureau : le lien reste à toucher dans les logs de l'app
[ -x /usr/bin/firefox-esr ] || exit 0
exec /usr/bin/firefox-esr "$@"
