# Google Antigravity (CLI « agy ») pour StackDroid : construit sur le téléphone, sans Docker ni root.
# L'installeur officiel de Google (https://antigravity.google/cli/install.sh) choisit tout seul le
# binaire Linux arm64 (ou x86_64). Le logiciel est téléchargé chez Google à chaque construction :
# « Recréer » le conteneur installe donc la dernière version publiée.
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 TERM=xterm-256color

# outils utiles à l'agent (Git, Python, Node.js, éditeurs…) en plus de ceux exigés par l'installeur
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl bash git tar gzip unzip xz-utils \
      procps less nano vim-tiny openssh-client python3 python3-pip python3-venv nodejs npm ripgrep \
 && rm -rf /var/lib/apt/lists/*

# installé hors de /root (gardé comme volume) : chaque reconstruction prend la nouvelle version,
# la connexion Google et les réglages, eux, restent dans /root
RUN curl -fsSL https://antigravity.google/cli/install.sh -o /tmp/agy-install.sh \
 && HOME=/opt/antigravity bash /tmp/agy-install.sh \
 && rm -f /tmp/agy-install.sh \
 && bin="$(ls -1 /opt/antigravity/.local/bin/agy 2>/dev/null || find /opt/antigravity -type f -name agy -perm -u+x | head -n 1)" \
 && test -n "$bin" \
 && ln -sf "$bin" /usr/local/bin/agy \
 && agy --version

WORKDIR /workspace
VOLUME ["/root", "/workspace"]

LABEL org.opencontainers.image.title="Google Antigravity" \
      org.opencontainers.image.description="Agent de code IA de Google (CLI agy), à utiliser depuis le Terminal" \
      org.opencontainers.image.url="https://antigravity.google"

# image « système » : le conteneur reste prêt, on s'en sert par le Terminal (taper « agy »)
CMD ["bash", "-l"]
