'use strict';
// Sauvegarde COMPLÈTE : tout ce que contient StackDroid, sans limite de taille, dans un seul fichier.
//   droidnode/…   dossier de StackDroid : apps (code, node_modules, .git, système et volumes des conteneurs),
//                 stacks, réglages, comptes, tunnels, langages installés, journaux…
//   home/…        dossier personnel du Terminal ; npm-global/… : outils installés avec npm -g (Android)
//   dossiers/…    apps installées dans un dossier du téléphone
//   bases/…       une copie SQL par base PostgreSQL (lisible par une autre version de PostgreSQL)
// Format : tar.gz (archive.js), « stackdroid.json » en premier (description), « fin.json » en dernier (bilan).
//
// Copie fidèle : chaque app (ou stack entière) est arrêtée le temps de SA copie, puis relancée.
// Le fichier est relu en entier avant d'être déclaré bon.
//
// Restauration : tout est d'abord extrait et contrôlé à côté (.restauration), sans toucher à l'existant ; le
// démon redémarre et échange les dossiers avant de charger quoi que ce soit (swap). L'ancien contenu est
// gardé dans .avant-restauration : on peut revenir en arrière.
const fs = require('fs');
const path = require('path');
const { HOME, writeJson, isAndroid } = require('./paths');
const { Writer, Reader, at, raw } = require('./archive');

