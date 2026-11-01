#!/usr/bin/env sh
# Prépare le projet Android (android/) avant « gradle assembleRelease » :
#   1. télécharge Node.js pour Android (nodejs-mobile) ;
#   2. compile le lanceur « node » (android/launcher/dnode.c) avec le NDK pour chaque architecture ;
#   3. copie libnode.so, libc++_shared.so et le lanceur dans app/src/main/jniLibs/<abi>/ ;
#   4. assemble le code de DroidNode + isomorphic-git + npm dans app/src/main/assets/bundle.zip.
# Requiert : ANDROID_NDK_HOME (ou ANDROID_NDK_LATEST_HOME), node, npm, curl, unzip, zip.
set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
AND="$ROOT/android"
MAIN="$AND/app/src/main"
CACHE="$AND/build-cache"
NM_VERSION="${NODEJS_MOBILE_VERSION:-18.20.4}"
NPM_VERSION="${BUNDLED_NPM_VERSION:-10.9.9}"
ISOGIT_VERSION="${ISOGIT_VERSION:-1.44.9}"
NDK="${ANDROID_NDK_HOME:-$ANDROID_NDK_LATEST_HOME}"
API=26

say() { printf '\033[36m→\033[0m %s\n' "$*"; }
[ -d "$NDK" ] || { echo "NDK introuvable (ANDROID_NDK_HOME)"; exit 1; }
TC="$NDK/toolchains/llvm/prebuilt/linux-x86_64"
mkdir -p "$CACHE"

# 1. Node.js pour Android
NM_ZIP="$CACHE/nodejs-mobile-v$NM_VERSION-android.zip"
if [ ! -f "$NM_ZIP" ]; then
  say "Téléchargement de nodejs-mobile v$NM_VERSION"
  curl -fsSL -o "$NM_ZIP.tmp" "https://github.com/nodejs-mobile/nodejs-mobile/releases/download/v$NM_VERSION/nodejs-mobile-v$NM_VERSION-android.zip"
  mv "$NM_ZIP.tmp" "$NM_ZIP"
fi
rm -rf "$CACHE/nm" && mkdir -p "$CACHE/nm" && unzip -q "$NM_ZIP" -d "$CACHE/nm"

# 2-3. lanceur + bibliothèques natives
rm -rf "$MAIN/jniLibs"
for ABI in arm64-v8a armeabi-v7a x86_64; do
  case "$ABI" in
    arm64-v8a)   TARGET="aarch64-linux-android$API"; TRIPLE=aarch64-linux-android ;;
    armeabi-v7a) TARGET="armv7a-linux-androideabi$API"; TRIPLE=arm-linux-androideabi ;;
    x86_64)      TARGET="x86_64-linux-android$API"; TRIPLE=x86_64-linux-android ;;
  esac
  OUT="$MAIN/jniLibs/$ABI"
  mkdir -p "$OUT"
  say "Lanceur node pour $ABI"
  "$TC/bin/clang" --target="$TARGET" -O2 -Wall -fPIE -pie -o "$OUT/libdnode.so" "$AND/launcher/dnode.c" -ldl
  cp "$CACHE/nm/bin/$ABI/libnode.so" "$OUT/libnode.so"
  cp "$TC/sysroot/usr/lib/$TRIPLE/libc++_shared.so" "$OUT/libc++_shared.so"
done

# 4. bundle JavaScript
say "Assemblage du bundle (DroidNode + isomorphic-git $ISOGIT_VERSION + npm $NPM_VERSION)"
STAGE="$CACHE/bundle"
rm -rf "$STAGE" && mkdir -p "$STAGE/droidnode"
cp -R "$ROOT/src" "$ROOT/public" "$ROOT/package.json" "$STAGE/droidnode/"
(cd "$STAGE/droidnode" && npm install --omit=dev --no-save --no-package-lock --no-audit --no-fund --loglevel=error "isomorphic-git@$ISOGIT_VERSION")
(cd "$STAGE" && npm pack --silent "npm@$NPM_VERSION" >/dev/null && tar -xzf npm-*.tgz && mv package npm && rm npm-*.tgz)
mkdir -p "$MAIN/assets"
rm -f "$MAIN/assets/bundle.zip"
(cd "$STAGE" && zip -qr -X "$MAIN/assets/bundle.zip" droidnode npm)
# la version change à chaque nouveau contenu → l'app ré-extrait le bundle après une mise à jour
sha256sum "$MAIN/assets/bundle.zip" | cut -c1-16 > "$MAIN/assets/bundle.version"

say "Prêt : $(du -sh "$MAIN/jniLibs" | cut -f1) de bibliothèques natives, bundle $(du -h "$MAIN/assets/bundle.zip" | cut -f1)"
