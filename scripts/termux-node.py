#!/usr/bin/env python3
"""
Récupère le Node.js compilé pour Android par le projet Termux (paquet nodejs-lts) et ses
bibliothèques, puis les rend embarquables dans l'APK de StackDroid (Termux n'est PAS nécessaire
sur le téléphone : on réutilise seulement les fichiers compilés).

  python3 scripts/termux-node.py <arch termux> <dossier de sortie>
  arch : aarch64 | arm | x86_64

Sortie :
  <sortie>/libnodeexe.so    l'exécutable node
  <sortie>/lib*.so          ses bibliothèques
  <sortie>/cacert.pem       certificats racine (paquet ca-certificates)
  <sortie>/VERSION          version de Node.js

Android n'installe que des fichiers nommés lib*.so dans le dossier des bibliothèques natives :
« libz.so.1 » devient « libz_1.so ». Le nouveau nom a exactement la même longueur, ce qui
permet de le remplacer directement dans les fichiers ELF (DT_NEEDED, DT_SONAME) sans les
restructurer.
"""
import io
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

REPO = os.environ.get('TERMUX_REPO', 'https://packages.termux.dev/apt/termux-main')
PACKAGE = os.environ.get('TERMUX_NODE_PACKAGE', 'nodejs-lts')
PREFIX = b'/data/data/com.termux/files/usr'
# fournies par Android lui-même
SYSTEM_LIBS = {'libc.so', 'libm.so', 'libdl.so', 'liblog.so', 'libandroid.so', 'libz.so'}


def fetch(url):
    for i in range(5):
        try:
            with urllib.request.urlopen(url, timeout=120) as r:
                return r.read()
        except Exception as e:  # réseau capricieux en CI
            if i == 4 or (isinstance(e, urllib.error.HTTPError) and e.code < 500):
                raise
            print(f'  nouvel essai ({e})', file=sys.stderr)
            time.sleep(2 ** i)


def index(arch):
    pkgs = {}
    # les paquets « all » (ca-certificates…) figurent dans l'index de chaque architecture
    for a in (arch,):
        text = fetch(f'{REPO}/dists/stable/main/binary-{a}/Packages').decode()
        for block in text.split('\n\n'):
            f = {}
            for line in block.splitlines():
                if ':' in line and not line.startswith(' '):
                    k, v = line.split(':', 1)
                    f[k] = v.strip()
            if 'Package' in f:
                pkgs.setdefault(f['Package'], f)
    return pkgs


def deps(f):
    out = []
    for d in filter(None, (x.strip() for x in f.get('Depends', '').split(','))):
        out.append(d.split('|')[0].split('(')[0].strip())
    return out


def extract_deb(data, dest):
    # .deb = archive ar contenant data.tar.*
    with tempfile.TemporaryDirectory() as t:
        p = os.path.join(t, 'p.deb')
        open(p, 'wb').write(data)
        subprocess.run(['dpkg-deb', '-x', p, dest], check=True)


def is_elf(path):
    with open(path, 'rb') as fh:
        return fh.read(4) == b'\x7fELF'


def new_name(soname):
    """libz.so.1 → libz_1.so (même longueur) ; un nom déjà en lib*.so ne change pas."""
    if re.fullmatch(r'lib.*\.so', soname):
        return soname
    m = re.fullmatch(r'(lib.*)\.so\.([0-9.]+)', soname)
    if not m:
        raise SystemExit(f'nom de bibliothèque inattendu : {soname}')
    n = f"{m.group(1)}_{m.group(2).replace('.', '_')}.so"
    assert len(n) == len(soname)
    return n


def needed(path):
    out = subprocess.run(['readelf', '-dW', path], check=True, capture_output=True, text=True).stdout
    return re.findall(r'\(NEEDED\)\s+Shared library: \[([^\]]+)\]', out)


def replace_cstr(data, old, new):
    """Remplace une chaîne C entière (précédée et suivie d'un octet nul)."""
    assert len(old) == len(new)
    return data.replace(b'\0' + old + b'\0', b'\0' + new + b'\0')


def main():
    arch, out = sys.argv[1], os.path.abspath(sys.argv[2])
    pkgs = index(arch)
    if PACKAGE not in pkgs:
        raise SystemExit(f'paquet {PACKAGE} introuvable pour {arch}')
    todo, seen = [PACKAGE, 'ca-certificates'], set()
    root = tempfile.mkdtemp()
    while todo:
        name = todo.pop()
        if name in seen or name not in pkgs:
            continue
        seen.add(name)
        f = pkgs[name]
        print(f'  {name} {f.get("Version")}')
        extract_deb(fetch(f'{REPO}/{f["Filename"]}'), root)
        todo.extend(deps(f))

    usr = os.path.join(root, PREFIX.decode().lstrip('/'))
    libdir = os.path.join(usr, 'lib')
    # soname → fichier réel
    libs = {}
    for fn in os.listdir(libdir):
        p = os.path.join(libdir, fn)
        if fn.endswith('.so') or '.so.' in fn:
            if os.path.isfile(p) and is_elf(os.path.realpath(p)):
                libs[fn] = os.path.realpath(p)

    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(out)
    # parcours des dépendances à partir de node
    node = os.path.join(usr, 'bin', 'node')
    files = {'libnodeexe.so': node}
    queue, done = [node], set()
    renames = {}
    while queue:
        p = queue.pop()
        if p in done:
            continue
        done.add(p)
        for so in needed(p):
            if so not in libs:
                if so in SYSTEM_LIBS:
                    continue
                raise SystemExit(f'bibliothèque manquante : {so} (requise par {os.path.basename(p)})')
            n = new_name(so)
            renames[so] = n
            files[n] = libs[so]
            queue.append(libs[so])

    for dest, src in files.items():
        data = open(src, 'rb').read()
        for old, new in renames.items():
            if old != new:
                data = replace_cstr(data, old.encode(), new.encode())
        if dest == 'libnodeexe.so':
            data = patch_node(data)
        with open(os.path.join(out, dest), 'wb') as fh:
            fh.write(data)
        os.chmod(os.path.join(out, dest), 0o755)
        print(f'  → {dest} ({len(data) // 1024} Kio)')

    # vérification : chaque bibliothèque requise est présente sous son nouveau nom
    present = set(os.listdir(out))
    for fn in sorted(present):
        for so in needed(os.path.join(out, fn)):
            if so not in present and so not in SYSTEM_LIBS:
                raise SystemExit(f'{fn} requiert {so}, absent après renommage')

    shutil.copy(os.path.join(usr, 'etc', 'tls', 'cert.pem'), os.path.join(out, 'cacert.pem'))
    v = pkgs[PACKAGE]['Version'].split('-')[0]
    open(os.path.join(out, 'VERSION'), 'w').write(v + '\n')
    print(f'Node.js {v} ({arch}) prêt dans {out}')


def patch_node(data):
    """
    Le Node.js de Termux lance les commandes « shell » (child_process.exec, spawn {shell:true})
    avec $PREFIX/bin/sh, qui n'existe pas hors de Termux : on le remplace par /system/bin/sh,
    complété d'espaces après le guillemet fermant pour garder la même longueur.
    """
    sh = PREFIX + b'/bin/sh'
    n = 0
    for q in (b"'", b'"'):
        old = q + sh + q
        new = q + b'/system/bin/sh' + q
        new += b' ' * (len(old) - len(new))
        n += data.count(old)
        data = data.replace(old, new)
    print(f'  chemin du shell remplacé ({n} occurrence(s))')
    return data


if __name__ == '__main__':
    main()
