#!/bin/bash
# Son du bureau pour StackDroid : haut-parleurs et micro de l'appareil, à travers le visualiseur de
# l'app (pas de carte son dans un conteneur Android). PulseAudio tourne avec deux périphériques
# virtuels, reliés à deux ports TCP locaux que l'app StackDroid ouvre :
#   AUDIO_PORT      (4713) : sortie, PCM s16le 48 kHz stéréo lu par l'app → haut-parleurs
#   AUDIO_PORT + 1  (4714) : micro, PCM s16le 48 kHz mono envoyé par l'app → source « mic »
# Les programmes du bureau trouvent PulseAudio par PULSE_SERVER (unix:/tmp/pulse/native), les
# programmes ALSA par /etc/asound.conf (greffon pulse).
set -u
P="${AUDIO_PORT:-4713}"
M=$((P + 1))
D=/tmp/pulse
mkdir -p "$D" && chmod 700 "$D"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-root}" PULSE_RUNTIME_PATH="$D" HOME="${HOME:-/root}"
rm -f "$D/native" "$D/pid"

cat > "$D/default.pa" <<EOF
load-module module-native-protocol-unix socket=$D/native auth-anonymous=1
load-module module-null-sink sink_name=speaker rate=48000 channels=2 sink_properties=device.description=Haut-parleurs
load-module module-null-sink sink_name=micsink rate=48000 channels=1 sink_properties=device.description=Micro-entree
load-module module-remap-source master=micsink.monitor source_name=mic source_properties=device.description=Micro
set-default-sink speaker
set-default-source mic
load-module module-simple-protocol-tcp listen=127.0.0.1 port=$P source=speaker.monitor record=true playback=false rate=48000 channels=2 format=s16le
load-module module-simple-protocol-tcp listen=127.0.0.1 port=$M sink=micsink playback=true record=false rate=48000 channels=1 format=s16le
EOF

echo "[audio] Son : sortie sur le port $P, micro sur le port $M"
# relancé s'il s'arrête : le son ne doit pas disparaître pour de bon
while true; do
  pulseaudio -n -F "$D/default.pa" --daemonize=no --exit-idle-time=-1 --disallow-exit \
    --use-pid-file=no --log-target=stderr --log-level=error >>/tmp/pulseaudio.log 2>&1
  echo "[audio] PulseAudio arrêté : relance dans 3 s (voir /tmp/pulseaudio.log)"
  sleep 3
done
