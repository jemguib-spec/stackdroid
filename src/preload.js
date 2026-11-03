'use strict';
// Chargé dans chaque processus Node.js des apps lancées par StackDroid (NODE_OPTIONS=--require).
//
// 1. Ports : note chaque port réellement ouvert par l'app (DROIDNODE_PORTS_FILE) pour que l'interface
//    affiche les bonnes adresses sans rien régler. Sur Android (DROIDNODE_COMPAT=1), un port < 1024
//    (interdit sans root) est déplacé sur port + 8000 : 80 → 8080, 443 → 8443. Un port déjà pris par un
//    autre programme est remplacé par un port libre (20000–29999) : l'app démarre au lieu de planter.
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

// Port déjà pris par un AUTRE programme (ancienne instance, autre app, StackDroid lui-même…) : l'app est
// déplacée sans bruit sur un port libre peu utilisé (20000–29999) ; StackDroid affiche le vrai port.
// Pas pour les workers cluster (le port est partagé par le maître) ni DROIDNODE_PORT_MOVE=0.
const MOVE = process.env.DROIDNODE_PORT_MOVE !== '0' && !!PORTS_FILE;
function listenTable() {
  const rows = [];
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let lines = [];
    try { lines = fs.readFileSync(f, 'utf8').trim().split('\n').slice(1); } catch (_) { continue; }
    for (const l of lines) { const c = l.trim().split(/\s+/); if (c[3] === '0A') rows.push({ port: parseInt(c[1].split(':')[1], 16), inode: c[9] }); }
  }
  return rows;
}
function ownInodes() {
  const out = new Set();
  try { for (const fd of fs.readdirSync('/proc/self/fd')) { try { const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/self/fd/${fd}`)); if (m) out.add(m[1]); } catch (_) { /* fermé */ } } } catch (_) { /* illisible */ }
  return out;
}
function moveIfTaken(port) {
  if (!MOVE || !Number.isInteger(port) || port <= 0) return port;
  try { if (require('cluster').isWorker) return port; } catch (_) { /* ignore */ }
  const rows = listenTable(); if (!rows.length) return port;
  const holders = rows.filter((r) => r.port === port); if (!holders.length) return port;
  const mine = ownInodes(); if (holders.some((r) => mine.has(r.inode))) return port; // ce processus : 127.0.0.1 + ::1…
  const busy = new Set(rows.map((r) => r.port));
  for (let i = 0, p = 20000 + Math.floor(Math.random() * 10000); i < 10000; i++, p = p >= 29999 ? 20000 : p + 1) {
    if (!busy.has(p)) { process.emitWarning(`[StackDroid] port ${port} déjà pris par un autre programme : l'app écoute sur le port ${p} (adresse à jour dans StackDroid)`); return p; }
  }
  return port;
}
const origListen = net.Server.prototype.listen;
net.Server.prototype.listen = function listen(...args) {
  let requested = null;
  const a0 = args[0];
  if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) {
    requested = Number(a0); args[0] = moveIfTaken(remap(requested));
  } else if (a0 && typeof a0 === 'object' && !Array.isArray(a0) && a0.port != null && /^\d+$/.test(String(a0.port))) {
    requested = Number(a0.port); args[0] = { ...a0, port: moveIfTaken(remap(requested)) };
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
