#!/usr/bin/env python3
"""
Récupère PostgreSQL compilé pour Android par le projet Termux (paquet postgresql) et ses
bibliothèques, et en fait une archive que StackDroid extrait dans ses données sur le téléphone.
Termux n'est PAS nécessaire : on réutilise seulement les fichiers compilés.

  python3 scripts/termux-postgres.py <arch termux> <archive de sortie .zip>

Les binaires de Termux contiennent en dur leur préfixe « /data/data/com.termux/files/usr »
(bibliothèques, share/postgresql, extensions, dossier des sockets). Il est remplacé partout par
« /data/data/dev.droidnode/files/ » : même longueur (31 octets), donc remplacement direct dans
les fichiers, et l'arborescence bin/ lib/ share/ est extraite dans files/ de l'app. Le double « / »
qui en résulte (files//lib) est un chemin valide.

L'app cible Android 9 (targetSdk 28) : elle peut exécuter ces binaires depuis ses données.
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
PACKAGES = ['postgresql']
# inutile sur le téléphone : documentation, en-têtes, messages traduits…
SKIP_DIRS = ('share/doc', 'share/man', 'share/info', 'include', 'share/locale', 'lib/pkgconfig',
             'lib/cmake', 'share/bash-completion', 'share/zsh', 'share/fish', 'share/examples')
SKIP_PKGS = {'ca-certificates', 'termux-tools', 'termux-exec', 'termux-keyring', 'dash', 'bash',
             'coreutils', 'command-not-found', 'termux-am', 'termux-am-socket', 'perl'}


def main():
    arch, out = sys.argv[1], os.path.abspath(sys.argv[2])
    pkgs = tn.index(arch)
    todo, seen = list(PACKAGES), set()
    root = tempfile.mkdtemp()
    versions = {}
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
    os.makedirs(os.path.dirname(out), exist_ok=True)
    n_files = n_patched = 0
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for dirpath, dirnames, filenames in os.walk(usr):
            rel_dir = os.path.relpath(dirpath, usr)
            dirnames[:] = [d for d in dirnames if not os.path.join(rel_dir, d).lstrip('./').startswith(SKIP_DIRS)]
            for fn in filenames:
                p = os.path.join(dirpath, fn)
                rel = os.path.relpath(p, usr)
                if rel.startswith(SKIP_DIRS):
                    continue
                if os.path.islink(p):
                    # liens symboliques (libpq.so → libpq.so.5…) : copiés comme fichiers
                    target = os.path.realpath(p)
                    if not os.path.isfile(target):
                        continue
                    data = open(target, 'rb').read()
                else:
                    data = open(p, 'rb').read()
                if OLD in data:
                    data = data.replace(OLD, NEW)
                    n_patched += 1
                info = zipfile.ZipInfo(rel)
                info.compress_type = zipfile.ZIP_DEFLATED
                mode = 0o755 if (rel.startswith('bin/') or data[:4] == b'\x7fELF') else 0o644
                info.external_attr = (stat.S_IFREG | mode) << 16
                z.writestr(info, data)
                n_files += 1
        z.writestr('VERSION', f"{versions.get('postgresql', '?')}\n")
    for must in ('bin/postgres', 'bin/initdb', 'bin/pg_ctl', 'bin/psql'):
        if not os.path.exists(os.path.join(usr, must)):
            raise SystemExit(f'{must} absent du paquet')
    print(f'PostgreSQL {versions.get("postgresql")} ({arch}) : {n_files} fichiers ({n_patched} adaptés), '
          f'{os.path.getsize(out) // 1048576} Mo → {out}')
    shutil.rmtree(root, ignore_errors=True)


if __name__ == '__main__':
    main()
