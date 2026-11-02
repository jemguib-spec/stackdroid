#!/usr/bin/env python3
"""
Récupère Python compilé pour Android par le projet Termux (paquets python et python-pip) et ses
bibliothèques, pour lancer des apps Python SANS conteneur. Termux n'est PAS nécessaire.

  python3 scripts/termux-python.py <arch termux> <archive de sortie .zip>

Comme pour PostgreSQL (voir termux-postgres.py) : le préfixe « /data/data/com.termux/files/usr »
écrit dans les binaires, les scripts (#!…/bin/python3) et la configuration de Python est remplacé
par « /data/data/dev.droidnode/files/ » (même longueur), et l'archive (bin/python3, lib/python3.X,
lib/libpython…) est extraite dans files/ par l'app au premier lancement.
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
# python-ensurepip-wheels : pip pour « python -m venv » (ensurepip), séparé de python chez Termux
PACKAGES = ['python', 'python-pip', 'python-ensurepip-wheels']
SKIP_PKGS = {'ca-certificates', 'termux-tools', 'termux-exec', 'termux-keyring', 'dash', 'bash', 'coreutils',
             'command-not-found', 'termux-am', 'termux-am-socket', 'clang', 'make', 'pkg-config', 'ndk-sysroot',
             'binutils', 'binutils-bin', 'binutils-libs', 'libllvm', 'lld', 'llvm', 'tk', 'tcl', 'libx11', 'libxft'}
# inutile sur le téléphone : documentation, en-têtes, tests de Python, interface graphique Tk, cache compilé
SKIP_DIRS = ('share/doc', 'share/man', 'share/info', 'include', 'share/locale', 'lib/pkgconfig', 'lib/cmake',
             'share/bash-completion', 'share/zsh', 'share/fish', 'share/examples')
SKIP_PARTS = ('/test/', '/tests/', '/idlelib/', '/tkinter/', '/turtledemo/', '/__pycache__/', '/lib2to3/tests/')


def main():
    arch, out = sys.argv[1], os.path.abspath(sys.argv[2])
    pkgs = tn.index(arch)
    todo, seen, versions = list(PACKAGES), set(), {}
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
    if not os.path.exists(os.path.join(usr, 'bin/python3')):
        raise SystemExit('bin/python3 absent du paquet')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    n = patched = 0
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for dirpath, dirnames, filenames in os.walk(usr):
            rel_dir = os.path.relpath(dirpath, usr)
            dirnames[:] = [d for d in dirnames if not os.path.join(rel_dir, d).lstrip('./').startswith(SKIP_DIRS)]
            for fn in filenames:
                p = os.path.join(dirpath, fn)
                rel = os.path.relpath(p, usr)
                if rel.startswith(SKIP_DIRS) or any(x in '/' + rel for x in SKIP_PARTS) or rel.endswith(('.pyc', '.a')):
                    continue
                target = os.path.realpath(p)
                if not os.path.isfile(target):
                    continue
                data = open(target, 'rb').read()
                if OLD in data:
                    data = data.replace(OLD, NEW)
                    patched += 1
                info = zipfile.ZipInfo(rel)
                info.compress_type = zipfile.ZIP_DEFLATED
                mode = 0o755 if (rel.startswith('bin/') or data[:4] == b'\x7fELF') else 0o644
                info.external_attr = (stat.S_IFREG | mode) << 16
                z.writestr(info, data)
                n += 1
        z.writestr('PYTHON_VERSION', f"{versions.get('python', '?')}\n")
    print(f'Python {versions.get("python")} ({arch}) : {n} fichiers ({patched} adaptés), '
          f'{os.path.getsize(out) // 1048576} Mo → {out}')
    shutil.rmtree(root, ignore_errors=True)


if __name__ == '__main__':
    main()
