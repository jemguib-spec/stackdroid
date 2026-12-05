'use strict';
// Chargé dans chaque processus Node.js des apps lancées par StackDroid (NODE_OPTIONS=--require).
//
// 1. Ports : note chaque port réellement ouvert par l'app (DROIDNODE_PORTS_FILE) pour que l'interface
//    affiche les bonnes adresses sans rien régler. Sur Android (DROIDNODE_COMPAT=1), un port < 1024
//    (interdit sans root) est déplacé sur port + 8000 : 80 → 8080, 443 → 8443.
// 2. Dossiers (DROIDNODE_COMPAT=1) : dans le dossier de l'app, créer un dossier dont le parent n'existe
//    pas encore (ex. data/pglite sur un clone neuf, data/ n'étant pas dans Git) crée aussi le parent.
const fs = require('fs');
const net = require('net');
const path = require('path');

const PORTS_FILE = process.env.DROIDNODE_PORTS_FILE;
const COMPAT = process.env.DROIDNODE_COMPAT === '1';
const APP_DIR = process.env.DROIDNODE_APP_DIR ? path.resolve(process.env.DROIDNODE_APP_DIR) : null;

// ---------- ports ----------
function record(entry) {
  if (!PORTS_FILE) return;
  try {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(PORTS_FILE, 'utf8')); } catch (_) { /* premier port */ }
    list = list.filter((p) => p.port !== entry.port);
    list.push(entry);
    fs.writeFileSync(PORTS_FILE, JSON.stringify(list));
  } catch (_) { /* jamais bloquant */ }
}
function forget(port) {
  if (!PORTS_FILE) return;
  try {
    const list = JSON.parse(fs.readFileSync(PORTS_FILE, 'utf8')).filter((p) => p.port !== port);
    fs.writeFileSync(PORTS_FILE, JSON.stringify(list));
  } catch (_) { /* ignore */ }
}

const remap = (p) => (COMPAT && Number.isInteger(p) && p > 0 && p < 1024 ? p + 8000 : p);

// Vite (vite, vite preview, et les outils construits dessus) ignore la variable PORT : quand StackDroid
// en donne une et que la commande ne fixe pas --port, le serveur de Vite écoute sur PORT.
const ARGV = process.argv.slice(2);
const IS_VITE = /[\\/]vite[\\/]bin[\\/]vite\.js$|[\\/]\.bin[\\/]vite$/.test(process.argv[1] || '');
const ENV_PORT = Number(process.env.PORT) || 0;
let forcePort = IS_VITE && ENV_PORT > 0 && !ARGV.some((x) => x === '--port' || x.startsWith('--port='))
  && !(process.env.npm_lifecycle_script && /--port\b/.test(process.env.npm_lifecycle_script)) ? ENV_PORT : 0;

// « localhost » peut n'ouvrir que l'IPv6 (::1) selon la résolution DNS : StackDroid (détection de
// l'interface web, liens « Ouvrir », partage Wi-Fi, tunnels) passe par 127.0.0.1. L'app reste locale.
const LOOPBACK = new Set(['localhost', '::1', '[::1]']);
const loopback = (h) => (typeof h === 'string' && LOOPBACK.has(h.toLowerCase()) ? '127.0.0.1' : h);

const origListen = net.Server.prototype.listen;
net.Server.prototype.listen = function listen(...args) {
  let requested = null;
  const a0 = args[0];
  if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) {
    requested = Number(a0);
    if (forcePort && requested !== 0) { requested = forcePort; forcePort = 0; }
    args[0] = remap(requested);
    if (typeof args[1] === 'string') args[1] = loopback(args[1]);
  } else if (a0 && typeof a0 === 'object' && !Array.isArray(a0) && a0.port != null && /^\d+$/.test(String(a0.port))) {
    requested = Number(a0.port);
    if (forcePort && requested !== 0) { requested = forcePort; forcePort = 0; }
    args[0] = { ...a0, port: remap(requested), ...(a0.host ? { host: loopback(a0.host) } : {}) };
  }
  if (requested !== null && remap(requested) !== requested) {
    process.emitWarning(`[StackDroid] port ${requested} interdit sur Android sans root : utilisation du port ${remap(requested)}`);
  }
  this.once('listening', () => {
    const addr = this.address();
    if (!addr || typeof addr !== 'object') return;
    const host = addr.address;
    record({ port: addr.port, requested: requested ?? addr.port, host, pid: process.pid,
      local: host === '127.0.0.1' || host === '::1' });
    this.once('close', () => forget(addr.port));
  });
  return origListen.apply(this, args);
};

// ---------- dossiers ----------
if (COMPAT && APP_DIR) {
  const inside = (p) => { const r = path.resolve(String(p)); return r === APP_DIR || r.startsWith(APP_DIR + path.sep); };
  const isPlain = (o) => o == null || typeof o === 'number' || (typeof o === 'object' && !o.recursive);
  const withRecursive = (o) => (typeof o === 'number' ? { mode: o, recursive: true } : { ...(o || {}), recursive: true });

  const mkdirSync = fs.mkdirSync;
  fs.mkdirSync = function (p, o) {
    try { return mkdirSync.call(fs, p, o); } catch (e) {
      if (e.code !== 'ENOENT' || !isPlain(o) || !inside(p)) throw e;
      mkdirSync.call(fs, p, withRecursive(o));
      return undefined;
    }
  };
  const mkdirP = fs.promises.mkdir;
  fs.promises.mkdir = async function (p, o) {
    try { return await mkdirP.call(fs.promises, p, o); } catch (e) {
      if (e.code !== 'ENOENT' || !isPlain(o) || !inside(p)) throw e;
      await mkdirP.call(fs.promises, p, withRecursive(o));
      return undefined;
    }
  };
  const mkdirCb = fs.mkdir;
  fs.mkdir = function (p, o, cb) {
    if (typeof o === 'function') { cb = o; o = undefined; }
    mkdirCb.call(fs, p, o, (e, r) => {
      if (e && e.code === 'ENOENT' && isPlain(o) && inside(p)) return mkdirCb.call(fs, p, withRecursive(o), (e2) => cb(e2 || null));
      cb(e, r);
    });
  };
}

// les modules ESM (import { mkdirSync } from 'node:fs') voient aussi ces versions
try { require('module').syncBuiltinESMExports(); } catch (_) { /* ignore */ }

// ---------- débogage (DROIDNODE_INSPECT=port) ----------
// Inspecteur Node.js (Chrome DevTools, VS Code) ouvert dans le processus de l'app, pas dans npm ni dans
// les outils qui lancent l'app (nodemon, yarn…) : le premier processus « app » prend le port.
const INSPECT = Number(process.env.DROIDNODE_INSPECT) || 0;
const LAUNCHER = /(^|[/\\])(npm-cli|npx-cli|npm|npx|yarn|yarn\.js|pnpm|pnpm\.cjs|corepack|nodemon|concurrently)(\.c?js)?$/;
if (INSPECT && !LAUNCHER.test(process.argv[1] || '')) {
  try {
    const inspector = require('inspector');
    if (!inspector.url()) {
      inspector.open(INSPECT, process.env.DROIDNODE_INSPECT_HOST || '127.0.0.1', false);
      if (PORTS_FILE) {
        try { fs.writeFileSync(PORTS_FILE.replace(/\.ports\.json$/, '.inspect.json'), JSON.stringify({ port: INSPECT, pid: process.pid, url: inspector.url(), at: new Date().toISOString() })); } catch (_) { /* ignore */ }
      }
    }
  } catch (_) { /* port déjà pris par un autre processus de l'app */ }
}
