#!/usr/bin/env python3
"""
Installe des paquets Termux SUR LE TÉLÉPHONE, à la demande (Rust, Go, PHP, Ruby, Java, C/C++…),
dans l'espace de StackDroid : Termux n'est PAS nécessaire. Lancé par src/toolchains.js.

  python3 termux_install.py --prefix DIR --arch ARCH --state FICHIER.json [--repo URL] paquet…

- index du dépôt Termux pour l'architecture, dépendances résolues (déjà installées : sautées) ;
- chaque .deb est téléchargé, son data.tar.xz extrait dans DIR (ex. files/ de l'app) ;
- le préfixe « /data/data/com.termux/files/usr » écrit dans les binaires, scripts et liens est
  remplacé par --new-prefix (même longueur : « /data/data/dev.droidnode/files/ ») ;
- un fichier déjà présent (livré avec l'APK : Python, PostgreSQL…) n'est pas remplacé ;
- l'état (paquets, versions, fichiers) est gardé dans --state pour la désinstallation.
"""
import argparse
import io
import json
import os
import sys
import tarfile
import time
import urllib.request

OLD = b'/data/data/com.termux/files/usr'
SKIP = {'termux-tools', 'termux-exec', 'termux-keyring', 'termux-am', 'termux-am-socket', 'dash', 'bash',
        'coreutils', 'command-not-found', 'termux-licenses', 'termux-core', 'termux-auth'}
# déjà livrés avec l'APK ou inutiles ici
SKIP_DIRS = ('share/doc/', 'share/man/', 'share/info/', 'share/locale/', 'share/bash-completion/',
             'share/zsh/', 'share/fish/', 'share/examples/')


def say(msg):
    print(msg, flush=True)


def fetch(url, what=None):
    for i in range(5):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'StackDroid'})
            with urllib.request.urlopen(req, timeout=120) as r:
                total = int(r.headers.get('Content-Length') or 0)
                buf = io.BytesIO(); got = 0; last = 0
                while True:
                    chunk = r.read(1 << 20)
                    if not chunk:
                        break
                    buf.write(chunk); got += len(chunk)
                    if what and total and got - last > 8 << 20:
                        last = got
                        say(f'    {what} : {got >> 20}/{total >> 20} Mo')
                return buf.getvalue()
        except Exception as e:
            if i == 4 or (hasattr(e, 'code') and getattr(e, 'code', 500) < 500):
                raise
            say(f'    nouvel essai ({e})')
            time.sleep(2 ** i)


def index(repo, arch):
    text = fetch(f'{repo}/dists/stable/main/binary-{arch}/Packages').decode()
    pkgs = {}
    for block in text.split('\n\n'):
        f = {}
        for line in block.splitlines():
            if ':' in line and not line.startswith(' '):
                k, v = line.split(':', 1)
                f[k] = v.strip()
        if 'Package' in f:
            pkgs.setdefault(f['Package'], f)
            for p in (f.get('Provides') or '').split(','):
                p = p.split('(')[0].strip()
                if p:
                    pkgs.setdefault(p, f)
    return pkgs


def deps(f):
    out = []
    for d in filter(None, (x.strip() for x in (f.get('Depends', '') + ',' + f.get('Pre-Depends', '')).split(','))):
        out.append(d.split('|')[0].split('(')[0].strip())
    return [d for d in out if d]


def ar_members(data):
    """Membres d'une archive ar (.deb)."""
    if data[:8] != b'!<arch>\n':
        raise ValueError('archive .deb invalide')
    pos = 8
    while pos + 60 <= len(data):
        h = data[pos:pos + 60]
        name = h[:16].decode().strip().rstrip('/')
        size = int(h[48:58].decode().strip())
        yield name, data[pos + 60:pos + 60 + size]
        pos += 60 + size + (size & 1)


def patch(b, new):
    return b.replace(OLD, new) if new and OLD in b else b


