'use strict';
// Consommation des apps : processeur (%) et mémoire (Mo) de chaque app et de ses sous-processus
// (npm → node…), relevés dans /proc toutes les quelques secondes. Un seul parcours de /proc par
// relevé pour toutes les apps. Fonctionne aussi dans l'app Android (processus du même utilisateur).
const fs = require('fs');
const os = require('os');

const TICKS = 100;            // USER_HZ : 100 sur Linux et Android
const HISTORY = 60;           // relevés gardés (5 min à 5 s)
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; } };

/** Tous les processus visibles : pid → { ppid, ticks, rssKb } */
function scan() {
  const procs = new Map();
  let dirs = [];
  try { dirs = fs.readdirSync('/proc'); } catch (_) { return procs; }
  for (const d of dirs) {
    if (d.charCodeAt(0) < 48 || d.charCodeAt(0) > 57) continue;
    const st = read(`/proc/${d}/stat`); if (!st) continue;
    const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
    // f[1] = ppid, f[11] = utime, f[12] = stime, f[21] = rss (pages)
    procs.set(Number(d), { ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]), rssPages: Number(f[21]) });
  }
  return procs;
}

let PAGE_KB = 4;
try {
  // taille de page (4 Ko, ou 16 Ko sur certains téléphones récents) : déduite de statm et status du démon
  const pages = Number((read('/proc/self/statm') || '').split(' ')[1]);
  const kb = Number(((read('/proc/self/status') || '').match(/^VmRSS:\s*(\d+)/m) || [])[1]);
  if (pages > 0 && kb > 0) { const r = kb / pages; PAGE_KB = r > 12 ? 16 : r > 6 ? 8 : 4; }
} catch (_) { /* défaut 4 Ko */ }

function descendants(procs, root) {
  const children = new Map();
  for (const [pid, p] of procs) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(pid);
  }
  const out = []; const todo = [root];
  while (todo.length) { const p = todo.pop(); if (procs.has(p)) out.push(p); todo.push(...(children.get(p) || [])); }
  return out;
}

class Stats {
  constructor() {
    this.apps = {};   // nom → { prev: Map(pid→ticks), at, cpu, rssMb, procs, history: [{t,cpu,mem}] }
    this.cpus = Math.max(1, (os.cpus() || []).length || 1);
  }

  /** @param {{[name:string]: number}} roots pid racine de chaque app en marche */
  sample(roots) {
    const now = Date.now();
    const procs = scan();
    for (const name of Object.keys(this.apps)) if (!roots[name]) delete this.apps[name];
    for (const [name, root] of Object.entries(roots)) {
      const s = this.apps[name] || (this.apps[name] = { prev: new Map(), at: 0, cpu: 0, rssMb: 0, procs: 0, history: [] });
      if (s.root !== root) { s.prev = new Map(); s.at = 0; s.history = []; s.root = root; }
      const pids = descendants(procs, root);
      let delta = 0; let rss = 0; const next = new Map();
      for (const pid of pids) {
        const p = procs.get(pid);
        next.set(pid, p.ticks);
        // processus déjà vu : temps consommé depuis le dernier relevé ; nouveau : tout son temps
        // (sauf au premier relevé, qui sert de référence)
        if (s.prev.has(pid)) delta += Math.max(0, p.ticks - s.prev.get(pid));
        else if (s.at) delta += p.ticks;
        rss += p.rssPages * PAGE_KB;
      }
      const secs = s.at ? (now - s.at) / 1000 : 0;
      s.cpu = secs > 0 ? Math.round((delta / TICKS / secs) * 1000) / 10 : 0; // % d'un cœur
      s.rssMb = Math.round(rss / 102.4) / 10;
      s.procs = pids.length;
      s.prev = next; s.at = now;
      if (secs > 0) {
        s.history.push({ t: now, cpu: s.cpu, mem: s.rssMb });
        if (s.history.length > HISTORY) s.history.shift();
      }
    }
  }

  get(name) {
    const s = this.apps[name];
    if (!s) return null;
    const peak = s.history.reduce((m, h) => Math.max(m, h.mem), s.rssMb);
    return { cpu: s.cpu, rssMb: s.rssMb, peakMb: peak, procs: s.procs, cpus: this.cpus, history: s.history.map((h) => [h.cpu, h.mem, h.t]) };
  }

  /** Mémoire du téléphone (Mo), si lisible. */
  system() {
    const m = read('/proc/meminfo') || '';
    const kb = (k) => Number((m.match(new RegExp(`^${k}:\\s*(\\d+)`, 'm')) || [])[1] || 0);
    const total = kb('MemTotal'); const avail = kb('MemAvailable');
    return { cpus: this.cpus, memTotalMb: Math.round(total / 1024) || null, memAvailableMb: Math.round(avail / 1024) || null };
  }
}

module.exports = { Stats, scan, descendants };
