#!/bin/bash
# « docker » pour le conteneur Antigravity de StackDroid.
#
# Un vrai Docker ne peut pas tourner ici : le conteneur est lui-même lancé sans root sur Android
# (proot), sans les fonctions du noyau dont Docker a besoin. Or les serveurs MCP d'Antigravity sont
# souvent déclarés comme « docker run -i --rm -e VAR ghcr.io/… ». Ce script reconnaît ces images et
# lance à la place le même programme installé directement dans le conteneur :
#   ghcr.io/github/github-mcp-server  →  /usr/local/bin/github-mcp-server
# Les variables passées par -e / --env sont transmises, les options de Docker sans objet ignorées.
set -u

info() {
  echo "docker (StackDroid) : pas de vrai Docker dans ce conteneur Android (pas de root)." >&2
  echo "Images prises en charge, lancées directement : ghcr.io/github/github-mcp-server" >&2
}

case "${1:-}" in
  --version|-v) echo "Docker version 0.0.0-stackdroid (shim : serveurs MCP seulement)"; exit 0 ;;
  version) echo "Client: StackDroid shim (serveurs MCP seulement)"; exit 0 ;;
  info) info; exit 0 ;;
  pull) exit 0 ;; # rien à télécharger : le programme est déjà installé
  run) shift ;;
  *) info; echo "Commande « docker ${1:-} » non disponible." >&2; exit 125 ;;
esac

image=""
while [ $# -gt 0 ]; do
  case "$1" in
    -e|--env)
      [ $# -ge 2 ] || break
      export "$2" # « -e VAR » sans valeur : celle de l'environnement
      shift 2 ;;
    -e?*) v="${1#-e}"; export "$v"; shift ;;
    --env=*) export "${1#--env=}"; shift ;;
    --env-file)
      [ $# -ge 2 ] || break
      set -a; . "$2" 2>/dev/null; set +a; shift 2 ;;
    --name|-w|--workdir|-u|--user|--network|--net|--entrypoint|-v|--volume|-p|--publish|--platform|--pull|--hostname|-h|--label|-l|--mount|--add-host)
      shift 2 ;;
    --*=*) shift ;;
    -*) shift ;; # -i, -t, -it, --rm, --init, -d…
    *) image="$1"; shift; break ;;
  esac
done

case "$image" in
  *github-mcp-server*)
    bin=/usr/local/bin/github-mcp-server
    [ -x "$bin" ] || { echo "github-mcp-server n'est pas installé (Recréer l'app Antigravity)." >&2; exit 127; }
    # l'image lance « github-mcp-server stdio » par défaut
    if [ $# -eq 0 ]; then exec "$bin" stdio; else exec "$bin" "$@"; fi ;;
  "") info; echo "docker run : image manquante." >&2; exit 125 ;;
  *) info; echo "Image « $image » non disponible : installez son programme dans le conteneur (npm, pip…) et appelez-le directement." >&2; exit 125 ;;
esac
