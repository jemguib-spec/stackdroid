# Google Antigravity, l'application graphique (pas seulement la CLI), pour StackDroid.
# Construit sur le téléphone, sans Docker ni root. L'archive officielle de Google pour Linux arm64
# (ou x86_64) est téléchargée à chaque construction : « Recréer » installe donc la dernière version.
# Antigravity est affiché dans l'app StackDroid (bureau VNC natif), ou dans le navigateur par noVNC.
# Contexte de construction : templates/catalog (bureau commun dans desktop/, comme les autres apps
# « bureau » du catalogue).
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=Europe/Paris

# bureau virtuel (TigerVNC + Openbox + noVNC), bibliothèques d'Electron, navigateur (connexion
# Google, aperçus), outils de développement utiles à l'agent
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl python3 tar gzip \
      tigervnc-standalone-server tigervnc-tools x11-xserver-utils wmctrl openbox pulseaudio pulseaudio-utils libasound2-plugins novnc python3-websockify \
      libgtk-3-0 libnss3 libatk-bridge2.0-0 libgbm1 libasound2 libxss1 libsecret-1-0 libxkbfile1 \
      libdrm2 libxshmfence1 libxkbcommon0 libx11-xcb1 libxcomposite1 libxdamage1 libxrandr2 libcups2 \
      xdg-utils xclip dbus-x11 fonts-dejavu-core fonts-noto-color-emoji firefox-esr \
      git openssh-client procps less nano python3-pip python3-venv nodejs npm ripgrep \
 && rm -rf /var/lib/apt/lists/*

# Dernière version publiée par Google (son service de mise à jour), archive officielle :
# storage.googleapis.com/antigravity-public/antigravity-hub/<version>-<build>/linux-<arm|x64>/
# Le programme s'appelait « antigravity », puis « antigravity-app » (2.43.1) : les deux noms sont acceptés,
# et /usr/local/bin/antigravity (lancé par app.sh) mène au bon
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
    bin=""; for b in antigravity antigravity-app; do \
      if [ -f "/opt/antigravity/$b" ] && [ -x "/opt/antigravity/$b" ]; then bin="/opt/antigravity/$b"; break; fi; done; \
    if [ -z "$bin" ]; then echo "Programme Antigravity introuvable dans l'archive $rel (téléchargement incomplet, ou fichier renommé par Google). Contenu :"; ls -l /opt/antigravity; exit 1; fi; \
    echo "Programme : $bin"; \
    echo "$rel" > /opt/antigravity/version; \
    icon="$(find /opt/antigravity/resources -maxdepth 4 -type f -name '*.png' \( -path '*/linux/*' -o -name 'antigravity.png' -o -name 'code.png' \) 2>/dev/null | head -1)"; \
    mkdir -p /usr/share/pixmaps; \
    if [ -n "$icon" ]; then cp "$icon" /usr/share/pixmaps/stackdroid-icon.png; echo "Logo : $icon"; fi; \
    ln -sf "$bin" /usr/local/bin/antigravity

# bureau commun (desktop/) : page noVNC, Firefox sans bac à sable (impossible sans root) pour la
# connexion Google ouverte par Antigravity ; le lien est aussi donné dans les logs de l'app
COPY desktop/novnc.html /usr/share/novnc/stackdroid.html
RUN sed 's/__SCALE__/2/' /usr/share/novnc/stackdroid.html > /usr/share/novnc/index.html \
 && (update-alternatives --set x-www-browser /usr/bin/firefox-esr 2>/dev/null || true)
COPY desktop/firefox.js /usr/lib/firefox-esr/defaults/pref/stackdroid.js
COPY desktop/browser.sh /usr/local/bin/browser
RUN chmod +x /usr/local/bin/browser \
 && mkdir -p /etc/firefox-esr && cp /usr/lib/firefox-esr/defaults/pref/stackdroid.js /etc/firefox-esr/stackdroid.js
ENV BROWSER=/usr/local/bin/browser

# Pas de vrai Docker possible sans root sur Android : « docker run … ghcr.io/github/github-mcp-server »
# (serveur MCP GitHub d'Antigravity) lance le même programme installé ici (docker.sh)
RUN set -e; \
    case "$(dpkg --print-architecture)" in arm64) a=arm64 ;; amd64) a=x86_64 ;; *) a="" ;; esac; \
    if [ -n "$a" ] && curl -fsSL --retry 3 "https://github.com/github/github-mcp-server/releases/latest/download/github-mcp-server_Linux_$a.tar.gz" \
         | tar -xz -C /usr/local/bin github-mcp-server; then \
      chmod +x /usr/local/bin/github-mcp-server; \
    else echo "github-mcp-server non installé (téléchargement impossible)"; fi
# son : haut-parleurs et micro de l'appareil par l'app StackDroid (desktop/audio.sh), ALSA renvoyé vers PulseAudio
COPY desktop/audio.sh /usr/local/bin/stackdroid-audio
RUN chmod +x /usr/local/bin/stackdroid-audio \
 && printf 'pcm.!default { type pulse }\nctl.!default { type pulse }\n' > /etc/asound.conf
ENV PULSE_SERVER=unix:/tmp/pulse/native
COPY antigravity/docker.sh /usr/local/bin/docker
RUN chmod +x /usr/local/bin/docker

# bureau commun, Antigravity en plein écran (relancé s'il est fermé)
COPY desktop/desktop.sh /usr/local/bin/stackdroid-desktop
RUN chmod +x /usr/local/bin/stackdroid-desktop
COPY antigravity/app.sh /usr/local/bin/antigravity-app
RUN chmod +x /usr/local/bin/antigravity-app
ENV DESKTOP_APP=/usr/local/bin/antigravity-app DESKTOP_WINDOW=antigravity DESKTOP_TAG=antigravity

WORKDIR /workspace
VOLUME ["/root", "/workspace"]
EXPOSE 6080

LABEL org.opencontainers.image.title="Google Antigravity" \
      org.opencontainers.image.description="Antigravity (application graphique de Google), affiché dans le navigateur" \
      org.opencontainers.image.url="https://antigravity.google"

CMD ["/usr/local/bin/stackdroid-desktop"]
