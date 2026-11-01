#!/usr/bin/env python3
"""
Récupère cloudflared compilé pour Android par le projet Termux (paquet cloudflared) pour l'accès
depuis Internet (tunnels Cloudflare « rapides », sans compte). Termux n'est PAS nécessaire.

  python3 scripts/termux-cloudflared.py <arch termux> <fichier de sortie libcloudflared.so>

Le binaire (Go, sans bibliothèque partagée) est livré comme « bibliothèque native » de l'APK : c'est
le dossier où Android autorise l'exécution. Ses chemins Termux (« /data/data/com.termux/files/usr »,
ex. etc/resolv.conf pour le DNS) sont remplacés par « /data/data/dev.droidnode/files/ » (même longueur) :
l'app y écrit resolv.conf et les certificats racine (voir NodeRuntime.kt).
"""
import importlib.util
import os
import sys
import tempfile

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('termux_node', os.path.join(here, 'termux-node.py'))
tn = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tn)

OLD = b'/data/data/com.termux/files/usr'
NEW = b'/data/data/dev.droidnode/files/'
assert len(OLD) == len(NEW)


def main():
    arch, out = sys.argv[1], os.path.abspath(sys.argv[2])
    pkgs = tn.index(arch)
    f = pkgs.get('cloudflared')
    if not f:
        raise SystemExit('paquet cloudflared absent du dépôt Termux')
    with tempfile.TemporaryDirectory() as root:
        tn.extract_deb(tn.fetch(f'{tn.REPO}/{f["Filename"]}'), root)
        binary = os.path.join(root, OLD.decode().lstrip('/'), 'bin', 'cloudflared')
        if not os.path.isfile(binary):
            raise SystemExit('bin/cloudflared absent du paquet')
        data = open(binary, 'rb').read()
        n = data.count(OLD)
        data = data.replace(OLD, NEW)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out, 'wb') as fh:
            fh.write(data)
        os.chmod(out, 0o755)
    print(f'cloudflared {f.get("Version")} ({arch}) : {len(data) // 1048576} Mo, {n} chemin(s) adapté(s) → {out}')


if __name__ == '__main__':
    main()
