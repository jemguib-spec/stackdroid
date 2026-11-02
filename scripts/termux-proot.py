#!/usr/bin/env python3
"""
Récupère proot compilé pour Android par le projet Termux (paquet proot) et sa bibliothèque
(libtalloc), pour les conteneurs de StackDroid. Termux n'est PAS nécessaire sur le téléphone.

  python3 scripts/termux-proot.py <arch termux> <archive de sortie .zip>

Comme pour PostgreSQL (voir termux-postgres.py) : le préfixe « /data/data/com.termux/files/usr »
écrit dans les binaires est remplacé par « /data/data/dev.droidnode/files/ » (même longueur), et
l'archive (bin/proot, lib/libtalloc.so.2, libexec/proot/loader…) est extraite dans files/ par l'app.
proot n'a besoin ni de root ni de machine virtuelle : il intercepte les appels système (ptrace)
pour faire croire au programme lancé qu'il tourne dans le système de fichiers d'une image.
"""
import importlib.util
import os
import shutil
import stat
import sys
import tempfile
import zipfile

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('termux_node', os.path.join(here, 'termux-node.py'))
tn = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tn)

OLD = b'/data/data/com.termux/files/usr'
NEW = b'/data/data/dev.droidnode/files/'
assert len(OLD) == len(NEW)
# termux-exec (LD_PRELOAD propre à Termux) et les outils de base ne servent pas ici
SKIP_PKGS = {'termux-exec', 'termux-tools', 'termux-keyring', 'termux-am', 'termux-am-socket', 'bash', 'dash',
             'coreutils', 'command-not-found', 'ca-certificates'}
KEEP = ('bin/proot', 'lib/', 'libexec/proot/')


def main():
    arch, out = sys.argv[1], os.path.abspath(sys.argv[2])
    pkgs = tn.index(arch)
    todo, seen, versions = ['proot'], set(), {}
    root = tempfile.mkdtemp()
    while todo:
        name = todo.pop()
        if name in seen or name in SKIP_PKGS or name not in pkgs:
            continue
        seen.add(name)
        f = pkgs[name]
        versions[name] = f.get('Version')
        print(f'  {name} {f.get("Version")}')
        tn.extract_deb(tn.fetch(f'{tn.REPO}/{f["Filename"]}'), root)
        todo.extend(tn.deps(f))
    usr = os.path.join(root, OLD.decode().lstrip('/'))
    if not os.path.isfile(os.path.join(usr, 'bin/proot')):
        raise SystemExit('bin/proot absent du paquet')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    n = 0
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for dirpath, _, filenames in os.walk(usr):
            for fn in filenames:
                p = os.path.join(dirpath, fn)
                rel = os.path.relpath(p, usr)
                if not rel.startswith(KEEP) or rel.startswith(('lib/pkgconfig', 'lib/cmake')) or rel.endswith(('.a', '.h')):
                    continue
                target = os.path.realpath(p)
                if not os.path.isfile(target):
                    continue
                data = open(target, 'rb').read().replace(OLD, NEW)
                info = zipfile.ZipInfo(rel)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = (stat.S_IFREG | 0o755) << 16
                z.writestr(info, data)
                n += 1
                print(f'    {rel}')
        z.writestr('PROOT_VERSION', f"{versions.get('proot', '?')}\n")
    print(f'proot {versions.get("proot")} ({arch}) : {n} fichiers, {os.path.getsize(out) // 1024} Ko → {out}')
    shutil.rmtree(root, ignore_errors=True)


if __name__ == '__main__':
    main()
