# Bureau graphique Debian de StackDroid : la base commune des apps « bureau » du catalogue (Debian
# bureau, Firefox, LibreOffice, GIMP…). Construit sur le téléphone, sans Docker ni root.
# Contexte de construction : templates/catalog (fichiers communs dans desktop/).
# Arguments de construction (donnés par chaque entrée du catalogue) :
#   PACKAGES  paquets Debian du programme (ex. « gimp »), en plus du bureau
#   ICON      nom(s) de l'icône du programme (ex. « gimp ») : logo de l'app dans StackDroid
FROM debian:bookworm-slim

ARG PACKAGES=""
ARG ICON=""
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8 TZ=Europe/Paris

# bureau virtuel (TigerVNC + Openbox + noVNC), polices, outils de base, puis le programme
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl python3 procps less nano sudo \
      tigervnc-standalone-server tigervnc-tools x11-xserver-utils wmctrl openbox xterm novnc python3-websockify \
      pulseaudio pulseaudio-utils libasound2-plugins xdg-utils xclip dbus-x11 fonts-dejavu-core fonts-noto-color-emoji adwaita-icon-theme \
      $PACKAGES \
 && rm -rf /var/lib/apt/lists/*

# logo de l'app : le plus grand PNG du premier nom d'icône trouvé (ICON peut en donner plusieurs)
RUN for n in $ICON; do \
      icon="$(find /usr/share/icons /usr/share/pixmaps -type f -name "$n.png" 2>/dev/null \
        | awk '{ n = 0; if (match($0, /[0-9]+x[0-9]+/)) n = substr($0, RSTART, RLENGTH) + 0; print n " " $0 }' \
        | sort -n | tail -1 | cut -d' ' -f2-)"; \
      if [ -n "$icon" ]; then mkdir -p /usr/share/pixmaps && cp "$icon" /usr/share/pixmaps/stackdroid-icon.png && echo "Logo : $icon" && break; fi; \
    done; true

COPY desktop/novnc.html /usr/share/novnc/stackdroid.html
RUN sed 's/__SCALE__/2/' /usr/share/novnc/stackdroid.html > /usr/share/novnc/index.html
# Firefox (s'il est installé) sans bac à sable : impossible sans root ; liens recopiés dans les logs
COPY desktop/firefox.js /etc/firefox-esr/stackdroid.js
COPY desktop/browser.sh /usr/local/bin/browser
RUN chmod +x /usr/local/bin/browser \
 && if [ -d /usr/lib/firefox-esr ]; then mkdir -p /usr/lib/firefox-esr/defaults/pref \
      && cp /etc/firefox-esr/stackdroid.js /usr/lib/firefox-esr/defaults/pref/stackdroid.js \
      && (update-alternatives --set x-www-browser /usr/bin/firefox-esr 2>/dev/null || true); fi
ENV BROWSER=/usr/local/bin/browser

# son : haut-parleurs et micro de l'appareil par l'app StackDroid (audio.sh), ALSA renvoyé vers PulseAudio
COPY desktop/audio.sh /usr/local/bin/stackdroid-audio
RUN chmod +x /usr/local/bin/stackdroid-audio \
 && printf 'pcm.!default { type pulse }\nctl.!default { type pulse }\n' > /etc/asound.conf
ENV PULSE_SERVER=unix:/tmp/pulse/native

COPY desktop/desktop.sh /usr/local/bin/stackdroid-desktop
RUN chmod +x /usr/local/bin/stackdroid-desktop && mkdir -p /workspace

WORKDIR /root
VOLUME ["/root", "/workspace"]
EXPOSE 6080

LABEL org.opencontainers.image.title="Bureau Debian (StackDroid)" \
      org.opencontainers.image.description="Bureau graphique Debian, affiché dans l'app StackDroid ou le navigateur"

CMD ["/usr/local/bin/stackdroid-desktop"]
