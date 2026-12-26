'use strict';
// Liaison directe et chiffrée entre deux appareils StackDroid, sans compte, sans nom de domaine et sans
// réglage de la box : iroh (https://www.iroh.computer, MIT / Apache 2.0), par le programme « dumbpipe ».
//
//   StackDroid A ─ 127.0.0.1:<port> ─ dumbpipe ══ QUIC chiffré de bout en bout ══ dumbpipe ─ StackDroid B
//
// Chaque appareil a une clé secrète ; son adresse est la clé publique correspondante, qui ne change jamais.
// Connexion directe si possible (même Wi-Fi, ou à travers les box) ; sinon par un relais de number 0, qui
// transporte des données chiffrées qu'il ne peut pas lire. Le token de StackDroid reste exigé en plus.
//
// Côté accueil (« listen ») : ouvert quand on demande le lien de cet appareil.
// Côté appel (« connect ») : un petit relais local par appareil ajouté avec un tel lien (devices.js).
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { HOME, writeJson, loadConfig } = require('./paths');
const { addresses } = require('./network');
const log = require('./logger');

const FILE = path.join(HOME, 'link.json');
const LINK_RE = /^stackdroid:(endpoint[a-z2-7]+)#(token|pair)=([^\s&#]+)$/i;
const PAIR_MS = Number(process.env.DROIDNODE_PAIR_MS) || 5 * 60e3;
const TICKET_RE = /\b(endpoint[a-z2-7]{40,})\b/;
const WATCH_MS = Number(process.env.DROIDNODE_LINK_WATCH_MS) || 15000;
const err = (m, status = 400, code) => Object.assign(new Error(m), { status, ...(code ? { code } : {}) });

function bin() {
  const c = [process.env.DROIDNODE_DUMBPIPE, ...(process.env.PATH || '').split(':').map((d) => d && path.join(d, 'dumbpipe'))];
  return c.find((f) => { try { return f && fs.statSync(f).isFile(); } catch (_) { return false; } }) || null;
}
const available = () => !!bin();
/** « stackdroid:endpoint…#token=… » → { ticket, token } ; QR code « …#pair=… » → { ticket, pair } ; sinon null. */
function parse(s) {
  const m = LINK_RE.exec(String(s || '').trim()); if (!m) return null;
  let v; try { v = decodeURIComponent(m[3]); } catch (_) { return null; }
  return { ticket: m[1].toLowerCase(), [m[2].toLowerCase()]: v };
}
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const opens = (port) => new Promise((r) => { const c = net.connect(port, '127.0.0.1'); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });

