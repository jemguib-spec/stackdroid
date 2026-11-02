'use strict';
// Ports TCP sur lesquels écoutent réellement les processus d'une app (et leurs descendants), lus dans
// /proc : sockets en LISTEN de /proc/net/tcp{,6} rapprochés des descripteurs /proc/<pid>/fd.
// Fonctionne pour tout processus de l'app (Java dans un conteneur, Python…), pas seulement Node.
// L'app cible Android 9 (targetSdk 28) : /proc/net reste lisible.
const fs = require('fs');

function children() {
  const map = new Map();
  let dirs = [];
  try { dirs = fs.readdirSync('/proc'); } catch (_) { return map; }
  for (const d of dirs) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
      if (!map.has(ppid)) map.set(ppid, []);
      map.get(ppid).push(Number(d));
    } catch (_) { /* processus disparu */ }
  }
  return map;
}

function descendants(root) {
  const kids = children(); const out = []; const todo = [root];
  while (todo.length) { const p = todo.shift(); out.push(p); todo.push(...(kids.get(p) || [])); }
  return out;
}

function listenInodes() {
  const inodes = new Map(); // inode → { port, local }
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let lines = [];
    try { lines = fs.readFileSync(f, 'utf8').trim().split('\n').slice(1); } catch (_) { continue; }
    for (const l of lines) {
      const c = l.trim().split(/\s+/);
      if (c[3] !== '0A') continue; // LISTEN
      const [addr, portHex] = c[1].split(':');
      const local = /^0100007F$|^0{24}01000000$|^0{31}1$/.test(addr); // 127.0.0.1 ou ::1 seulement
      inodes.set(c[9], { port: parseInt(portHex, 16), local });
    }
  }
  return inodes;
}

/** [{ port, local }] des sockets en écoute appartenant à root et ses descendants (vide si illisible). */
function listeningPorts(root) {
  if (!root) return [];
  const inodes = listenInodes();
  if (!inodes.size) return [];
  const found = new Map();
  for (const pid of descendants(root)) {
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch (_) { continue; }
    for (const fd of fds) {
      let link; try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch (_) { continue; }
      const m = /^socket:\[(\d+)\]$/.exec(link);
      if (m && inodes.has(m[1])) { const s = inodes.get(m[1]); found.set(s.port, s); }
    }
  }
  return [...found.values()].sort((a, b) => a.port - b.port);
}

function pids() {
  try { return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number); } catch (_) { return []; }
}

/** Ligne de commande d'un processus (courte, pour les messages). */
function cmdline(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ').slice(0, 160); } catch (_) { return ''; }
}

/** Valeur d'une variable d'environnement d'un processus (null si illisible : autre utilisateur). */
function envOf(pid, key) {
  let raw; try { raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch (_) { return null; }
  const pre = `${key}=`;
  for (const kv of raw.split('\0')) if (kv.startsWith(pre)) return kv.slice(pre.length);
  return null;
}

/** Processus marqués par StackDroid (variable STACKDROID_RUN=<app>) : app → [pid]. */
const MARK = 'STACKDROID_RUN';
function marked(name = null) {
  const out = [];
  for (const pid of pids()) {
    if (pid === process.pid) continue;
    const app = envOf(pid, MARK);
    if (app && (name == null || app === name)) out.push({ pid, app });
  }
  return out;
}

/**
 * Qui écoute sur ce port ? { inUse, owners: [{ pid, cmd, app }] } — app : nom de l'app StackDroid
 * qui a lancé le processus. inUse sans owners : processus d'un autre utilisateur (autre app Android).
 * null si /proc/net est illisible.
 */
function portOwner(port) {
  const inodes = listenInodes();
  if (!inodes.size) return null;
  const want = new Set();
  for (const [ino, s] of inodes) if (s.port === port) want.add(ino);
  if (!want.size) return { inUse: false, owners: [] };
  const owners = [];
  for (const pid of pids()) {
    let fds = [];
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch (_) { continue; }
    for (const fd of fds) {
      let link; try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch (_) { continue; }
      const m = /^socket:\[(\d+)\]$/.exec(link);
      if (m && want.has(m[1])) { owners.push({ pid, cmd: cmdline(pid), app: envOf(pid, MARK) }); break; }
    }
  }
  return { inUse: true, owners };
}

/** Port cité dans une erreur « adresse déjà utilisée » (Java, Node, Python, nginx, Go…), sinon 0 ; null si pas une telle erreur. */
function addrInUse(line) {
  if (!/Address already in use|EADDRINUSE|address already in use|Errno 98|bind\(\) to/i.test(line)) return null;
  if (/bind\(\) to/i.test(line) && !/in use|98/i.test(line)) return null;
  const ports = [...line.matchAll(/[:\s](\d{2,5})\b(?![.\d])/g)].map((m) => Number(m[1])).filter((n) => n > 0 && n < 65536 && n !== 98);
  return ports.length ? ports[ports.length - 1] : 0;
}

module.exports = { listeningPorts, descendants, portOwner, marked, cmdline, addrInUse, MARK };
