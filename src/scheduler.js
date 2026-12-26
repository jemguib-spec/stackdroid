'use strict';
// Tâches planifiées des apps (comme cron) : une commande lancée dans le dossier de l'app, avec son
// environnement (variables, secrets, base de données), à heures fixes. Ex. « 0 3 * * * » + « node scripts/nettoyage.js ».
//
// Planning : 5 champs « minute heure jour mois jour-de-semaine » (*, listes 1,2, plages 1-5, pas */15),
// ou @hourly, @daily, @weekly, @monthly, @reboot (au démarrage de StackDroid).
// Les tâches sont rangées dans la config de l'app (app.tasks) : elles suivent donc les sauvegardes.
const crypto = require('crypto');
const { spawn } = require('child_process');
const fs = require('fs');

const MAX_OUT = 64 * 1024;
const MAX_TASKS = 20;
const HISTORY = 10;
const ALIASES = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *' };
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

function parseField(f, [lo, hi], i) {
  const set = new Set();
  for (const part of f.split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) throw err(`Planning invalide : « ${f} »`);
    let a = lo; let b = hi;
    if (m[1] !== '*') { const [x, y] = m[1].split('-').map(Number); a = x; b = y ?? (m[2] ? hi : x); }
    const step = Number(m[2] || 1);
    if (a < lo || b > hi || a > b || step < 1) throw err(`Valeur hors limites dans « ${f} » (${lo}-${hi})`);
    for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v); // dimanche = 0 ou 7
  }
  return set;
}

/** Analyse un planning ; renvoie { reboot } ou { fields:[Set×5], domStar, dowStar }. */
function parse(expr) {
  let e = String(expr || '').trim().toLowerCase();
  if (e === '@reboot') return { reboot: true };
  e = ALIASES[e] || e;
  const f = e.split(/\s+/);
  if (f.length !== 5) throw err('Planning : 5 champs attendus (minute heure jour mois jour-semaine), ou @daily, @hourly…');
  return { fields: f.map((x, i) => parseField(x, RANGES[i], i)), domStar: f[2] === '*', dowStar: f[4] === '*' };
}

function matches(p, d) {
  const [mi, h, , mo] = p.fields;
  return mi.has(d.getMinutes()) && h.has(d.getHours()) && mo.has(d.getMonth() + 1) && dayMatches(p, d);
}
function dayMatches(p, d) {
  const [, , dom, , dow] = p.fields;
  const a = dom.has(d.getDate()); const b = dow.has(d.getDay());
  // règle de cron : si jour ET jour-de-semaine sont restreints, l'un OU l'autre suffit
  if (!p.domStar && !p.dowStar) return a || b;
  return a && b;
}

/** Prochaine exécution après `from` (Date) ou null (@reboot, ou rien dans les 4 ans). */
function next(expr, from = new Date()) {
  const p = parse(expr);
  if (p.reboot) return null;
  const d = new Date(from.getTime()); d.setSeconds(0, 0); d.setMinutes(d.getMinutes() + 1);
  const [mi, h, , mo] = p.fields;
  const end = from.getTime() + 4 * 366 * 86400e3; // 4 ans : « 29 février » compris
  // on saute directement au mois, au jour puis à l'heure qui conviennent
  while (d.getTime() < end) {
    if (!mo.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); } else if (!dayMatches(p, d)) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); } else if (!h.has(d.getHours())) d.setHours(d.getHours() + 1, 0, 0, 0);
    else if (!mi.has(d.getMinutes())) d.setMinutes(d.getMinutes() + 1);
    else return d;
  }
  return null;
}