let conf = null;
function load() { if (!conf) { try { conf = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { conf = {}; } } return conf; }
const save = () => writeJson(FILE, conf);

/** Processus dumbpipe gardé en vie (relancé s'il s'arrête). args() est relu à chaque lancement. */
class Pipe {
  constructor(name, args, env, onLine) { Object.assign(this, { name, args, env, onLine, failures: 0, closed: false }); }
  start() {
    if (this.closed || this.child) return;
    const b = bin(); if (!b) return;
    const child = this.child = spawn(b, this.args(), { env: { ...process.env, ...this.env(), STACKDROID_LINK: HOME }, stdio: ['ignore', 'ignore', 'pipe'] });
    let last = ''; const t0 = Date.now();
    child.stderr.setEncoding('utf8').on('data', (d) => { last = (last + d).slice(-4000); this.onLine(last); });
    child.on('error', (e) => { log.error('liaison', `${this.name} : ${e.message}`); if (!child.pid) this.ended(child, t0, e.message); });
    child.on('exit', (code, signal) => this.ended(child, t0, signal || `code ${code}`));
  }
  ended(child, t0, why) {
    if (this.child !== child) return;
    this.child = null;
    if (this.closed) return;
    if (this.again) { this.again = false; this.start(); return; }
    this.failures = Date.now() - t0 > 60000 ? 1 : this.failures + 1;
    const delay = Math.min(60000, 1000 * 2 ** Math.min(this.failures, 6));
    log.warn('liaison', `${this.name} : arrêtée (${why}), relance dans ${delay / 1000} s`);
    this.timer = setTimeout(() => this.start(), delay); this.timer.unref?.();
  }
  restart() { if (this.child) { this.again = true; this.child.kill('SIGKILL'); } else { clearTimeout(this.timer); this.start(); } }
  stop() { this.closed = true; clearTimeout(this.timer); if (this.child) this.child.kill('SIGKILL'); }
}

// ---------- accueil ----------
let listener = null; let apiPort = null;
async function listen() {
  const c = load();
  if (listener || !apiPort || !c.on) return;
  if (!c.secret) c.secret = crypto.randomBytes(32).toString('hex');
  // port UDP fixe : sur le même Wi-Fi, le lien reste bon même sans Internet
  if (!c.udp) c.udp = 20000 + crypto.randomInt(20000);
  save();
  let tries = 0;
  listener = new Pipe('accueil', () => ['listen-tcp', '--host', `127.0.0.1:${apiPort}`, ...(tries++ < 2 ? ['--ipv4-addr', `0.0.0.0:${c.udp}`] : [])], () => ({ IROH_SECRET: c.secret }), (out) => {
    const m = TICKET_RE.exec(out); if (!m) return;
    tries = 0;
    if (c.ticket !== m[1]) { c.ticket = m[1]; save(); }
    if (!listener.ready) { listener.ready = true; log.info('liaison', 'Cet appareil est joignable par ses appareils liés'); }
  });
  listener.start();
}
/** Ouvre l'accueil (à la première demande) et rend le lien à coller sur l'autre appareil. */
async function invite() {
  if (!available()) throw err('La liaison directe n’est pas incluse dans cette version de StackDroid', 501);
  const c = load(); if (!c.on) { c.on = true; save(); }
  await listen();
  for (let i = 0; i < 120 && !listener.ready; i++) await new Promise((r) => setTimeout(r, 100));
  if (!listener.ready) throw err('La liaison directe ne démarre pas : vérifiez la connexion, puis réessayez', 503);
  return { on: true, link: `stackdroid:${c.ticket}#token=${encodeURIComponent(loadConfig().token)}` };
}
// ---------- QR code ----------
// Le QR code ne contient pas le token : seulement l'adresse de l'appareil et un code au hasard, valable
// quelques minutes et une seule fois. Une photo du QR code ne sert donc plus à rien ensuite.
let pairing = null; // { code, until, state: 'waiting' | 'linking' | 'done' | 'half', name }
async function pair() {
  const { link } = await invite();
  pairing = { code: crypto.randomBytes(16).toString('hex'), until: Date.now() + PAIR_MS, state: 'waiting', name: null };
  return { link: `${link.slice(0, link.indexOf('#'))}#pair=${pairing.code}`, ...pairStatus() };
}
const pairStatus = () => (pairing ? { state: pairing.state === 'waiting' && Date.now() > pairing.until ? 'expired' : pairing.state, name: pairing.name, left: Math.max(0, pairing.until - Date.now()) } : { state: 'none' });
/** Code présenté par l'autre appareil : bon une seule fois. Rend l'appairage en cours, ou refuse. */
function redeem(code, name) {
  const a = Buffer.from(String(code || '')); const b = Buffer.from(pairing ? pairing.code : '');
  if (!pairing || pairing.state !== 'waiting' || Date.now() > pairing.until || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw err('QR code expiré ou déjà utilisé : affichez-en un nouveau', 410);
  pairing.state = 'linking'; pairing.name = String(name || '').trim().slice(0, 40) || 'Autre appareil';
  return pairing;
}

/** Referme l'accueil. Une nouvelle clé sera créée : les anciens liens ne mèneront plus ici. */
function close() { pairing = null; if (listener) listener.stop(); listener = null; conf = {}; save(); return view(); }
const view = () => ({ available: available(), on: !!load().on, ready: !!(listener && listener.ready) });
const ticket = () => (load().on && load().ticket) || null;

// ---------- appel ----------
const calls = new Map(); // ticket → { pipe, port, up }
/** Adresse locale qui mène à l'appareil de ce lien (relais lancé au premier usage). */
async function urlFor(t) {
  let c = calls.get(t);
  if (!c) {
    if (!available()) throw err('La liaison directe n’est pas incluse dans cette version de StackDroid', 501);
    c = {}; calls.set(t, c);
    c.start = (async () => {
      c.port = await freePort();
      c.pipe = new Pipe('appel', () => ['connect-tcp', '--addr', `127.0.0.1:${c.port}`, t], () => ({ IROH_SECRET: crypto.randomBytes(32).toString('hex') }), () => {});
      c.pipe.start();
    })();
  }
  await c.start;
  // le relais local n'écoute qu'une fois iroh prêt (5 s au plus sans Internet)
  if (!c.up) { for (let i = 0; i < 100 && !(await opens(c.port)); i++) await new Promise((r) => setTimeout(r, 100)); c.up = true; }
  return `http://127.0.0.1:${c.port}`;
}
function drop(t) { const c = calls.get(t); if (!c) return; calls.delete(t); c.start.then(() => c.pipe.stop()).catch(() => {}); }

// ---------- vie du démon ----------
/** Programmes laissés par un démon tué brutalement : ils tiendraient encore le port et la clé. */
function reap() {
  let pids = []; try { pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch (_) { return; }
  for (const pid of pids) {
    try {
      if (!/dumbpipe/.test(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0])) continue;
      if (fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`STACKDROID_LINK=${HOME}`)) process.kill(Number(pid), 'SIGKILL');
    } catch (_) { /* disparu, ou à un autre utilisateur */ }
  }
}
let timer = null; let seen = null;
const ips = () => addresses().map((a) => a.ip).sort().join(',');
async function start(port) {
  apiPort = port; seen = ips(); reap();
  await listen();
  // changement de réseau (Wi-Fi ↔ 4G) : Android ne prévient pas toujours dumbpipe, on le relance
  timer = setInterval(() => {
    if (!listener && !calls.size) return;
    const now = ips(); if (now === seen) return;
    seen = now; log.info('liaison', 'Changement de réseau : liaison rétablie');
    if (listener) listener.restart();
    for (const c of calls.values()) if (c.pipe) { c.up = false; c.pipe.restart(); }
  }, WATCH_MS); timer.unref?.();
}
function stop() { clearInterval(timer); if (listener) listener.stop(); for (const t of [...calls.keys()]) drop(t); }

module.exports = { available, parse, invite, pair, pairStatus, redeem, close, view, ticket, urlFor, drop, start, stop };
