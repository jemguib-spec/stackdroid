# Chargé au démarrage de chaque programme Python des apps lancées par StackDroid (PYTHONPATH).
# Équivalent de src/preload.js pour Node.js :
#   - note chaque port TCP réellement ouvert (DROIDNODE_PORTS_FILE), pour que l'interface affiche
#     les bonnes adresses et que partages Wi-Fi et tunnels sachent où aller, sans rien régler ;
#   - sur Android (DROIDNODE_COMPAT=1), un port < 1024 (interdit sans root) est déplacé sur
#     port + 8000 : 80 → 8080, 443 → 8443.
# Jamais bloquant : la moindre erreur ici est ignorée.
import os

try:
    import json
    import socket

    _PORTS_FILE = os.environ.get('DROIDNODE_PORTS_FILE')
    _COMPAT = os.environ.get('DROIDNODE_COMPAT') == '1'
    _requested = {}

    def _remap(port):
        if _COMPAT and isinstance(port, int) and 0 < port < 1024:
            return port + 8000
        return port

    def _record(entry):
        if not _PORTS_FILE:
            return
        try:
            try:
                with open(_PORTS_FILE) as f:
                    items = json.load(f)
            except Exception:
                items = []
            items = [p for p in items if p.get('port') != entry['port']]
            items.append(entry)
            with open(_PORTS_FILE, 'w') as f:
                json.dump(items, f)
        except Exception:
            pass

    _bind = socket.socket.bind
    _listen = socket.socket.listen

    def bind(self, address, *args):
        try:
            if self.family in (socket.AF_INET, socket.AF_INET6) and isinstance(address, tuple) and len(address) >= 2:
                port = address[1]
                if isinstance(port, int) and _remap(port) != port:
                    new = (address[0], _remap(port)) + tuple(address[2:])
                    _requested[id(self)] = port
                    import sys
                    sys.stderr.write('[StackDroid] port %d interdit sur Android sans root : utilisation du port %d\n' % (port, _remap(port)))
                    address = new
        except Exception:
            pass
        return _bind(self, address, *args)

    def listen(self, *args):
        result = _listen(self, *args)
        try:
            if self.family in (socket.AF_INET, socket.AF_INET6) and self.type & socket.SOCK_STREAM:
                host, port = self.getsockname()[:2]
                _record({'port': port, 'requested': _requested.pop(id(self), port), 'host': host,
                         'pid': os.getpid(), 'local': host in ('127.0.0.1', '::1')})
        except Exception:
            pass
        return result

    socket.socket.bind = bind
    socket.socket.listen = listen
except Exception:
    pass
