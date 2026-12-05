'use strict';
// Serveur de fichiers statiques sans dépendance, utilisé quand une app n'a pas de quoi se lancer elle-même :
// site construit (npm run build → dist/, build/, out/) sans script start, ou simple dossier HTML.
// Écoute sur PORT (8080 par défaut), sur toutes les interfaces, et renvoie index.html pour les routes
// d'une application monopage (/admin, /docs/42…).
const http = require('http');
const fs = require('fs');
const path = require('path');

const CANDIDATES = ['dist', 'build', 'out', 'public', 'www', '.'];
const base = process.cwd();
const pick = () => CANDIDATES.map((d) => path.resolve(base, d)).find((d) => fs.existsSync(path.join(d, 'index.html')));
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.wasm': 'application/wasm', '.map': 'application/json', '.webmanifest': 'application/manifest+json', '.xml': 'application/xml',
};

const root = pick();
if (!root) {
  console.error(`[StackDroid] Rien à lancer : pas de script « start » et aucun index.html dans ${CANDIDATES.filter((d) => d !== '.').join('/, ')}/ ni à la racine.`);
  console.error('[StackDroid] Ajoutez un script "start" au package.json, ou réglez la commande de lancement (Réglages).');
  process.exit(1);
}

const send = (res, file, status = 200) => fs.readFile(file, (err, data) => {
  if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Page introuvable'); }
  res.writeHead(status, { 'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream' });
  return res.end(data);
});

const port = Number(process.env.PORT) || 8080;
http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (_) { res.writeHead(400); return res.end(); }
  const file = path.join(root, path.normalize(p));
  if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (!err && st.isFile()) return send(res, file);
    if (!err && st.isDirectory() && fs.existsSync(path.join(file, 'index.html'))) return send(res, path.join(file, 'index.html'));
    // route d'une application monopage (pas d'extension) : sa page d'entrée ; sinon vraie 404
    return path.extname(p) ? send(res, path.join(file, '__absent__')) : send(res, path.join(root, 'index.html'));
  });
}).listen(port, () => console.log(`[StackDroid] Site statique prêt : ${path.relative(base, root) || '.'}/ sur http://localhost:${port}`));