/** Description en français, pour l'interface. */
function describe(expr) {
  const e = String(expr || '').trim().toLowerCase();
  const known = { '@reboot': 'au démarrage de StackDroid', '@hourly': 'toutes les heures', '@daily': 'chaque jour à minuit', '@midnight': 'chaque jour à minuit', '@weekly': 'chaque dimanche à minuit', '@monthly': 'le 1er de chaque mois', '@yearly': 'chaque 1er janvier', '@annually': 'chaque 1er janvier' };
  if (known[e]) return known[e];
  const f = e.split(/\s+/); if (f.length !== 5) return e;
  const [mi, h, dom, mo, dow] = f;
  const pad = (x) => String(x).padStart(2, '0');
  const days = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
  let m;
  if ((m = mi.match(/^\*\/(\d+)$/)) && h === '*' && dom === '*' && mo === '*' && dow === '*') return `toutes les ${m[1]} min`;
  if (mi === '*' && h === '*' && dom === '*' && mo === '*' && dow === '*') return 'chaque minute';
  if (/^\d+$/.test(mi) && h === '*' && dom === '*' && mo === '*' && dow === '*') return `toutes les heures à ${pad(mi)}`;
  if (/^\d+$/.test(mi) && (m = h.match(/^\*\/(\d+)$/)) && dom === '*' && mo === '*' && dow === '*') return `toutes les ${m[1]} h (à ${pad(mi)})`;
  if (/^\d+$/.test(mi) && /^\d+$/.test(h)) {
    const at = `${pad(h)}:${pad(mi)}`;
    if (dom === '*' && mo === '*' && dow === '*') return `chaque jour à ${at}`;
    if (dom === '*' && mo === '*' && dow === '1-5') return `du lundi au vendredi à ${at}`;
    if (dom === '*' && mo === '*' && /^\d$/.test(dow)) return `chaque ${days[+dow]} à ${at}`;
    if (/^\d+$/.test(dom) && mo === '*' && dow === '*') return `le ${dom} de chaque mois à ${at}`;
  }
  return e;
}

class Scheduler {
  /** @param manager le gestionnaire d'apps (config, environnement, logs, événements) */
  constructor(manager) {
    this.m = manager;
    this.running = {}; // id → { child, startedAt }
    this.timer = null;
  }

  list(app) {
    const a = this.m.get(app);
    return (a.tasks || []).map((t) => this.view(app, t));
  }
  view(app, t) {
    let nextAt = null; let error = null;
    try { const n = next(t.schedule); nextAt = n ? n.toISOString() : null; } catch (e) { error = e.message; }
    return { ...t, app, describe: describe(t.schedule), next: t.enabled ? nextAt : null, error, running: !!this.running[t.id] };
  }

  save(app, tasks) { this.m.apps[app].tasks = tasks; this.m.save(); }

  add(app, body = {}) {
    const a = this.m.get(app);
    const tasks = a.tasks || [];
    if (tasks.length >= MAX_TASKS) throw err(`${MAX_TASKS} tâches au plus par app`);
    const t = this.clean({ id: crypto.randomBytes(5).toString('hex'), enabled: true, createdAt: new Date().toISOString(), runs: [] }, body);
    this.save(app, [...tasks, t]);
    this.m.sys(app, `Tâche planifiée ajoutée : « ${t.name} » (${describe(t.schedule)}) : ${t.command}`);
    return this.view(app, t);
  }
  clean(t, body) {
    if (body.schedule !== undefined) { parse(body.schedule); t.schedule = String(body.schedule).trim(); }
    if (body.command !== undefined) {
      const c = String(body.command || '').trim();
      if (!c) throw err('Commande vide');
      t.command = c;
    }
    if (body.name !== undefined) t.name = String(body.name || '').trim().slice(0, 60);
    if (body.enabled !== undefined) t.enabled = !!body.enabled;
    if (body.pause !== undefined) t.pause = !!body.pause;
    if (body.timeout !== undefined) t.timeout = Math.min(24 * 3600, Math.max(0, Number(body.timeout) || 0));
    if (!t.schedule) throw err('Planning manquant');
    if (!t.command) throw err('Commande manquante');
    if (!t.name) t.name = t.command.slice(0, 40);
    return t;
  }
  task(app, id) {
    const t = (this.m.get(app).tasks || []).find((x) => x.id === id);
    if (!t) throw err('Tâche inconnue', 404);
    return t;
  }
  update(app, id, body) {
    const t = this.clean({ ...this.task(app, id) }, body);
    this.save(app, this.m.apps[app].tasks.map((x) => (x.id === id ? t : x)));
    return this.view(app, t);
  }
  remove(app, id) {
    this.task(app, id);
    this.kill(id);
    this.save(app, this.m.apps[app].tasks.filter((x) => x.id !== id));
    return { ok: true };
  }
  kill(id) {
    const r = this.running[id];
    if (r && r.child) { try { process.kill(-r.child.pid, 'SIGTERM'); } catch (_) { try { r.child.kill('SIGTERM'); } catch (__) { /* fini */ } } }
    return { ok: true };
  }

