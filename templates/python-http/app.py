"""Serveur web minimal en Python (bibliothèque standard uniquement).

Modifiez-le depuis l'onglet Fichiers ou le Terminal, ou poussez votre code sur Git.
StackDroid donne le port dans la variable PORT et détecte tout seul le port ouvert.
"""
import json
import os
import platform
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "8000"))


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body, kind="text/html; charset=utf-8"):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, json.dumps({"ok": True}), "application/json")
        if self.path == "/api/info":
            return self._send(200, json.dumps({"python": platform.python_version(), "heure": datetime.now().isoformat()}), "application/json")
        self._send(200, f"""<!doctype html><meta charset="utf-8"><title>Serveur Python</title>
<body style="font-family:system-ui;max-width:40rem;margin:3rem auto;padding:0 1rem">
<h1>Ça marche 🐍</h1><p>Python {platform.python_version()} sur StackDroid, port {PORT}.</p>
<p>Essayez <a href="/api/info">/api/info</a>.</p></body>""")

    def log_message(self, fmt, *args):
        print("%s %s" % (self.address_string(), fmt % args), flush=True)


if __name__ == "__main__":
    print(f"Serveur prêt sur http://127.0.0.1:{PORT}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
