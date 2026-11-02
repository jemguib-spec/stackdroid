'use strict';
// Historique longue durée de chaque app : en ligne ou non, processeur, mémoire, santé.
//   - une mesure par minute gardée 24 h (graphiques « 24 h ») ;
//   - une moyenne par heure gardée 30 jours (graphiques « 7 j » et « 30 j », disponibilité).
// Enregistré dans <DROIDNODE_HOME>/history.json toutes les 5 minutes (et à l'arrêt du démon).
//
// Disponibilité = part du temps où l'app était en marche (et en bonne santé si elle a un contrôle de
// santé), sur le temps où StackDroid lui-même tournait (un téléphone éteint ne compte pas comme panne).
const fs = require('fs');
const path = require('path');
const { HOME } = require('./paths');

const FILE = path.join(HOME, 'history.json');
const MINUTES = 24 * 60;
const HOURS = 30 * 24;
const MIN = 60e3; const HOUR = 3600e3;

class History {
  constructor(manager) {
    this.manager = manager;
    this.data = {}; // nom → { m: [[t, up, cpu, mem]], h: [[t, Σup, Σcpu, Σmem, mesures]] } (sommes : pas d'arrondi cumulé)
    try { this.data = JSON.parse(fs.readFileSync(FILE, 'utf8')).apps || {}; } catch (_) { /* vide */ }
  }

  save() {
    try {
      fs.mkdirSync(HOME, { recursive: true });
      const tmp = FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ apps: this.data }));
      fs.renameSync(tmp, FILE);
    } catch (_) { /* disque plein : on garde en mémoire */ }
  }

  /** Une mesure pour chaque app (appelée chaque minute ; now injectable pour les tests). */
  sample(now = Date.now()) {
    const m = this.manager;
    for (const name of Object.keys(this.data)) if (!m.apps[name]) delete this.data[name];
    for (const name of Object.keys(m.apps)) {
      const rt = m.rt[name] || {};
      const st = rt.child ? m.stats.get(name) : null;
      const healthy = !rt.health || rt.health.ok !== false;
      const up = rt.child && rt.status === 'running' && healthy ? 1 : 0;
      const d = this.data[name] || (this.data[name] = { m: [], h: [] });
      const t = Math.floor(now / MIN) * MIN;
      const last = d.m[d.m.length - 1];
      const row = [t, up, st ? st.cpu : 0, st ? Math.round(st.rssMb) : 0];
      if (last && last[0] === t) d.m[d.m.length - 1] = row; else d.m.push(row);
      while (d.m.length && d.m[0][0] <= now - 24 * HOUR) d.m.shift();
      if (d.m.length > MINUTES) d.m.splice(0, d.m.length - MINUTES);
      // moyenne horaire mise à jour au fil de l'eau
      const ht = Math.floor(now / HOUR) * HOUR;
      let h = d.h[d.h.length - 1];
      if (!h || h[0] !== ht) { h = [ht, 0, 0, 0, 0]; d.h.push(h); }
      h[1] += up; h[2] = Math.round((h[2] + row[2]) * 10) / 10; h[3] += row[3]; h[4] += 1;
      while (d.h.length && d.h[0][0] <= now - 30 * 24 * HOUR) d.h.shift();
      if (d.h.length > HOURS) d.h.splice(0, d.h.length - HOURS);
    }
  }

  /** Disponibilité (%) sur une durée (ms), ou null sans mesure. */
  uptime(name, span, now = Date.now()) {
    const d = this.data[name]; if (!d) return null;
    if (span <= 24 * HOUR) {
      const pts = d.m.filter((x) => x[0] > now - span);
      return pts.length ? Math.round((pts.reduce((s, x) => s + x[1], 0) / pts.length) * 10000) / 100 : null;
    }
    const pts = d.h.filter((x) => x[0] > now - span);
    const n = pts.reduce((s, x) => s + x[4], 0);
    return n ? Math.round((pts.reduce((s, x) => s + x[1], 0) / n) * 10000) / 100 : null;
  }

  /** Points d'un graphique : range = 24h (minutes, regroupées par 5), 7d ou 30d (heures). */
  series(name, range = '24h', now = Date.now()) {
    const d = this.data[name] || { m: [], h: [] };
    let points;
    if (range === '24h') {
      points = [];
      for (const x of d.m) {
        const t = Math.floor(x[0] / (5 * MIN)) * 5 * MIN;
        const p = points[points.length - 1];
        if (p && p.t === t) { p.n++; p.up += x[1]; p.cpu += x[2]; p.mem = Math.max(p.mem, x[3]); } else points.push({ t, n: 1, up: x[1], cpu: x[2], mem: x[3] });
      }
      points = points.map((p) => ({ t: p.t, up: Math.round((p.up / p.n) * 100) / 100, cpu: Math.round((p.cpu / p.n) * 10) / 10, mem: p.mem }));
    } else {
      const span = range === '30d' ? 30 * 24 * HOUR : 7 * 24 * HOUR;
      points = d.h.filter((x) => x[0] > now - span && x[4]).map((x) => ({ t: x[0], up: Math.round((x[1] / x[4]) * 1000) / 1000, cpu: Math.round((x[2] / x[4]) * 10) / 10, mem: Math.round(x[3] / x[4]) }));
    }
    return {
      range, points,
      uptime: { '24h': this.uptime(name, 24 * HOUR, now), '7d': this.uptime(name, 7 * 24 * HOUR, now), '30d': this.uptime(name, 30 * 24 * HOUR, now) },
    };
  }

  /** Résumé pour la page d'état : 90 barres (une par jour sur 30 j, ou par heure les premières 24 h). */
  daily(name, days = 30, now = Date.now()) {
    const d = this.data[name] || { h: [] };
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const end = Math.floor(now / (24 * HOUR)) * 24 * HOUR - i * 24 * HOUR + 24 * HOUR;
      const pts = d.h.filter((x) => x[0] >= end - 24 * HOUR && x[0] < end);
      const n = pts.reduce((s, x) => s + x[4], 0);
      out.push({ day: new Date(end - 24 * HOUR).toISOString().slice(0, 10), uptime: n ? Math.round((pts.reduce((s, x) => s + x[1], 0) / n) * 1000) / 10 : null });
    }
    return out;
  }

  start() {
    this.sample();
    this.timer = setInterval(() => this.sample(), Number(process.env.DROIDNODE_HISTORY_MS) || MIN); this.timer.unref?.();
    this.saver = setInterval(() => this.save(), 5 * MIN); this.saver.unref?.();
  }
  stop() { clearInterval(this.timer); clearInterval(this.saver); this.save(); }
}

module.exports = { History };
