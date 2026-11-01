#!/usr/bin/env sh
# Construit une version de DroidNode à partir du dépôt Git et la dépose dans release/.
#   sh scripts/release.sh [branche-ou-tag] [url-du-depot]
# Par défaut : la branche courante, depuis le remote « origin ».
set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REF="${1:-$(git -C "$ROOT" rev-parse --abbrev-ref HEAD)}"
URL="${2:-$(git -C "$ROOT" remote get-url origin)}"
SOURCE="${GITHUB_REPOSITORY:+https://github.com/$GITHUB_REPOSITORY}"
SOURCE="${SOURCE:-$URL}"
OUT="$ROOT/release"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say() { printf '\033[36m→\033[0m %s\n' "$*"; }

say "Clonage de $URL ($REF)"
git clone -q --depth 1 --branch "$REF" "$URL" "$TMP/src"
COMMIT="$(git -C "$TMP/src" rev-parse --short HEAD)"
VERSION="$(node -p "require('$TMP/src/package.json').version")"
NAME="droidnode-v$VERSION"

say "Vérification de la syntaxe"
for f in "$TMP"/src/src/*.js "$TMP"/src/test/*.js; do node --check "$f"; done

say "Tests de bout en bout"
(cd "$TMP/src" && npm test --silent >"$TMP/test.log" 2>&1) || { cat "$TMP/test.log"; echo "✖ tests en échec"; exit 1; }

say "Assemblage de $NAME ($COMMIT)"
mkdir -p "$TMP/$NAME"
cp -R "$TMP/src/src" "$TMP/src/public" "$TMP/src/package.json" "$TMP/src/install.sh" "$TMP/src/README.md" "$TMP/$NAME/"
chmod +x "$TMP/$NAME/src/cli.js" "$TMP/$NAME/src/server.js" "$TMP/$NAME/install.sh"
cat > "$TMP/$NAME/BUILD_INFO" <<INFO
name=droidnode
version=$VERSION
commit=$(git -C "$TMP/src" rev-parse HEAD)
ref=$REF
source=$SOURCE
built=$(date -u +%Y-%m-%dT%H:%M:%SZ)
node=$(node -v)
INFO

rm -rf "$OUT"; mkdir -p "$OUT"
(cd "$TMP" && tar -czf "$OUT/$NAME.tar.gz" "$NAME" && zip -qr "$OUT/$NAME.zip" "$NAME")
cp "$TMP/$NAME/BUILD_INFO" "$OUT/BUILD_INFO"
(cd "$OUT" && sha256sum "$NAME.tar.gz" "$NAME.zip" > SHA256SUMS)

cat > "$OUT/README.md" <<DOC
# DroidNode v$VERSION — release

Construite depuis \`$REF\` (commit \`$COMMIT\`), tests de bout en bout passés.

| Fichier | Contenu |
|---------|---------|
| \`$NAME.tar.gz\` | archive pour Termux / Linux |
| \`$NAME.zip\` | même contenu, format zip |
| \`SHA256SUMS\` | empreintes pour vérifier les archives |
| \`BUILD_INFO\` | version, commit, date de construction |

## Installation sur le téléphone (Termux)

\`\`\`sh
pkg install -y nodejs git
tar -xzf $NAME.tar.gz -C ~ && mv ~/$NAME ~/droidnode
sh ~/droidnode/install.sh
\`\`\`

Vérifier l'archive : \`sha256sum -c SHA256SUMS\`
DOC

say "Release prête dans release/"
ls -l "$OUT"
