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

module.exports = { listeningPorts, descendants };
