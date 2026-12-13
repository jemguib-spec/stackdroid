# Google Antigravity, l'application graphique (pas seulement la CLI), pour StackDroid.
# Construit sur le téléphone, sans Docker ni root. L'archive officielle de Google pour Linux arm64
# (ou x86_64) est téléchargée à chaque construction : « Recréer » installe donc la dernière version.
# Antigravity est affiché dans le navigateur du téléphone par noVNC (bureau virtuel).
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=Europe/Paris

# bureau virtuel (TigerVNC + Openbox + noVNC), bibliothèques d'Electron, navigateur (connexion
# Google, aperçus), outils de développement utiles à l'agent
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl python3 tar gzip \
      tigervnc-standalone-server tigervnc-tools openbox novnc python3-websockify \
      libgtk-3-0 libnss3 libatk-bridge2.0-0 libgbm1 libasound2 libxss1 libsecret-1-0 libxkbfile1 \
      libdrm2 libxshmfence1 libxkbcommon0 libx11-xcb1 libxcomposite1 libxdamage1 libxrandr2 libcups2 \
      xdg-utils dbus-x11 fonts-dejavu-core fonts-noto-color-emoji firefox-esr \
      git openssh-client procps less nano python3-pip python3-venv nodejs npm ripgrep \
 && rm -rf /var/lib/apt/lists/*

# Dernière version publiée par Google (son service de mise à jour), archive officielle :
# storage.googleapis.com/antigravity-public/antigravity-hub/<version>-<build>/linux-<arm|x64>/
ARG ANTIGRAVITY_VERSION=latest
RUN set -e; \
    case "$(dpkg --print-architecture)" in arm64) p=linux-arm ;; amd64) p=linux-x64 ;; \
      *) echo "Antigravity n'existe que pour arm64 et x86_64 (téléphone 32 bits non pris en charge)"; exit 1 ;; esac; \
    rel="$(curl -fsSL https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/releases \
      | python3 -c 'import json,sys; v=sys.argv[1]; r=json.load(sys.stdin); r=[x for x in r if v in ("latest", x["version"])]; print(r[0]["version"] + "-" + r[0]["execution_id"])' "$ANTIGRAVITY_VERSION")"; \
    echo "Antigravity $rel ($p)"; \
    mkdir -p /opt/antigravity; \
    curl -fSL --retry 3 "https://storage.googleapis.com/antigravity-public/antigravity-hub/$rel/$p/Antigravity.tar.gz" \
      | tar -xz -C /opt/antigravity --strip-components=1; \
    test -x /opt/antigravity/antigravity; \
    echo "$rel" > /opt/antigravity/version; \
    ln -sf /opt/antigravity/antigravity /usr/local/bin/antigravity

# page d'accueil : connexion directe, écran adapté à la fenêtre du navigateur
RUN printf '%s\n' '<!doctype html><meta charset="utf-8"><title>Antigravity</title>' \
      '<meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=1&resize=remote&reconnect=1&show_dot=1">' \
      > /usr/share/novnc/index.html \
 && update-alternatives --set x-www-browser /usr/bin/firefox-esr 2>/dev/null || true
# Firefox sans bac à sable (impossible sans root) pour la connexion Google ouverte par Antigravity
RUN printf '%s\n' '#!/bin/sh' 'export MOZ_DISABLE_CONTENT_SANDBOX=1 MOZ_DISABLE_GMP_SANDBOX=1 MOZ_DISABLE_RDD_SANDBOX=1 MOZ_DISABLE_SOCKET_PROCESS_SANDBOX=1' 'exec /usr/bin/firefox-esr "$@"' \
      > /usr/local/bin/browser && chmod +x /usr/local/bin/browser
ENV BROWSER=/usr/local/bin/browser

COPY start.sh /usr/local/bin/antigravity-desktop
RUN chmod +x /usr/local/bin/antigravity-desktop

WORKDIR /workspace
VOLUME ["/root", "/workspace"]
EXPOSE 6080

LABEL org.opencontainers.image.title="Google Antigravity" \
      org.opencontainers.image.description="Antigravity (application graphique de Google), affiché dans le navigateur" \
      org.opencontainers.image.url="https://antigravity.google"

CMD ["/usr/local/bin/antigravity-desktop"]