def extract(deb, prefix, new, installed_files):
    data_tar = None
    for name, body in ar_members(deb):
        if name.startswith('data.tar'):
            data_tar = (name, body)
    if not data_tar:
        raise ValueError('data.tar absent du .deb')
    files = []
    usr = OLD.decode().lstrip('/') + '/'
    with tarfile.open(fileobj=io.BytesIO(data_tar[1]), mode='r:*') as t:
        for m in t.getmembers():
            name = m.name.lstrip('./')
            if not name.startswith(usr):
                continue
            rel = name[len(usr):]
            if not rel or rel.startswith(SKIP_DIRS):
                continue
            dest = os.path.join(prefix, rel)
            if not os.path.realpath(dest).startswith(os.path.realpath(prefix) + os.sep) and os.path.realpath(dest) != os.path.realpath(prefix):
                continue  # chemin hors du préfixe : ignoré
            if m.isdir():
                os.makedirs(dest, exist_ok=True)
                continue
            if os.path.lexists(dest):
                # fourni par l'APK (Python, PostgreSQL…) ou par un autre paquet : on garde l'existant
                if rel not in installed_files:
                    continue
                os.remove(dest)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            if m.issym():
                target = patch(m.linkname.encode(), new).decode()
                os.symlink(target, dest)
            elif m.islnk():
                src = os.path.join(prefix, m.linkname.lstrip('./')[len(usr):])
                if os.path.exists(src):
                    with open(src, 'rb') as a, open(dest, 'wb') as b:
                        b.write(a.read())
                    os.chmod(dest, os.stat(src).st_mode & 0o777)
                else:
                    continue
            elif m.isfile():
                body = t.extractfile(m).read()
                with open(dest, 'wb') as fh:
                    fh.write(patch(body, new))
                os.chmod(dest, (m.mode & 0o777) | 0o600)
            else:
                continue
            files.append(rel)
    return files


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--prefix', required=True)
    ap.add_argument('--arch', required=True)
    ap.add_argument('--state', required=True)
    ap.add_argument('--repo', default='https://packages.termux.dev/apt/termux-main')
    ap.add_argument('--new-prefix', default='/data/data/dev.droidnode/files/')
    ap.add_argument('packages', nargs='+')
    a = ap.parse_args()
    new = a.new_prefix.encode()
    if len(new) != len(OLD):
        say(f'(préfixe non réécrit : « {a.new_prefix} » ne fait pas {len(OLD)} octets)')
        new = None
    prefix = os.path.abspath(a.prefix)
    os.makedirs(prefix, exist_ok=True)
    try:
        state = json.load(open(a.state))
    except Exception:
        state = {'packages': {}}

    say(f'Index des paquets ({a.arch})…')
    pkgs = index(a.repo, a.arch)
    # « ?paquet » : facultatif (installé s'il existe dans le dépôt)
    wanted = []
    for p in a.packages:
        opt = p.startswith('?'); p = p.lstrip('?')
        if p not in pkgs:
            if opt:
                say(f'(paquet facultatif absent du dépôt : {p})')
                continue
            raise SystemExit(f'paquet introuvable : {p}')
        wanted.append(p)
    todo, order, seen = list(wanted), [], set()
    while todo:
        name = todo.pop(0)
        f = pkgs.get(name)
        if not f or name in SKIP:
            continue
        real = f['Package']
        if real in seen:
            continue
        seen.add(real)
        cur = state['packages'].get(real)
        if cur and cur.get('version') == f.get('Version'):
            continue
        order.append(real)
        todo.extend(deps(f))
    if not order:
        say('Déjà installé.')
        return
    total = sum(int(pkgs[p].get('Size') or 0) for p in order)
    say(f'{len(order)} paquet(s) à installer ({total >> 20} Mo à télécharger) : {", ".join(order)}')

    # liens /bin/sh et /bin/env attendus par les scripts (#!…/bin/sh) : ceux d'Android
    for tool, targets in (('sh', ('/system/bin/sh', '/bin/sh')), ('env', ('/system/bin/env', '/usr/bin/env'))):
        p = os.path.join(prefix, 'bin', tool)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        target = next((t for t in targets if os.path.exists(t)), None)
        if not os.path.lexists(p) and target:
            os.symlink(target, p)
    for d in ('tmp', 'etc'):
        os.makedirs(os.path.join(prefix, d), exist_ok=True)

    for i, name in enumerate(order, 1):
        f = pkgs[name]
        say(f'[{i}/{len(order)}] {name} {f.get("Version")} ({int(f.get("Size") or 0) >> 10} ko)')
        deb = fetch(f'{a.repo}/{f["Filename"]}', what=name)
        prev = set((state['packages'].get(name) or {}).get('files') or [])
        files = extract(deb, prefix, new, prev)
        state['packages'][name] = {'version': f.get('Version'), 'files': files, 'at': time.strftime('%Y-%m-%dT%H:%M:%S')}
        with open(a.state + '.tmp', 'w') as fh:
            json.dump(state, fh)
        os.replace(a.state + '.tmp', a.state)
    say('Installation terminée.')


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        print(f'ÉCHEC : {e}', file=sys.stderr, flush=True)
        sys.exit(1)