  /** Lance une tâche maintenant ; la promesse se résout à la fin, avec le résultat. */
  async run(app, id, { reason = 'manuel' } = {}) {
    const a = this.m.get(app); const t = this.task(app, id);
    if (this.running[id]) throw err('Tâche déjà en cours', 409);
    if (!fs.existsSync(a.dir)) throw err(`Dossier introuvable : ${a.dir}`);
    this.running[id] = { startedAt: Date.now() };
    let out = ''; const add = (d) => { out += d; if (out.length > MAX_OUT) out = out.slice(-MAX_OUT); this.m.log(app, d); };
    const started = Date.now();
    this.m.sys(app, `▶ Tâche « ${t.name} » (${reason}) : ${t.command}`);
    let paused = false;
    try {
      await this.m.prepareDatabase(a).catch(() => {});
      // base embarquée (SQLite, PGlite…) : l'app doit être arrêtée pendant la tâche
      if (t.pause && this.m.runtime(app).child) { paused = true; await this.m.stop(app); }
      const result = await new Promise((resolve) => {
        // même endroit que le terminal : dossier du projet, ou dans le conteneur
        const l = this.m.commandFor(a, t.command, { FORCE_COLOR: '0', DROIDNODE_TASK: t.name });
        const child = spawn(l.cmd, l.args, { cwd: l.cwd, env: l.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        this.running[id].child = child;
        child.stdout.setEncoding('utf8').on('data', add); child.stderr.setEncoding('utf8').on('data', add);
        let to = null;
        if (t.timeout) to = setTimeout(() => { add(`\n[StackDroid] Délai dépassé (${t.timeout} s) : arrêt\n`); this.kill(id); }, t.timeout * 1000);
        child.on('error', (e) => { add(`${e.message}\n`); });
        child.on('close', (code, signal) => { clearTimeout(to); resolve({ code, signal }); });
      });
      const ok = result.code === 0;
      const run = { at: new Date(started).toISOString(), ms: Date.now() - started, code: result.code, signal: result.signal || null, ok, reason, out: out.slice(-4000) };
      const cur = this.m.apps[app] && (this.m.apps[app].tasks || []).find((x) => x.id === id);
      if (cur) { cur.runs = [run, ...(cur.runs || [])].slice(0, HISTORY); cur.last = { at: run.at, ok, code: run.code, ms: run.ms }; this.m.save(); }
      this.m.sys(app, `${ok ? '✔' : '✖'} Tâche « ${t.name} » ${ok ? 'terminée' : `ÉCHEC (${result.signal ? 'signal ' + result.signal : 'code ' + result.code})`} en ${(run.ms / 1000).toFixed(1)} s`);
      if (!ok) this.m.event(app, 'task-failed', `Tâche « ${t.name} » de « ${app} » en échec (${result.signal ? 'signal ' + result.signal : 'code ' + result.code})`, { level: 'error', notify: true, data: { task: id } });
      else this.m.event(app, 'task', `Tâche « ${t.name} » de « ${app} » terminée`, { level: 'info', data: { task: id } });
      return run;
    } finally {
      delete this.running[id];
      if (paused) await this.m.start(app).catch((e) => this.m.sys(app, `Relance après la tâche impossible : ${e.message}`));
    }
  }

  /** Vérifie chaque minute les tâches à lancer. */
  tick(now = new Date()) {
    for (const [name, a] of Object.entries(this.m.apps)) {
      if (this.skip && this.skip(name)) continue; // app synchronisée, ouverte sur l'autre appareil
      for (const t of a.tasks || []) {
        if (!t.enabled || this.running[t.id]) continue;
        let p; try { p = parse(t.schedule); } catch (_) { continue; }
        if (p.reboot || !matches(p, now)) continue;
        this.run(name, t.id, { reason: 'planifiée' }).catch((e) => this.m.sys(name, `Tâche « ${t.name} » : ${e.message}`));
      }
    }
  }
  boot() {
    for (const [name, a] of Object.entries(this.m.apps)) {
      if (this.skip && this.skip(name)) continue;
      for (const t of a.tasks || []) {
        if (t.enabled && String(t.schedule).trim().toLowerCase() === '@reboot') this.run(name, t.id, { reason: 'démarrage' }).catch(() => {});
      }
    }
    const loop = () => {
      const now = new Date();
      this.timer = setTimeout(() => { this.tick(new Date()); loop(); }, 60000 - (now.getSeconds() * 1000 + now.getMilliseconds()) + 50);
      this.timer.unref?.();
    };
    loop();
  }
  /** App supprimée : ses tâches en cours s'arrêtent. */
  forgetApp(app) { for (const t of (this.m.apps[app] || {}).tasks || []) this.kill(t.id); }
  stop() { clearTimeout(this.timer); for (const id of Object.keys(this.running)) this.kill(id); }
}

module.exports = { Scheduler, parse, next, describe, matches };