const DIR = path.join(HOME, 'backups');
const WORK = path.join(HOME, '.restauration');
const NEW = path.join(WORK, 'new');
const OLD = path.join(WORK, 'old');
const STATE = path.join(WORK, 'etat.json');
const BEFORE = path.join(HOME, '.avant-restauration');
// propre à cet appareil ou à cet instant : jamais remplacé par une restauration
const STAY = new Set(['backups', '.restauration', '.avant-restauration', 'ips.json', 'net.json', 'battery.json']);
// jamais sauvegardé : ce qui précède, les fichiers temporaires, les couches d'images déjà extraites dans
// les conteneurs, et PostgreSQL (copié en SQL)
const LEAVE = new Set([...STAY, 'tmp', 'run', 'uploads', 'containers', 'postgres', 'ui.json', 'daemon.pid']);
const err = (m, status = 400) => Object.assign(new Error(m), { status });
const json = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return def; } };
/** Efface, même des dossiers en lecture seule (images de conteneurs). */
function rm(p) {
  const opt = { recursive: true, force: true, maxRetries: 3 };
  const open = (d) => { try { if (!fs.lstatSync(d).isDirectory()) return; fs.chmodSync(d, 0o700); for (const n of fs.readdirSync(d)) open(path.join(d, n)); } catch (_) { /* ignoré */ } };
  try { fs.rmSync(p, opt); } catch (_) { open(p); fs.rmSync(p, opt); }
}
const ls = (d) => { try { return fs.readdirSync(d); } catch (_) { return []; } };
const inside = (p, d) => p === d || p.startsWith(d + path.sep);
const go = (n) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} Go` : `${Math.max(1, Math.round(n / (1 << 20)))} Mo`);

/** Dossiers sauvegardés entiers. Hors Android, le dossier personnel est celui de l'utilisateur : pas touché. */
function roots() {
  const out = { droidnode: HOME };
  const user = process.env.DROIDNODE_USER_HOME || (isAndroid ? process.env.HOME : null);
  const npm = isAndroid ? process.env.npm_config_prefix : null;
  if (user && !inside(HOME, user)) out.home = user;
  if (npm && !inside(HOME, npm)) out['npm-global'] = npm;
  return out;
}

/** Parcours d'un dossier (le dossier d'abord, puis son contenu). skip(rel) : élément laissé de côté. */
async function* walk(base, rel, skip, bad) {
  const p = at(base, rel); let st; let names = null;
  try { st = fs.lstatSync(p); } catch (e) { if (e.code !== 'ENOENT') bad(rel, e); return; }
  if (st.isDirectory()) {
    try { names = fs.readdirSync(p, { encoding: 'buffer' }); } catch (e) {
      try { fs.chmodSync(p, st.mode | 0o500); names = fs.readdirSync(p, { encoding: 'buffer' }); } catch (_) { bad(rel, e); return; }
    }
  }
  yield { rel, path: p, st };
  if (!names) return;
  for (const n of names.map((b) => b.toString('latin1')).sort()) {
    const r = rel ? `${rel}/${n}` : n;
    if (!skip(r)) yield* walk(base, r, skip, bad);
  }
}
const tick = () => new Promise((r) => setImmediate(r));
function sizeOf(dir) {
  let n = 0;
  for (const e of (() => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; } })()) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += sizeOf(p); else if (e.isFile()) { try { n += fs.statSync(p).size; } catch (_) { /* disparu */ } }
  }
  return n;
}

// ---------- au démarrage du démon, avant tout autre chargement ----------
/** Déplace le contenu d'un dossier. Déjà présent à l'arrivée (reprise après une coupure, journal recréé par l'app entre-temps) : « first » garde celui-là. */
function move(from, to, keep = new Set(), first = false) {
  fs.mkdirSync(to, { recursive: true });
  for (const n of ls(from)) {
    if (keep.has(n)) continue;
    const a = path.join(from, n); const b = path.join(to, n);
    if (fs.lstatSync(b, { throwIfNoEntry: false })) { if (first) { rm(a); continue; } rm(b); }
    fs.renameSync(a, b);
  }
}
/** Dossiers du téléphone : remis à leur place s'ils n'y sont plus ; sinon dans le dossier des apps. */
function placeFolders(st) {
  for (const [name, dest] of Object.entries(st.folders || {})) {
    const src = path.join(NEW, 'dossiers', name); if (!fs.existsSync(src)) continue;
    if (ls(dest).length) { st.warnings.push(`${name} : le dossier ${dest} existe déjà, gardé tel quel`); continue; }
    try { fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true }); } catch (e) {
      const own = path.join(HOME, 'apps', name); const file = path.join(HOME, 'apps.json'); const apps = json(file, {});
      if (fs.existsSync(own) || !apps[name]) { st.warnings.push(`${name} : dossier ${dest} non restauré (${e.code || e.message})`); continue; }
      fs.cpSync(src, own, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      apps[name].dir = own; writeJson(file, apps);
      st.warnings.push(`${name} : ${dest} n’est pas accessible, l’app est maintenant dans ${own}`);
    }
  }
}
/** Échange l'ancien contenu et le nouveau. Coupure au milieu : repris au démarrage suivant. Échec : tout est remis comme avant. */
function swap() {
  const st = json(STATE, null);
  if (!st || !['out', 'in'].includes(st.phase)) { if (!st) { try { rm(WORK); } catch (_) { /* au prochain démarrage */ } } return; }
  const list = Object.entries(roots()).filter(([r]) => fs.existsSync(path.join(NEW, r)));
  const keep = (r) => (r === 'droidnode' ? STAY : undefined);
  const phase = (p) => { st.phase = p; writeJson(STATE, st); };
  st.warnings = st.warnings || [];
  try {
    if (st.phase === 'out') { for (const [r, dir] of list) move(dir, path.join(OLD, r), keep(r), true); phase('in'); }
    for (const [r, dir] of list) move(path.join(NEW, r), dir);
    placeFolders(st);
    phase('bases');
  } catch (e) {
    try {
      for (const [r, dir] of list) { if (st.phase === 'in') move(dir, path.join(NEW, r), keep(r)); move(path.join(OLD, r), dir); }
      st.error = `Restauration annulée, rien n’a changé (${e.message})`; phase('failed');
    } catch (x) { console.error(`Restauration interrompue (${e.message} ; ${x.message}) : reprise au prochain démarrage`); }
  }
}

class FullBackup {
  constructor({ manager, stacks, sync, version, restart, onCreate = null }) {
    Object.assign(this, { manager, stacks, sync, version, restart, onCreate, job: null });
    manager.held = new Set();
    for (const f of ls(DIR)) if (/^\..*\.part$/.test(f)) rm(path.join(DIR, f)); // copie interrompue
  }

  // ---------- travail en cours (un seul à la fois), suivi par l'interface ----------
  run(kind, fn) {
    if (this.job && this.job.state === 'running') throw err('Une sauvegarde ou une restauration est déjà en cours', 409);
    const job = this.job = { kind, state: 'running', step: 'Préparation', done: 0, total: 0, startedAt: Date.now() };
    const log = require('./logger');
    this.running = (async () => {
      try { job.result = await fn(job); job.state = 'done'; } catch (e) {
        job.state = 'error'; job.error = e.code === 'ENOSPC' ? 'Plus assez de place sur l’appareil : libérez de l’espace, puis recommencez' : e.message;
        log.error('sauvegarde', `${kind === 'create' ? 'Sauvegarde complète' : 'Restauration'} : ${job.error}`);
      }
    })();
    return job;
  }
  cancel() { if (this.job && this.job.state === 'running') this.job.cancelled = true; return { ok: true }; }
  stop() { this.closing = true; this.cancel(); }
  check(job) { if (job.cancelled) throw err('Annulée'); }
  view() {
    return { job: this.job, restored: require('./settings').get('restored', null), previous: fs.existsSync(BEFORE) };
  }

  /** Apps à arrêter ensemble (une stack entière, ou une app seule), avec leurs dossiers. */
  groups() {
    const m = this.manager; const out = {};
    for (const [name, a] of Object.entries(m.apps)) {
      const stack = a.stack && this.stacks.stacks[a.stack] ? a.stack : null;
      const g = out[stack ? `s:${stack}` : `a:${name}`] ||= { name: stack || name, stack, apps: [], dirs: [], folders: {} };
      g.apps.push(name);
      if (inside(a.dir, HOME) && a.dir !== HOME) g.dirs.push(raw(path.relative(HOME, a.dir))); else g.folders[name] = a.dir;
    }
    for (const g of Object.values(out)) if (g.stack) {
      if (fs.existsSync(path.join(HOME, 'stacks', g.stack))) g.dirs.push(raw(`stacks/${g.stack}`));
      const order = this.stacks.stacks[g.stack].order || []; const rank = (n) => order.indexOf(m.apps[n].service);
      g.apps.sort((a, b) => rank(a) - rank(b));
    }
    return Object.values(out);
  }
  alive(n) { const rt = this.manager.runtime(n); return !!rt.child || rt.status === 'restarting'; }

  /** Arrête le groupe, exécute fn, puis relance ce qui tournait. */
  async still(g, fn) {
    const m = this.manager; const was = g.apps.filter((n) => m.apps[n] && this.alive(n));
    const key = this.sync && this.sync.keyOf(g.apps[0]);
    for (const n of g.apps) m.held.add(n);
    try {
      for (const n of [...was].reverse()) { m.sys(n, 'Sauvegarde : arrêt le temps de la copie'); await m.stop(n); }
      return await (key ? this.sync.unit(key).exclusive(fn) : fn());
    } finally {
      for (const n of g.apps) m.held.delete(n);
      const again = this.closing ? [] : was.filter((n) => m.apps[n]);
      if (g.stack) { const svcs = new Set(again.map((n) => m.apps[n].service)); if (svcs.size) this.stacks.startServices(g.stack, svcs).catch(() => {}).finally(() => { delete this.stacks.busy[g.stack]; }); } else for (const n of again) m.start(n).catch((e) => m.sys(n, `Relance après la sauvegarde : ${e.message}`));
    }
  }

  // ---------- création ----------
  /** auto : début du nom d'une sauvegarde automatique (autobackup.js). */
  create({ cloud = false, auto = null } = {}) {
    const busy = Object.keys(this.manager.apps).find((n) => this.manager.runtime(n).busy);
    if (busy) throw err(`« ${busy} » est en cours de modification (${this.manager.runtime(busy).busy}) : réessayez juste après`, 409);
    return this.run('create', (job) => this.write(job, cloud, auto));
  }
  async write(job, cloud, auto = null) {
    const { postgres } = require('./postgres'); const log = require('./logger');
    const m = this.manager; m.save();
    const groups = this.groups(); const warnings = [];
    const claimed = new Set(groups.flatMap((g) => g.dirs));
    const top = roots(); const homeSkip = (r) => LEAVE.has(r) || /^[^/]+\.tmp$/.test(r) || claimed.has(r);
    const own = (d) => (r) => r !== d && claimed.has(r);
    const unread = (where) => (rel, e) => warnings.push(`${where}/${Buffer.from(rel, 'latin1')} : illisible (${e.code || e.message})`);
    for (const g of groups) for (const [n, d] of Object.entries(g.folders)) {
      if (!fs.existsSync(d)) { warnings.push(`${n} : dossier introuvable (${d})`); delete g.folders[n]; } else if (inside(HOME, d) || /^\/(sdcard|storage(\/[^/]+){0,2})?\/?$/.test(d)) { warnings.push(`${n} : ${d} est un stockage entier, il n’est pas copié`); delete g.folders[n]; }
    }
    // dossiers du téléphone montés dans un conteneur (photos, musique…) : ils n'appartiennent pas à StackDroid
    const containers = require('./containers');
    for (const n of Object.keys(m.apps)) if (m.apps[n].container) for (const v of containers.volumes(m.apps[n])) if (!v.named && !inside(v.host, HOME)) warnings.push(`${n} : le dossier du téléphone ${v.host} n’est pas copié`);

    job.step = 'Calcul de la taille';
    const parts = [...Object.entries(top).map(([r, base]) => ({ r, base, rel: '', skip: r === 'droidnode' ? homeSkip : () => false })),
      ...groups.flatMap((g) => [...g.dirs.map((d) => ({ g, r: 'droidnode', base: HOME, rel: d, skip: own(d) })), ...Object.entries(g.folders).map(([n, d]) => ({ g, r: `dossiers/${n}`, base: d, rel: '', skip: () => false }))])];
    let i = 0;
    for (const p of parts) for await (const e of walk(p.base, p.rel, p.skip, () => {})) { if (e.st.isFile()) job.total += e.st.size; if (++i % 500 === 0) { this.check(job); await tick(); } }

    fs.mkdirSync(DIR, { recursive: true });
    if (auto) { const s = fs.statfsSync(DIR); if (s.bavail * s.bsize < job.total) throw err(`pas assez de place (il faut ${go(job.total)} libres)`, 507); }
    const createdAt = new Date().toISOString(); const file = `${auto || 'complete-'}${createdAt.replace(/:/g, '-').replace(/\..+$/, '')}.dnbackup`;
    const part = path.join(DIR, `.${file}.part`); const sql = path.join(HOME, 'tmp', `bases-${process.pid}`);
    const out = new Writer(part); const databases = [];
    const copy = async (p) => {
      for await (const e of walk(p.base, p.rel, p.skip, unread(p.r))) {
        this.check(job);
        const name = raw(p.r) + (e.rel ? `/${e.rel}` : ''); let r;
        try { r = await out.add(name, e.path, e.st, (n) => { job.done += n; }); } catch (x) { if (out.failed || !['EACCES', 'ENOENT', 'EPERM'].includes(x.code)) throw x; unread(p.r)(e.rel, x); }
        if (r === 'changed' && !/^droidnode\/(logs\/|history\.json)/.test(name)) warnings.push(`${Buffer.from(name, 'latin1')} : modifié pendant sa copie`);
        if (++i % 200 === 0) await tick();
      }
    };
    const dump = async (d) => {
      const f = path.join(sql, `${databases.length}.sql`);
      await postgres.dumpTo(d.db, f);
      await out.add(`bases/${databases.length}.sql`, f, fs.lstatSync(f)); fs.rmSync(f);
      databases.push({ ...d, file: `${databases.length}.sql` });
    };
    try {
      const home = [...new Set([HOME, fs.realpathSync(HOME)])];
      const apps = Object.fromEntries(Object.entries(m.apps).map(([n, a]) => [n, { dir: inside(a.dir, HOME) ? path.relative(HOME, a.dir) : null, stack: a.stack || null, repo: a.repo || null, image: a.container ? (a.container.ref || a.container.build && 'construite ici') || null : null, database: !!(a.database && a.database.enabled) }]));
      await out.data('stackdroid.json', Buffer.from(JSON.stringify({ droidnode: 'backup', format: 2, version: this.version, createdAt, arch: process.arch, home, size: job.total, apps }, null, 2)));
      job.step = 'Réglages et fichiers communs';
      for (const p of parts.filter((x) => !x.g)) await copy(p);
      // bases : toutes, même celles d'apps supprimées
      let dbs = [];
      if (fs.existsSync(path.join(HOME, 'postgres', 'data', 'PG_VERSION'))) {
        if (postgres.available()) { await postgres.ensure(); fs.mkdirSync(sql, { recursive: true }); dbs = await postgres.databases(); } else warnings.push('PostgreSQL est indisponible : ses bases ne sont pas copiées');
      }
      for (const g of groups) {
        const mine = dbs.filter((d) => g.apps.some((n) => m.apps[n] && m.apps[n].database && m.apps[n].database.db === d.db));
        job.step = g.name;
        await this.still(g, async () => {
          for (const p of parts) if (p.g === g) await copy(p);
          for (const d of mine) await dump({ ...d, app: g.apps.find((n) => m.apps[n].database && m.apps[n].database.db === d.db) });
        });
        dbs = dbs.filter((d) => !mine.includes(d));
      }
      for (const d of dbs) await dump({ ...d, app: null });
      const roles = databases.length ? await postgres.roles() : [];
      const folders = Object.assign({}, ...groups.map((g) => g.folders));
      await out.data('fin.json', Buffer.from(JSON.stringify({ entries: out.entries, bytes: out.bytes, databases, roles, folders, warnings }, null, 2)));
      await out.end();
      // relecture complète : un fichier incomplet ou illisible n'est jamais présenté comme une sauvegarde
      job.step = 'Vérification du fichier'; job.done = 0; job.total = out.bytes;
      await this.verify(part, job);
      fs.renameSync(part, path.join(DIR, file));
    } catch (e) { await out.abort(); fs.rmSync(part, { force: true }); throw e; } finally { rm(sql); }
    const size = fs.statSync(path.join(DIR, file)).size;
    log.info('sauvegarde', `${file} : complète, ${Object.keys(m.apps).length} app(s), ${databases.length} base(s), ${out.entries} fichiers, ${go(size)}${warnings.length ? ` — ${warnings.join(' ; ')}` : ''}`);
    const result = { file, path: path.join(DIR, file), size, warnings, entries: out.entries, databases: databases.length };
    if (cloud && this.onCreate) {
      job.step = 'Envoi en ligne'; job.total = 0;
      try { const r = await this.onCreate(file, path.join(DIR, file), {}); if (r) result.cloud = { sent: true, encrypted: r.encrypted }; } catch (e) { result.cloud = { sent: false, error: e.message }; }
    }
    return result;
  }

  async verify(file, job) {
    const r = new Reader(file); let n = 0; let end = null; let e;
    try { while ((e = await r.next())) { this.check(job); if (e.name === 'fin.json') end = JSON.parse(await r.content()); else n++; job.done = r.read; } } finally { r.close(); }
    if (!end || end.entries !== n) throw err('Fichier de sauvegarde incomplet : copiez-le à nouveau');
    return end;
  }

  // ---------- lecture ----------
  /** Description d'une sauvegarde complète, ou null si le fichier est d'un autre format. */
  static async info(file) {
    const r = new Reader(file);
    try { const e = await r.next(); return e && e.name === 'stackdroid.json' && e.size < 16 << 20 ? JSON.parse(await r.content()) : null; } catch (_) { return null; } finally { r.close(); }
  }
  static async need(file) {
    const i = await FullBackup.info(file);
    if (!i || i.droidnode !== 'backup') throw err('Ce fichier n’est pas une sauvegarde StackDroid');
    if (i.format !== 2) throw err('Cette sauvegarde vient d’une version plus récente de StackDroid : mettez l’app à jour');
    return i;
  }
  async preview(file) {
    const i = await FullBackup.need(file);
    return { full: true, createdAt: i.createdAt, version: i.version, arch: i.arch, compatible: i.arch === process.arch, size: i.size, secrets: true,
      apps: Object.entries(i.apps).map(([name, a]) => ({ name, exists: !!this.manager.apps[name], repo: a.repo, image: a.image, database: a.database, files: true })) };
  }

  /** Extrait la sauvegarde dans .restauration et la contrôle ; wanted(nom) : éléments voulus. */
  async stage(file, info, job, wanted = () => true) {
    if (info.arch !== process.arch) throw err(`Cette sauvegarde vient d’un appareil ${info.arch} et celui-ci est ${process.arch} : les programmes installés n’y fonctionneraient pas`);
    rm(WORK); fs.mkdirSync(NEW, { recursive: true, mode: 0o700 });
    const s = fs.statfsSync(WORK); const free = s.bavail * s.bsize;
    if (free < info.size * 1.1) throw err(`Pas assez de place : il faut ${go(info.size * 1.1)} libres, il y en a ${go(free)}`, 507);
    job.step = 'Lecture de la sauvegarde'; job.total = info.size;
    const r = new Reader(file); const real = new Set(['']); const dirs = []; let n = 0; let end = null; let e;
    // chemin toujours dans NEW, et jamais à travers un lien symbolique posé par l'archive elle-même
    const place = (name) => {
      const parts = name.replace(/\/$/, '').split('/');
      if (!['droidnode', 'home', 'npm-global', 'dossiers', 'bases'].includes(parts[0]) || parts.some((x) => !x || x === '.' || x === '..' || x.includes('\0'))) throw err('Fichier de sauvegarde invalide');
      for (let i = 1, d = ''; i < parts.length; i++) {
        d += (d && '/') + parts[i - 1]; if (real.has(d)) continue;
        let st = null; try { st = fs.lstatSync(at(NEW, d)); } catch (_) { /* à créer */ }
        if (!st) fs.mkdirSync(at(NEW, d)); else if (!st.isDirectory()) throw err('Fichier de sauvegarde invalide');
        real.add(d);
      }
      return { rel: parts.join('/'), out: at(NEW, parts.join('/')) };
    };
    const moved = (t) => { for (const h of info.home) { const o = raw(h); if (h !== HOME && (t === o || t.startsWith(`${o}/`))) return raw(HOME) + t.slice(o.length); } return t; };
    try {
      while ((e = await r.next())) {
        this.check(job); job.done = r.read;
        if (e.name === 'fin.json') { end = JSON.parse(await r.content()); continue; }
        n++;
        if (e.name === 'stackdroid.json' || !wanted(e.name)) continue;
        const { rel, out } = place(e.name);
        if (e.type === '5') { if (!real.has(rel)) { fs.mkdirSync(out); real.add(rel); } fs.chmodSync(out, 0o700); dirs.push([out, e]); continue; }
        if (real.has(rel)) throw err('Fichier de sauvegarde invalide');
        fs.rmSync(out, { force: true });
        if (e.type === '2') { fs.symlinkSync(Buffer.from(moved(e.link), 'latin1'), out); try { fs.lutimesSync(out, e.mtime, e.mtime); } catch (_) { /* sans importance */ } continue; }
        if (e.type === '1') {
          const src = place(e.link).out;
          if (!fs.lstatSync(src).isFile()) throw err('Fichier de sauvegarde invalide');
          try { fs.linkSync(src, out); } catch (_) { fs.copyFileSync(src, out); fs.chmodSync(out, e.mode); fs.utimesSync(out, e.mtime, e.mtime); } // liens durs interdits par Android
          continue;
        }
        const fd = fs.openSync(out, 'wx', 0o600);
        try { await r.body((b) => { for (let o = 0; o < b.length;) o += fs.writeSync(fd, b, o); }); fs.fchmodSync(fd, e.mode); fs.futimesSync(fd, e.mtime, e.mtime); } finally { fs.closeSync(fd); }
      }
    } finally { r.close(); }
    if (!end || end.entries !== n) throw err('Fichier de sauvegarde incomplet : copiez-le à nouveau');
    // droits et dates des dossiers en dernier (un dossier peut être en lecture seule)
    for (const [d, x] of dirs.reverse()) { fs.utimesSync(d, x.mtime, x.mtime); fs.chmodSync(d, x.mode); }
    const base = path.join(NEW, 'droidnode');
    for (const f of ls(base)) if (f.endsWith('.json')) {
      const p = path.join(base, f); const t = fs.readFileSync(p, 'utf8'); let u = t;
      for (const h of info.home) if (h !== HOME) u = u.replaceAll(JSON.stringify(h).slice(1, -1) + '/', JSON.stringify(HOME).slice(1, -1) + '/');
      if (u !== t) fs.writeFileSync(p, u, { mode: 0o600 });
    }
    return end;
  }

  // ---------- restauration ----------
  /**
   * mode « replace » : StackDroid redevient exactement celui de la sauvegarde (l'état actuel est mis de côté).
   * mode « missing » : seules les apps absentes sont ajoutées, avec leurs données.
   * clone : l'ancien appareil continue à servir ; celui-ci ne reprend ni son lien, ni ses synchronisations, ni ses tunnels.
   */
  async restore(file, { mode = 'missing', clone = false } = {}) {
    const info = await FullBackup.need(file);
    return this.run('restore', async (job) => {
      try { return await (mode === 'replace' ? this.replace(file, info, job, clone) : this.addMissing(file, info, job)); } catch (e) { if (!fs.existsSync(STATE)) rm(WORK); throw e; }
    });
  }
  async replace(file, info, job, clone) {
    const end = await this.stage(file, info, job); const base = path.join(NEW, 'droidnode');
    if (!json(path.join(base, 'apps.json'), null) && Object.keys(info.apps).length) throw err('Fichier de sauvegarde invalide : liste des apps absente');
    if (clone) {
      for (const f of ['link.json', 'sync.json', 'sync']) rm(path.join(base, f));
      const c = json(path.join(base, 'settings.json'), null); // sa propre sauvegarde automatique, avec son propre nom
      if (c) { delete c.autoFull; delete c.autoFullState; writeJson(path.join(base, 'settings.json'), c); }
      const t = json(path.join(base, 'tunnels.json'), null);
      if (t) { for (const c of Object.values(t.tunnels || {})) c.enabled = false; writeJson(path.join(base, 'tunnels.json'), t); }
    }
    job.step = 'Redémarrage de StackDroid';
    writeJson(STATE, { phase: 'out', createdAt: info.createdAt, version: info.version, apps: Object.keys(info.apps).length, databases: end.databases, roles: end.roles, folders: end.folders, warnings: end.warnings, fresh: !Object.keys(this.manager.apps).length });
    setTimeout(() => this.restart(), 300);
    return { restarting: true };
  }
  async addMissing(file, info, job) {
    const { postgres } = require('./postgres'); const m = this.manager;
    const names = Object.keys(info.apps).filter((n) => !m.apps[n]);
    if (!names.length) throw err('Toutes les apps de cette sauvegarde sont déjà là');
    const stacks = new Set(names.map((n) => info.apps[n].stack).filter((s) => s && !this.stacks.stacks[s]));
    const want = [...names.map((n) => (info.apps[n].dir ? `droidnode/${info.apps[n].dir}` : `dossiers/${n}`)), ...[...stacks].map((s) => `droidnode/stacks/${s}`), 'droidnode/apps.json', 'droidnode/stacks.json', 'bases'].map(raw);
    const end = await this.stage(file, info, job, (n) => want.some((w) => n === w || n.startsWith(`${w}/`)));
    const conf = json(path.join(NEW, 'droidnode', 'apps.json'), {}); const sconf = json(path.join(NEW, 'droidnode', 'stacks.json'), {}).stacks || {};
    const report = { apps: [], databases: 0, warnings: [] }; const base = path.join(NEW, 'droidnode');
    for (const s of stacks) if (sconf[s]) {
      const src = path.join(base, 'stacks', s); const dst = path.join(HOME, 'stacks', s);
      if (fs.existsSync(src) && !fs.existsSync(dst)) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.renameSync(src, dst); }
      this.stacks.stacks[s] = sconf[s]; this.stacks.save();
    }
    for (const n of names) {
      job.step = n;
      try {
        const a = conf[n]; if (!a || m.apps[n]) throw new Error('absente du fichier, ou déjà recréée');
        const src = info.apps[n].dir ? path.join(base, info.apps[n].dir) : path.join(NEW, 'dossiers', n);
        const dst = info.apps[n].dir ? path.join(HOME, info.apps[n].dir) : a.dir;
        if (ls(dst).length) { if (info.apps[n].dir) throw new Error(`le dossier ${dst} existe déjà`); } else {
          fs.mkdirSync(path.dirname(dst), { recursive: true }); try { fs.rmdirSync(dst); } catch (_) { /* absent */ }
          try { fs.renameSync(src, dst); } catch (e) { if (e.code !== 'EXDEV') throw e; fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true }); }
        }
        const d = end.databases.find((x) => x.app === n);
        if (d) {
          if (!postgres.available()) throw new Error('PostgreSQL indisponible');
          await postgres.ensure();
          if ((await postgres.databases()).some((x) => x.db === d.db)) report.warnings.push(`${n} : la base ${d.db} existe déjà, gardée telle quelle`);
          else { await postgres.addRoles(end.roles.filter((x) => x.name === d.owner)); report.warnings.push(...await postgres.load(d, path.join(NEW, 'bases', d.file))); report.databases++; }
        }
        m.apps[n] = a; m.save(); m.scheduleAutoUpdate(n); m.scheduleSync(n); report.apps.push(n);
      } catch (e) { report.warnings.push(`${n} : non restaurée (${e.message})`); }
    }
    rm(WORK);
    for (const n of report.apps) if (m.apps[n].autostart && !m.apps[n].stack) m.start(n).catch((e) => m.sys(n, e.message));
    for (const s of stacks) { const l = report.apps.filter((n) => m.apps[n].stack === s && m.apps[n].autostart); if (l.length) this.stacks.start(s).catch(() => {}); }
    require('./logger').info('sauvegarde', `Apps ajoutées depuis ${path.basename(file)} : ${report.apps.join(', ') || 'aucune'}${report.warnings.length ? ` — ${report.warnings.join(' ; ')}` : ''}`);
    return report;
  }

  /** Suite de swap(), une fois l'API ouverte et avant le démarrage des apps : bases PostgreSQL, puis bilan. */
  async finish() {
    const st = json(STATE, null); if (!st) return;
    const settings = require('./settings'); const log = require('./logger'); const { postgres } = require('./postgres');
    if (st.phase === 'failed') { settings.set('restored', { at: new Date().toISOString(), error: st.error }); log.error('sauvegarde', st.error); rm(WORK); return; }
    if (st.phase !== 'bases') return;
    let lost = false;
    const all = Object.keys(this.manager.apps); for (const n of all) this.manager.held.add(n); // pas de démarrage avant leurs bases
    this.run('restore', async (job) => {
      const list = st.databases || [];
      if (list.length) {
        job.step = 'Bases de données';
        try {
          await postgres.ensure(); await postgres.addRoles(st.roles || []);
          for (const d of list) { try { st.warnings.push(...await postgres.load(d, path.join(NEW, 'bases', d.file))); } catch (e) { lost = true; st.warnings.push(`Base ${d.db} non restaurée (${e.message})`); } }
        } catch (e) { lost = true; st.warnings.push(`Bases PostgreSQL non restaurées (${e.message})`); }
      }
      return {};
    });
    await this.running;
    for (const n of all) this.manager.held.delete(n);
    if (lost) { const keep = path.join(HOME, 'bases-non-restaurees'); rm(keep); try { fs.renameSync(path.join(NEW, 'bases'), keep); st.warnings.push(`Copies SQL gardées dans ${keep}`); } catch (_) { /* déjà déplacées */ } }
    // rien à regretter si StackDroid était vide ; sinon l'ancien état reste disponible
    rm(BEFORE);
    if (!st.fresh && fs.existsSync(OLD)) fs.renameSync(OLD, BEFORE);
    settings.set('restored', { at: new Date().toISOString(), rollback: !!st.rollback, from: st.createdAt || null, version: st.version || null, apps: st.apps, databases: (st.databases || []).length, warnings: st.warnings });
    rm(WORK); this.job = null;
    log.info('sauvegarde', `${st.rollback ? 'Retour à l’état d’avant' : `Sauvegarde du ${st.createdAt} restaurée`}${st.warnings.length ? ` — ${st.warnings.join(' ; ')}` : ''}`);
  }

  /** Annule la dernière restauration : l'état d'avant revient, l'actuel est mis de côté à son tour. */
  rollback() {
    if (this.job && this.job.state === 'running') throw err('Une sauvegarde ou une restauration est en cours', 409);
    if (!fs.existsSync(BEFORE)) throw err('Il n’y a pas d’état précédent', 404);
    rm(WORK); fs.mkdirSync(WORK); fs.renameSync(BEFORE, NEW);
    writeJson(STATE, { phase: 'out', rollback: true, warnings: [] });
    setTimeout(() => this.restart(), 300);
    return { restarting: true };
  }
  previousSize() { return fs.existsSync(BEFORE) ? sizeOf(BEFORE) : 0; }
  forget({ previous = false } = {}) { if (previous) rm(BEFORE); require('./settings').set('restored', null); return { ok: true }; }
}

module.exports = { FullBackup, swap };
