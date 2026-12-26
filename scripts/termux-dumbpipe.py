#!/usr/bin/env python3
"""
Récupère dumbpipe (iroh, MIT / Apache 2.0) compilé pour Android par le projet Termux, pour la liaison
chiffrée entre deux appareils StackDroid (src/link.js). Termux n'est PAS nécessaire.

  python3 scripts/termux-dumbpipe.py <arch termux> <fichier de sortie libdumbpipe.so>

Même préparation que cloudflared : un seul exécutable, dont les chemins Termux sont adaptés.
"""
import importlib.util
import os

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('termux_cloudflared', os.path.join(here, 'termux-cloudflared.py'))
tc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tc)
tc.PKG = 'dumbpipe'

if __name__ == '__main__':
    tc.main()
