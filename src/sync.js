'use strict';
// Synchronisation permanente d'une app (ou d'une stack) entre deux appareils StackDroid.
//
// Principe : l'app n'est ouverte que sur UN appareil à la fois (le « détenteur »), et l'autre copie se
// met à jour en continu. Ouvrir l'app sur l'autre appareil l'arrête ici, envoie les dernières données,
// puis la démarre là-bas. Aucune app ne voit donc ses données changer pendant qu'elle tourne.
//
// Rôles : l'appareil qui a le lien de l'autre (devices.js) est le « pilote » (driver) ; il fait tout,
// dans les deux sens, toutes les quelques secondes. L'autre (« guest ») ne fait que répondre : un seul
// lien suffit, et seul l'un des deux a besoin de pouvoir joindre l'autre.
//
// Qui a changé ? L'empreinte des données de chaque côté est gardée après chaque synchronisation (base).
//   un seul côté a changé  → il est envoyé à l'autre ;
//   les deux ont changé    → fichiers différents : fusionnés ; même fichier ou base de données : on
//                            demande (ou le plus récent gagne, au choix), l'autre version est gardée.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { HOME, APPS_DIR, loadConfig, writeJson } = require('./paths');
const { Unit, merge } = require('./sync-store');
const { addOptions, KEPT } = require('./backup');
const devices = require('./devices');
const containers = require('./containers');
const net = require('./net-type');
const settings = require('./settings');
const log = require('./logger');
const bus = require('./events');

const FILE = path.join(HOME, 'sync.json');
const TICK = Number(process.env.DROIDNODE_SYNC_MS) || 4000;
const SEEN_MS = TICK * 4;          // au-delà, l'autre appareil est considéré comme injoignable
const CONTACT_MS = TICK * 2;       // attente d'un signe de vie avant de démarrer sur les données locales
const OPEN_MS = Number(process.env.DROIDNODE_SYNC_OPEN_MS) || 15000; // au-delà, l'interface n'attend plus : l'app s'ouvrira toute seule
const PAUSE_TICK = TICK * 15;      // réseau mobile refusé d'un côté : essais espacés, presque sans données
const ONCE_MS = 10 * 60e3;         // « utiliser le réseau mobile cette fois »
const OP_WAIT = 20000;             // une opération longue répond « en cours » et se poursuit
const BATCH = 4 * 1024 * 1024;
const DEPS_RE = /(^|\/)(package(-lock)?\.json|requirements\.txt|pyproject\.toml|composer\.(json|lock)|Gemfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|pom\.xml)$/;
const CODE_RE = /\.(m?[jt]sx?|cjs|vue|svelte|astro|css|scss|html|go|rs|java|php|rb|py)$/i;
const KEY_RE = /^(app|stack):[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const OPS = ['ping', 'state', 'manifest', 'missing', 'commit', 'stop', 'start', 'grant'];

const err = (msg, status = 400, code) => Object.assign(new Error(msg), { status, ...(code ? { code } : {}) });
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const size1 = (n) => containers.fmt(n).replace('.', ',');
const ticketKnown = (s, key, ticket) => s.tickets.has(`${key} ${ticket}`);
const retry = (e) => e.code === 'BUSY' || e.code === 'CHANGED';

class Sync {
  constructor({ manager, stacks }) {
    Object.assign(this, { manager, stacks, units: {}, rt: {}, tickets: new Map() });
    try { this.recs = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { this.recs = {}; }
    manager.guard = (name) => this.guard(name);
    manager.syncView = (name) => { const k = this.keyOf(name); return k ? this.view(k) : null; };
  }
  save() { writeJson(FILE, this.recs); }

  // ---------- Wi-Fi seulement ----------
  /** 'any' : Wi-Fi et réseau mobile ; 'wifi' : rien ne part ni n'arrive sur le réseau mobile de cet appareil. */
  network() { return settings.get('syncNetwork') === 'wifi' ? 'wifi' : 'any'; }
  setNetwork(v) {
    if (!['any', 'wifi'].includes(v)) throw err('Choix invalide');
    settings.set('syncNetwork', v === 'wifi' ? 'wifi' : null); this.netChanged(); return this.overview();
  }
  onMobile() { return this.network() === 'wifi' && net.type() === 'mobile'; }
  paused(key) { return this.onMobile() && !(this.live(key).once > Date.now()); }
  overview() { return { device: devices.selfName(), devices: devices.names(), links: devices.links(), syncs: this.list(), network: this.network(), net: net.type(), paused: this.onMobile() }; }
  /** Retour du Wi-Fi ou réglage changé : on reprend sans attendre. */
  netChanged() {
    for (const k of Object.keys(this.recs)) {
      if (this.paused(k)) this.set(k, { state: 'paused', error: null }); else { if (this.live(k).state === 'paused') this.set(k, { state: 'starting' }); if (this.recs[k].role === 'driver') this.kick(k); else this.nudge(k).catch(() => {}); }
    }
  }
  /** L'appareil qui ne fait que répondre réveille l'autre (qui espace ses essais pendant une pause). */
  async nudge(key, once = false) {
    const r = this.get(key); if (!r.peerDevice || !devices.has(r.peerDevice)) return null;
    return devices.raw(r.peerDevice, 'POST', `/api/sync/units/${encodeURIComponent(key)}/wake`, { id: r.id, once }, 15000);
  }
  wake(key, { id, once } = {}) {
    const r = this.get(key); if (r.role !== 'driver' || r.id !== id) throw err('Synchronisation arrêtée sur l’autre appareil', 410);
    if (once) this.live(key).once = Date.now() + ONCE_MS;
    if (this.paused(key)) return { paused: true };
    this.kick(key); return { paused: false };
  }
  unit(key) { return this.units[key] || (this.units[key] = new Unit(key, this)); }
  live(key) { return this.rt[key] || (this.rt[key] = { state: 'starting', seen: 0 }); }
  get(key) { const r = this.recs[key]; if (!r) throw err('Cette app n’est pas synchronisée', 404); return r; }
  /** Clé de synchronisation d'une app : la sienne, ou celle de sa stack. null si aucune. */
  keyOf(name) { const a = this.manager.apps[name]; if (!a) return null; const k = a.stack && this.stacks.stacks[a.stack] ? `stack:${a.stack}` : `app:${name}`; return this.recs[k] ? k : null; }
  /** Synchronisée et ouverte sur l'autre appareil : les tâches planifiées ne tournent pas ici. */
  passive(name) { const k = this.keyOf(name); return !!k && this.recs[k].holder !== 'me'; }
  peer(rec) { return rec.role === 'driver' && devices.has(rec.device) ? devices.get(rec.device).name : rec.peerName; }

  view(key) {
    const r = this.get(key); const t = this.live(key); const online = Date.now() - t.seen < SEEN_MS + 2000;
    const settled = ['conflict', 'installing', 'error', 'paused'].includes(t.state);
    return {
      key, peer: this.peer(r), device: r.device || null, link: devices.linkState(r.device || t.device), holder: r.holder, state: online || settled ? t.state : 'offline', progress: t.progress || null, pct: (t.state === 'installing' ? this.installPct(key) : null) ?? t.pct ?? null, error: t.error || null, warn: t.warn || null,
      conflict: t.conflict || null, last: r.last || null, onConflict: r.onConflict || 'ask', outside: this.unit(key).outside(), kept: this.unit(key).kept(), peerRunning: !!t.peerRunning, opening: !!t.want,
    };
  }
  /** Avancement de l'installation de l'app ici, avant sa première copie. */
  installPct(key) {
    const u = this.unit(key); if (u.kind === 'stack') return this.stacks.progress(u.name);
    const rt = this.manager.rt[u.name]; return rt && rt.busy ? rt.progress : null;
  }
  list() { return Object.keys(this.recs).map((k) => this.view(k)); }
  set(key, patch) {
    const t = this.live(key); const was = `${t.state}|${t.error}|${t.warn}|${t.progress}|${t.pct}`;
    Object.assign(t, patch);
    if (was !== `${t.state}|${t.error}|${t.warn}|${t.progress}|${t.pct}`) for (const n of this.unit(key).members()) bus.changed(n);
  }
  say(key, msg) { const n = this.unit(key).members()[0]; if (n) this.manager.sys(n, msg); else log.info('synchro', `${key} : ${msg}`); }

  // ---------- l'app elle-même ----------
  running(key) { return this.unit(key).members().some((n) => { const rt = this.manager.runtime(n); return !!rt.child || rt.status === 'restarting'; }); }
  uptime(key) { return Math.max(0, ...this.unit(key).members().map((n) => { const rt = this.manager.runtime(n); return rt.child ? Date.now() - rt.startedAt : 0; })); }
  async stopUnit(key, why) {
    if (!this.running(key)) return;
    if (why) this.say(key, why);
    for (const n of this.unit(key).members().reverse()) await this.manager.stop(n);
  }
  async startUnit(key) {
    const u = this.unit(key);
    if (u.kind === 'stack') this.stacks.start(u.name).catch((e) => this.say(key, e.message));
    else await this.manager.start(u.name);
  }

  // ---------- démarrages ----------
  /** Appelé par manager.start() : attend la fin d'une écriture et refuse un démarrage automatique hors détenteur. */
  async guard(name) {
    const key = this.keyOf(name); if (!key) return;
    const r = this.recs[key];
    if (r.holder !== 'me') throw err(`Ouverte sur ${this.peer(r)} : touchez Démarrer pour la reprendre ici`, 409, 'ELSEWHERE');
    if (!this.live(key).inside) await this.freshen(key);
    if (r.role === 'guest' && this.live(key).peerRunning) throw err(`Ouverte sur ${this.peer(r)} : touchez Démarrer pour la reprendre ici`, 409, 'ELSEWHERE');
    await this.unit(key).lock;
    if (this.recs[key] && this.recs[key].holder !== 'me') throw err(`Ouverte sur ${this.peer(r)}`, 409);
    if (r.setup && !this.manager.apps[name].container) {
      delete r.setup; this.save();
      if (!this.needsSetup(this.manager.apps[name])) return;
      this.say(key, 'Le code a changé sur l’autre appareil : réinstallation avant le démarrage');
      await this.manager.reinstall(name);
    }
  }
  /** Une app Node.js sans dépendance ni build n'a rien à réinstaller. */
  needsSetup(app) {
    if (app.build) return true;
    try { const p = JSON.parse(fs.readFileSync(path.join(this.manager.cwd(app), 'package.json'), 'utf8')); return Object.keys({ ...p.dependencies, ...p.devDependencies }).length > 0; } catch (_) { return !['node', null, undefined].includes(app.lang); }
  }
  /** Contact perdu depuis un moment : l'app a pu servir ailleurs entre-temps, on se remet à jour d'abord. */
  async freshen(key) {
    const r = this.get(key); const t = this.live(key);
    if (!r.base || this.paused(key) || Date.now() - t.seen < SEEN_MS) return;
    if (r.role === 'driver') { this.kick(key); await this.waitFor(() => t.seen && Date.now() - t.seen < SEEN_MS && !t.syncing, CONTACT_MS); } else await this.waitFor(() => Date.now() - t.seen < SEEN_MS, CONTACT_MS);
  }
  async waitFor(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(100); } return !!fn(); }

  /**
   * Démarrage demandé à la main ici : l'app est fermée là-bas, ses dernières données arrivent, elle est à nous.
   * Si c'est long (première copie), rend { pending, message } : l'app s'ouvrira ici toute seule ensuite.
   */
  async acquire(key, { network = null } = {}) {
    const r = this.recs[key]; if (!r) return;
    const t = this.live(key);
    if (t.conflict) throw err('Les données ont changé sur les deux appareils : choisissez d’abord lesquelles garder (Réglages → Synchronisation)', 409);
    if (r.holder === 'me' && Date.now() - t.seen < SEEN_MS && !t.peerRunning) return;
    if (r.holder === 'me' && !t.peerRunning && (this.paused(key) || t.state === 'paused')) return;
    if (network === 'once') { t.once = Date.now() + ONCE_MS; this.set(key, { state: 'starting' }); }
    // réseau mobile refusé : ni données envoyées dans le dos, ni vieille copie ouverte sans le dire
    const choose = (who) => { throw Object.assign(err(`${who} est sur le réseau mobile, et la synchronisation est réglée sur « Wi-Fi seulement ».`, 409, 'METERED'), { last: r.last || null, peer: this.peer(r), stale: !!r.base || !!r.last }); };
    const stale = network === 'stale';
    if (this.paused(key) && !stale) choose('Cet appareil');
    if (!stale && r.role === 'guest' && (network === 'once' || Date.now() - t.seen > SEEN_MS / 2)) { const w = await this.nudge(key, network === 'once').catch(() => null); if (w && w.paused) { if (r.holder === 'me' && !t.peerRunning) return; choose(this.peer(r)); } }
    if (!stale && r.role === 'driver' && t.state === 'paused' && !network) choose(this.peer(r));
    // première copie pas finie, et ce sont nos données qui partent : rien à attendre
    if (r.role === 'driver' && !r.base && r.from !== 'peer' && r.holder === 'me') return;
    if (stale) { /* dernière copie d'ici, choisie en connaissance de cause */ } else if (r.role === 'driver') {
      try { await this.exclusive(key, () => this.handoff(key, 'me')); t.once = 0; return; } catch (e) {
        if (e.code === 'PAUSED') choose(this.peer(r));
        if (e.code !== 'OFFLINE') throw e;
      }
    } else if (await this.waitFor(() => Date.now() - t.seen < SEEN_MS, CONTACT_MS)) {
      if (r.holder === 'me' && !t.peerRunning) return;
      t.want = Date.now(); t.waiting = true;
      // le pilote donne signe de vie pendant tout le passage : silence prolongé = il a disparu
      const ok = await this.waitFor(() => !t.want || !this.recs[key] || t.conflict || Date.now() - t.seen > SEEN_MS, OPEN_MS) && !t.want;
      t.waiting = false;
      if (t.wantError) { const m = t.wantError; t.wantError = null; throw err(m, 409); }
      if (t.conflict) { t.want = 0; throw err('Les données ont changé sur les deux appareils : choisissez d’abord lesquelles garder (Réglages → Synchronisation)', 409); }
      if (ok) return;
      if (Date.now() - t.seen < SEEN_MS) {
        for (const n of this.unit(key).members()) bus.changed(n);
        return { pending: true, message: `Les données arrivent de ${this.peer(r)}${t.progress ? ` (${t.progress})` : ''}. L’app s’ouvrira ici toute seule à la fin, et se fermera là-bas.` };
      }
      t.want = 0;
    }
    if (network === 'once') throw err(`${this.peer(r)} ne répond pas : vérifiez que StackDroid y est ouvert`, 409);
    if (!r.base && (r.role === 'guest' ? r.empty : r.from === 'peer')) throw err(`Les données ne sont pas encore toutes arrivées, et ${this.peer(r)} est injoignable : ouvrez StackDroid là-bas`, 409);
    // autre appareil injoignable : on travaille sur la dernière copie, la suite se règle au retour du contact
    this.say(key, `${stale ? 'Réseau mobile' : `${this.peer(r)} est injoignable`} : démarrage avec les données ${r.last ? `du ${new Date(r.last).toLocaleString('fr-FR')}` : 'locales'}`);
    r.holder = 'me'; this.save();
    t.peerRunning = false; // ce qu'on savait de lui date d'avant sa disparition : cela ne doit pas bloquer l'app ici
  }

  // ---------- réponses à l'autre appareil (et appels directs du pilote sur lui-même) ----------
  async state(key, { fresh = false } = {}) {
    const u = this.unit(key); const t = this.live(key); const r = this.get(key);
    const out = { exists: u.exists() && !!u.members().length, arch: process.arch, now: Date.now(), running: this.running(key), uptime: this.uptime(key), holder: r.holder, applied: r.applied || null };
    if (r.role === 'guest') Object.assign(out, { want: !!t.want, resolve: t.resolve || null });
    const apps = u.members().map((n) => this.manager.apps[n]);
    const failed = apps.find((a) => a.installError);
    if (t.installError || failed) out.installError = t.installError || failed.installError;
    const busy = u.members().map((n) => this.manager.runtime(n).busy).find(Boolean);
    if (!out.exists || t.installing || busy) return { ...out, installing: !!(t.installing || busy || !out.exists), pct: this.installPct(key) };
    out.rev = apps.map((a) => (a.container ? a.container.ref : a.git ? this.head(a) : '')).join(' ');
    try { const m = await u.exclusive(() => u.scan({ fresh })); Object.assign(out, { hash: m.hash, latest: m.latest, native: u.native(m) }); } catch (e) { if (!retry(e)) throw e; out.busy = true; }
    return out;
  }
  head(a) { try { const h = fs.readFileSync(path.join(a.dir, '.git', 'HEAD'), 'utf8').trim(); return h.startsWith('ref: ') ? fs.readFileSync(path.join(a.dir, '.git', h.slice(5)), 'utf8').trim() : h; } catch (_) { return ''; } }

  async op(key, op, a = {}) {
    const u = this.unit(key); const r = this.get(key); const t = this.live(key);
    if (op === 'ping') return { want: !!t.want };
    if (op === 'state') return this.state(key, a);
    if (op === 'manifest') return u.exclusive(() => u.scan({ fresh: true }));
    if (op === 'missing') return { missing: u.missing(a.manifest) };
    if (op === 'stop') { await this.stopUnit(key, a.why); return {}; }
    if (op === 'start') { await this.startUnit(key); return {}; }
    if (op === 'grant') {
      r.holder = a.holder === 'you' ? 'me' : 'peer'; this.save();
      const wanted = t.want; const waiting = t.waiting; t.want = 0; t.once = 0;
      // demande faite il y a longtemps (l'interface n'attend plus) : l'app démarre quand même
      if (wanted && r.holder === 'me' && !waiting) this.startUnit(key).catch((e) => this.say(key, e.message));
      return {};
    }
    // commit
    return u.exclusive(async () => {
      const res = await u.commit(a.manifest, { expect: a.expect, keep: a.keep || null });
      r.applied = { from: a.manifest.hash, to: res.hash }; r.last = new Date().toISOString();
      const app = u.kind === 'app' && this.manager.apps[u.name];
      if (app && !app.container && res.changed.some((p) => DEPS_RE.test(p) || (app.build && CODE_RE.test(p)))) r.setup = true;
      delete r.empty; this.save(); this.manager.sqliteCache = {};
      return { hash: res.hash };
    });
  }

  /** Requête de l'autre appareil. Une opération longue répond { pending } et se reprend avec son ticket. */
  async serve(key, { id, op, args, ticket, status } = {}, from = null) {
    const r = this.recs[key];
    if (!r || r.role !== 'guest' || r.id !== id) throw err('Synchronisation arrêtée sur l’autre appareil', 410, 'GONE');
    if (!OPS.includes(op) || typeof ticket !== 'string') throw err('Opération inconnue');
    const t = this.live(key);
    // demande d'ouverture restée sans nouvelles de l'autre : oubliée, l'app ne doit pas s'ouvrir des heures après
    if (t.want && !t.waiting && Date.now() - t.seen > Math.max(120000, SEEN_MS)) t.want = 0;
    t.seen = Date.now(); if (from) { t.device = from; if (r.peerDevice !== from) { r.peerDevice = from; this.save(); } }
    if (status && status.once) t.once = Math.max(t.once || 0, Date.now() + TICK * 4);
    // Wi-Fi seulement ici : on ne fait que finir un passage déjà commencé (aucune donnée n'arrive plus)
    if (this.paused(key) && ['state', 'manifest', 'missing'].includes(op) && !ticketKnown(this, key, ticket)) { this.set(key, { state: 'paused', error: null, progress: null, pct: null }); throw err('Réseau mobile : synchronisation en pause', 409, 'PAUSED'); }
    if (status) {
      const { conflict, resolved, wantError, onConflict, peerRunning, ...s } = status;
      if (conflict && !t.conflict) this.alert(key);
      t.conflict = conflict ? { me: conflict.peer, peer: conflict.me } : null; t.peerRunning = !!peerRunning;
      if (resolved) t.resolve = null;
      if (wantError && t.want) { t.want = 0; if (t.waiting) t.wantError = wantError; else { this.say(key, `Ouverture ici impossible : ${wantError}`); bus.emitEvent('sync-open', this.unit(key).members()[0], `« ${this.unit(key).name} » n’a pas pu s’ouvrir ici : ${wantError}`, { level: 'warn', notify: true }); } }
      if (onConflict) r.onConflict = onConflict;
      this.set(key, { state: s.state, progress: s.progress || null, pct: s.pct ?? null, error: s.error || null, warn: s.warn || null });
    }
    const k = `${key} ${ticket}`;
    let job = this.tickets.get(k);
    if (!job) {
      job = this.op(key, op, args || {}).then((value) => ({ value }), (error) => ({ error }));
      this.tickets.set(k, job); job.then(() => setTimeout(() => this.tickets.delete(k), 60000).unref());
    }
    const done = await Promise.race([job, sleep(OP_WAIT)]);
    t.seen = Date.now();
    if (!done) return { pending: true };
    this.tickets.delete(k);
    if (done.error) throw done.error;
    return done.value;
  }
  guest(key, id) { const r = this.recs[key]; if (!r || r.role !== 'guest' || r.id !== id) throw err('Synchronisation arrêtée sur l’autre appareil', 410, 'GONE'); if (this.paused(key)) throw err('Réseau mobile : synchronisation en pause', 409, 'PAUSED'); this.live(key).seen = Date.now(); return this.unit(key); }

  /** Première demande de l'autre appareil : accepte, et installe l'app si elle n'est pas ici. */
  async accept({ key, id, peerName, conf, from, onConflict } = {}) {
    if (!KEY_RE.test(key || '') || typeof id !== 'string' || !conf) throw err('Demande invalide');
    if (id === '' || this.recs[key]) throw err(`« ${key.split(':')[1]} » est déjà synchronisée avec ${this.peer(this.recs[key] || {}) || 'un autre appareil'} : arrêtez d’abord cette synchronisation là-bas`, 409);
    const u = this.unit(key); const had = u.exists();
    if (!had && from === 'peer') throw err('Cette app n’est pas installée sur l’autre appareil', 409);
    if (!had && u.kind === 'app' && this.manager.apps[u.name]) throw err('Nom déjà pris sur l’autre appareil', 409);
    if (had && u.kind === 'app' && !!this.manager.apps[u.name].container !== !!conf.app.container) throw err(`Une autre app s’appelle déjà « ${u.name} » sur l’autre appareil`, 409);
    this.recs[key] = { role: 'guest', id, peerName: String(peerName || 'l’autre appareil').slice(0, 40), holder: 'peer', onConflict: onConflict === 'newest' ? 'newest' : 'ask', ...(had ? {} : { empty: true }), createdAt: new Date().toISOString() };
    this.save();
    const t = this.rt[key] = { state: 'installing', seen: Date.now() };
    if (!had) {
      t.installing = true;
      // une à la fois : « tout synchroniser » peut demander dix installations d'un coup
      this.installs = (this.installs || Promise.resolve()).then(() => (this.recs[key] ? this.install(u, conf) : null)); const mine = this.installs; this.installs = mine.catch(() => {});
      mine.catch((e) => { t.installError = e.message; log.error('synchro', `${key} : ${e.message}`); }).finally(() => { t.installing = false; });
    }
    log.info('synchro', `« ${u.name} » synchronisée avec ${this.recs[key].peerName}`);
    return { had, arch: process.arch, name: devices.selfName() };
  }
  conf(key) {
    const u = this.unit(key);
    if (u.kind === 'stack') { const s = this.stacks.get(u.name); return { stack: { compose: s.compose, variables: s.variables || {}, catalog: s.catalog || null, ...(s.git && !s.edited ? { repo: s.git.repo, branch: s.git.branch, file: s.git.file } : {}) } }; }
    const app = JSON.parse(JSON.stringify(this.manager.get(u.name)));
    for (const k of ['installError', 'history', 'webhook', 'stack', 'service', 'dir']) delete app[k];
    if (app.database) app.database = { enabled: !!app.database.enabled };
    return { app };
  }
  async install(u, conf) {
    if (conf.stack) {
      await this.stacks.create({ ...conf.stack, name: u.name, start: false });
      if (this.stacks.creating) await this.stacks.creating;
      const s = this.stacks.stacks[u.name]; if (s && s.state === 'error') throw err(s.error);
      return;
    }
    const c = conf.app; const m = this.manager; const opts = addOptions(u.name, c);
    if (c.container) { if (c.container.build && c.container.build.dir && !c.catalog) throw err('Ce conteneur est construit depuis un dossier du téléphone : installez-le d’abord sur l’autre appareil', 409); await m.add(opts); } else if (c.repo) await m.add({ ...opts, repo: c.repo }); else {
      // app sans dépôt : son dossier arrive avec la première copie, l'installation se fait au premier démarrage
      const dir = path.join(APPS_DIR, u.name); await m.freeAppDir(u.name, dir); fs.mkdirSync(dir, { recursive: true });
      await m.add({ ...opts, dir, build: '', root: c.root || '', script: c.script || 'npm start', install: false });
      const app = m.apps[u.name]; app.build = c.build; app.lang = c.lang;
      if (c.source && c.source.type !== 'local') app.source = c.source;
      if (c.build) this.recs[u.key].setup = true;
    }
    const app = m.apps[u.name];
    for (const k of KEPT) if (c[k] !== undefined && !['source', 'autoSync'].includes(k)) app[k] = c[k];
    if (c.database) { app.database = c.database; await m.prepareDatabase(app); }
    m.save();
  }

  // ---------- pilote ----------
  /** Appel d'une opération : ici, ou là-bas. */
  side(key, who, extra = {}) {
    const r = this.get(key);
    if (who === 'me') return { who, call: (op, a) => this.op(key, op, a), get: (l) => this.unit(key).getChunks(l), put: (b) => this.unit(key).putChunks(b) };
    const p = `/api/sync/units/${encodeURIComponent(key)}`;
    const net = async (fn) => {
      try { const v = await fn(); this.live(key).seen = Date.now(); return v; } catch (e) {
        if (e.code === 'GONE' || e.code === 'OLD' || e.status === 401) throw e;
        if (!e.answered) throw err(`${this.peer(r)} est injoignable`, 502, 'OFFLINE');
        throw e;
      }
    };
    return {
      who,
      call: async (op, args) => {
        const ticket = crypto.randomBytes(8).toString('hex'); let first = true;
        for (;;) {
          const v = await net(() => devices.raw(r.device, 'POST', `${p}/op`, { id: r.id, op, ticket, ...(first ? { args } : {}), ...extra }, op === 'state' && first ? 30000 : 60000));
          first = false; if (!v.pending) return v;
        }
      },
      get: (l) => net(() => devices.raw(r.device, 'POST', `${p}/chunks/get?id=${r.id}`, { list: l })),
      put: (b) => net(() => devices.raw(r.device, 'POST', `${p}/chunks/put?id=${r.id}`, b)),
    };
  }
  /** once : joint aussi les nouvelles à ne donner qu'une fois (réponse à une demande). */
  status(key, once = true) { const t = this.live(key); const r = this.get(key); const s = { state: t.state, progress: t.progress, pct: t.pct, error: t.error, warn: t.warn, conflict: t.conflict || null, onConflict: r.onConflict, peerRunning: this.running(key), ...(t.once > Date.now() ? { once: true } : {}) }; if (!once) return s; if (t.resolved) { s.resolved = true; t.resolved = false; } if (t.wantError) { s.wantError = t.wantError; t.wantError = null; } return s; }
  exclusive(key, fn) { const t = this.live(key); const p = (t.lock || Promise.resolve()).then(async () => { t.syncing = true; try { return await fn(); } finally { t.syncing = false; } }); t.lock = p.catch(() => {}); return p; }

  /** Envoie les données de src vers dst (seulement ce qui manque), puis les met en place d'un coup. */
  async transfer(key, src, dst, S, D, { keep = null, manifest = null, other = null } = {}) {
    const t = this.live(key); const r = this.get(key); const t0 = Date.now();
    const m = manifest || await src.call('manifest', {});
    if ((S.native || D.native) && S.arch !== D.arch) throw err(`Cette base de données ne peut pas passer d’un appareil ${S.arch} à un appareil ${D.arch}`, 409);
    const size = {}; for (const f of [...Object.values(m.files), ...Object.values(m.pg)]) f.c.forEach((h, i) => { size[h] = Math.min(1048576, f.s - i * 1048576); });
    const { missing } = await dst.call('missing', { manifest: m });
    const total = missing.reduce((n, h) => n + size[h], 0); let done = 0;
    // première copie : part de l'app déjà là-bas (une reprise ne repart pas de zéro) ; ensuite, part du transfert
    const whole = r.base ? total : Object.values(size).reduce((a, b) => a + b, 0);
    const step = (text) => {
      const pct = Math.max(r.base ? 0 : t.pct || 0, Math.min(99, Math.floor((100 * (whole - total + done)) / whole)));
      if (total > BATCH && (pct !== t.pct || text)) this.set(key, { state: 'syncing', pct, progress: text || `${pct} %, ${size1(whole - total + done)} sur ${size1(whole)}` });
    };
    for (let i = 0; i < missing.length;) {
      if (this.paused(key)) throw err('Réseau mobile : synchronisation en pause', 409, 'PAUSED');
      const l = []; let n = 0;
      while (i < missing.length && l.length < 500 && (!l.length || n + size[missing[i]] <= BATCH)) { l.push(missing[i]); n += size[missing[i]]; i++; }
      step();
      await dst.put(await src.get(l)); done += n;
    }
    step('mise en place');
    const wasRunning = D.running; let res;
    if (wasRunning) {
      await dst.call('stop', { why: `Mise à jour des données depuis ${dst.who === 'me' ? this.peer(r) : devices.selfName()}` });
      // en se fermant, l'app peut encore écrire (journal d'une base…) : ces données-là sont mises de côté
      const after = await this.still(dst); if (after.hash !== D.hash) { keep = keep || 'écrite à la fermeture'; D = after; }
    }
    // l'app a continué d'écrire pendant l'envoi : on recommence, seuls les derniers morceaux repartiront
    try {
      if (!manifest) { const now = await src.call('state', {}); if (now.hash !== m.hash) throw err('Données modifiées pendant l’envoi', 409, 'CHANGED'); }
      res = await dst.call('commit', { manifest: m, expect: D.hash, keep });
    } catch (e) {
      if (wasRunning) { t.inside = true; await dst.call('start', {}).catch(() => {}); t.inside = false; }
      throw e;
    }
    if (!other) this.setBase(key, src.who === 'me' ? { local: m.hash, remote: res.hash } : { local: res.hash, remote: m.hash }, m);
    this.set(key, { progress: null, pct: null });
    t.next = Date.now() + Math.min(5 * 60e3, (Date.now() - t0) * 3);
    log.debug('synchro', `${key} : ${dst.who === 'me' ? 'reçu' : 'envoyé'} ${Math.ceil(total / 1024)} Ko en ${Date.now() - t0} ms`);
    return res.hash;
  }
  /** État d'un côté dont l'app vient d'être arrêtée (dernières écritures comprises). */
  async still(side) { for (let i = 0; ; i++) { const s = await side.call('state', { fresh: true }); if (s.hash) return s; if (i > 20) throw err('Écriture en cours', 409, 'BUSY'); await sleep(200); } }
  baseFile(key) { return path.join(this.unit(key).dir, 'base.json'); }
  setBase(key, base, m) {
    const r = this.get(key);
    if (m) { fs.mkdirSync(this.unit(key).dir, { recursive: true }); writeJson(this.baseFile(key), { files: m.files, links: m.links }); }
    r.base = base; r.last = new Date().toISOString(); delete r.from; this.save();
  }

  /**
   * Compare les deux côtés et met à jour celui qui est en retard. L et S : leur état.
   * Retourne le côté qui avait changé ('me', 'peer'), ou null.
   */
  async settle(key, me, peer, L, R) {
    const r = this.get(key); const t = this.live(key);
    const linked = L.hash === R.hash || (R.applied && R.applied.from === L.hash && R.applied.to === R.hash) || (L.applied && L.applied.from === R.hash && L.applied.to === L.hash);
    if (!r.base) {
      if (linked) { this.setBase(key, { local: L.hash, remote: R.hash }, await me.call('manifest', {})); return null; }
      const [src, dst, S, D] = r.from === 'peer' ? [peer, me, R, L] : [me, peer, L, R];
      this.set(key, { state: 'syncing' });
      await this.transfer(key, src, dst, S, D, { keep: r.had ? 'avant la première synchronisation' : null });
      return src.who;
    }
    const l = L.hash !== r.base.local; const p = R.hash !== r.base.remote;
    if (!l && !p) { t.conflict = null; return null; }
    if (linked) { t.conflict = null; this.setBase(key, { local: L.hash, remote: R.hash }, await me.call('manifest', {})); return null; }
    let win = l && !p ? 'me' : p && !l ? 'peer' : null; let keep = null;
    if (!win) {
      const choice = t.choice || (R.resolve ? { me: 'peer', peer: 'me' }[R.resolve] : null) || (r.onConflict === 'newest' ? (R.latest + (L.now - R.now) > L.latest ? 'peer' : 'me') : null);
      if (choice) { win = choice; keep = 'modifiée des deux côtés'; } else if (await this.tryMerge(key, me, peer, L, R)) return 'both'; else {
        if (!t.conflict) this.alert(key);
        t.conflict = { me: L.latest, peer: R.latest + (L.now - R.now) };
        return null;
      }
    }
    this.set(key, { state: 'syncing' });
    await (win === 'me' ? this.transfer(key, me, peer, L, R, { keep }) : this.transfer(key, peer, me, R, L, { keep }));
    if (keep) { t.choice = null; t.resolved = true; this.say(key, `Données gardées : celles de ${win === 'me' ? devices.selfName() : this.peer(r)}. Les autres sont mises de côté.`); }
    t.conflict = null;
    return win;
  }
  alert(key) {
    const name = this.unit(key).name;
    bus.emitEvent('sync-conflict', this.unit(key).members()[0], `« ${name} » a changé sur les deux appareils : choisissez les données à garder`, { level: 'warn', notify: true });
  }
  /** Fichiers différents modifiés de chaque côté : les deux séries de changements sont gardées. */
  async tryMerge(key, me, peer, L, R) {
    let base; try { base = JSON.parse(fs.readFileSync(this.baseFile(key), 'utf8')); } catch (_) { return false; }
    const a = await me.call('manifest', {}); const b = await peer.call('manifest', {});
    if (a.hash !== L.hash || b.hash !== R.hash) throw err('Données modifiées entre-temps', 409, 'CHANGED');
    const m = merge(base, a, b); if (!m) return false;
    this.set(key, { state: 'syncing' });
    // chaque côté reçoit ce qui lui manque ; la base n'est notée qu'une fois les deux à jour
    const h1 = m.hash === b.hash ? b.hash : await this.transfer(key, me, peer, L, R, { manifest: m, other: true });
    const h2 = m.hash === a.hash ? a.hash : await this.transfer(key, peer, me, R, L, { manifest: m, other: true });
    this.setBase(key, { local: h2, remote: h1 }, m);
    this.say(key, 'Modifications des deux appareils réunies');
    return true;
  }

  async contact(key, opts) {
    const r = this.get(key); const t = this.live(key);
    if (Date.now() - t.seen > SEEN_MS) await devices.ping(r.device).catch((e) => { throw e.status ? e : err(`${this.peer(r)} est injoignable`, 502, 'OFFLINE'); });
    const me = this.side(key, 'me'); const peer = this.side(key, 'peer', { status: this.status(key) });
    const R = await peer.call('state', opts); const L = await me.call('state', opts);
    const plain = this.side(key, 'peer'); // la suite n'a plus à répéter l'état
    t.peerRunning = R.running;
    return { me, peer: plain, L, R };
  }
  ready(key, L, R) {
    if (R.installError) throw err(`Installation impossible sur ${this.peer(this.get(key))} : ${R.installError}`, 409);
    if (R.installing || L.installing) { this.set(key, { state: this.get(key).base ? 'waiting' : 'installing', error: null, progress: null, pct: (R.installing ? R.pct : L.pct) ?? null }); return false; }
    if (this.live(key).state === 'installing') this.set(key, { state: 'syncing', progress: null, pct: null });
    return true;
  }

  /** L'app passe à `to` : fermée de l'autre côté, dernières données transmises, puis libre de démarrer. */
  async handoff(key, to) {
    const r = this.get(key); const t = this.live(key);
    const first = await this.contact(key, {});
    if (!this.ready(key, first.L, first.R)) throw err('Installation ou mise à jour en cours sur l’autre appareil', 409);
    const from = to === 'me' ? first.peer : first.me; const F = to === 'me' ? first.R : first.L;
    const wasRunning = F.running;
    const beat = setInterval(() => { this.side(key, 'peer', { status: this.status(key, false) }).call('ping', {}).catch(() => {}); }, TICK);
    try {
      this.set(key, { state: 'syncing', error: null });
      if (wasRunning) await from.call('stop', { why: `Reprise sur ${to === 'me' ? devices.selfName() : this.peer(r)}` });
      for (let i = 0; ; i++) {
        try {
          const { me, peer, L, R } = await this.contact(key, { fresh: true });
          if (L.busy || R.busy) throw err('Écriture en cours', 409, 'BUSY');
          await this.settle(key, me, peer, L, R);
          break;
        } catch (e) { if (!retry(e) || i > 20) throw e; await sleep(200 + i * 100); }
      }
      if (t.conflict) throw err('Les données ont changé sur les deux appareils : choisissez d’abord lesquelles garder (Réglages → Synchronisation)', 409, 'CONFLICT');
      if (to === 'me') { await first.peer.call('grant', { holder: 'other' }); r.holder = 'me'; this.save(); t.peerRunning = false; } else { r.holder = 'peer'; this.save(); t.once = 0; await first.peer.call('grant', { holder: 'you' }); }
      this.set(key, { state: 'ok', error: null });
    } catch (e) {
      if (wasRunning && !(to === 'peer' && r.holder === 'peer')) await from.call('start', {}).catch(() => {});
      throw e;
    } finally { clearInterval(beat); }
  }

  async tick(key) {
    const r = this.recs[key]; if (!r || r.role !== 'driver') return;
    const t = this.live(key);
    if (this.paused(key)) { this.set(key, { state: 'paused', error: null, progress: null, pct: null }); return; }
    // une étape peut durer (gros fichiers) : l'autre appareil suit l'avancement, et peut demander l'app entre-temps
    const beat = setInterval(() => {
      if (Date.now() - t.seen > SEEN_MS) return;
      this.side(key, 'peer', { status: this.status(key, false) }).call('ping', {}).then((v) => { if (v.want) t.again = true; }).catch(() => {});
    }, TICK);
    try {
      if (!devices.has(r.device)) throw err('L’autre appareil a été retiré de la liste : ajoutez-le à nouveau, ou arrêtez la synchronisation');
      const { me, peer, L, R } = await this.contact(key, {});
      if (!this.ready(key, L, R)) return;
      t.warn = L.rev !== R.rev ? 'La version de l’app n’est pas la même sur les deux appareils : mettez-la à jour des deux côtés.' : null;
      if (R.want) {
        try { await this.handoff(key, 'peer'); } catch (e) { t.wantError = e.message; throw e; }
        return;
      }
      if (L.busy || R.busy) { if (!t.busySince) t.busySince = Date.now(); if (Date.now() - t.busySince > 30000) this.set(key, { state: 'waiting', error: null }); return; }
      t.busySince = 0;
      if (t.next > Date.now() && !t.choice && !R.resolve) return;
      const win = await this.settle(key, me, peer, L, R);
      if (t.conflict) { this.set(key, { state: 'conflict', error: null }); return; }
      // un seul détenteur : celui qui tourne ; si les deux tournent, celui qui a changé, sinon le dernier démarré
      let holder = r.holder;
      if (L.running && R.running) holder = win === 'me' || win === 'peer' ? win : L.uptime <= R.uptime ? 'me' : 'peer';
      else if (L.running || R.running) holder = L.running ? 'me' : 'peer';
      const stopped = win === 'both' || (win && win !== holder); // arrêtée pour recevoir des données : relancée
      if (!win && L.running && R.running) {
        // la copie en trop se ferme : ce qu'elle écrit en se fermant n'est pas un changement à propager
        const loser = holder === 'me' ? peer : me; const k = holder === 'me' ? 'remote' : 'local';
        await loser.call('stop', { why: `Ouverte sur ${holder === 'me' ? devices.selfName() : this.peer(r)}` });
        r.base[k] = (await this.still(loser)).hash; this.save();
      } else if (holder === 'me' && R.running && win !== 'me') await peer.call('stop', {}); else if (holder === 'peer' && L.running && win !== 'peer') await me.call('stop', {});
      if (holder !== r.holder || R.holder !== (holder === 'me' ? 'peer' : 'me')) { r.holder = holder; this.save(); await peer.call('grant', { holder: holder === 'me' ? 'other' : 'you' }); }
      if (stopped && (holder === 'me' ? L.running : R.running)) { t.inside = true; try { await (holder === 'me' ? me : peer).call('start', {}); } finally { t.inside = false; } }
      this.set(key, { state: 'ok', error: null });
    } catch (e) {
      if (!this.recs[key]) return;
      if (e.code === 'PAUSED') { this.set(key, { state: 'paused', error: null, progress: null, pct: null }); return; }
      if (e.code === 'GONE') { this.say(key, e.message); this.drop(key); return; }
      if (retry(e)) { if (this.recs[key].base) this.set(key, { progress: null, pct: null }); return; }
      if (e.code === 'CONFLICT') { this.set(key, { state: 'conflict', progress: null, pct: null }); return; }
      this.set(key, { state: e.code === 'OFFLINE' ? 'offline' : 'error', error: e.code === 'OFFLINE' ? null : e.message, progress: null, pct: null });
      if (e.code !== 'OFFLINE') { t.next = Date.now() + TICK * 6; if (t.logged !== e.message) log.warn('synchro', `${key} : ${e.message}`); t.logged = e.message; }
    } finally { clearInterval(beat); }
  }
  loop(key) {
    const t = this.live(key); clearTimeout(t.timer);
    if (this.closed || !this.recs[key] || this.recs[key].role !== 'driver' || t.looping) return;
    t.looping = true;
    this.exclusive(key, () => this.tick(key)).catch((e) => log.error('synchro', e.message)).finally(() => {
      t.looping = false; if (this.rt[key] !== t || this.closed) return;
      t.timer = setTimeout(() => this.loop(key), t.again ? 0 : t.state === 'paused' && !this.onMobile() ? PAUSE_TICK : TICK); t.again = false; t.timer.unref?.();
    });
  }
  kick(key) { const t = this.live(key); t.next = 0; if (t.looping) t.again = true; else this.loop(key); }

  // ---------- commandes de l'interface ----------
  /** { key, device | link + name, from: 'me' | 'peer' } */
  async create({ key, device, link, name, from = 'me', onConflict } = {}) {
    if (!KEY_RE.test(key || '')) throw err('App invalide');
    const n = key.slice(key.indexOf(':') + 1);
    if (key.startsWith('app:') && this.manager.get(n).stack && this.stacks.stacks[this.manager.apps[n].stack]) key = `stack:${this.manager.apps[n].stack}`;
    if (this.recs[key]) throw err('Déjà synchronisée', 409);
    if (!this.unit(key).exists()) throw err('App inconnue ou en cours d’installation', 404);
    if (link) {
      const p = devices.parseLink(link);
      if (p.pair) p.token = null;
      if (p.token === loadConfig().token) throw err('C’est le lien de cet appareil-ci : collez celui de l’autre');
      const known = p.pair ? null : (require('./settings').get('devices', []) || []).find((d) => d.token === p.token && d.url === p.url && (d.ticket || null) === (p.ticket || null));
      device = known ? known.id : (await devices.add({ link, name })).id;
    }
    if (!device || !devices.has(device)) throw err('Choisissez l’autre appareil');
    if (devices.get(device).token === loadConfig().token) throw err('C’est cet appareil-ci : choisissez l’autre');
    const id = crypto.randomBytes(12).toString('hex');
    const mode = onConflict === 'newest' ? 'newest' : 'ask';
    const r = await devices.raw(device, 'POST', '/api/sync/accept', { key, id, peerName: devices.selfName(), conf: this.conf(key), from, onConflict: mode }).catch((e) => { throw err(e.answered || e.status ? e.message : 'L’autre appareil est injoignable', e.status || 502); });
    this.recs[key] = { role: 'driver', id, device, peerName: r.name, holder: 'me', from: from === 'peer' ? 'peer' : 'me', had: r.had, onConflict: mode, createdAt: new Date().toISOString() };
    this.save(); this.rt[key] = { state: 'installing', seen: Date.now() };
    this.say(key, `Synchronisation avec ${this.peer(this.recs[key])} activée`);
    this.loop(key);
    return this.view(key);
  }
  /** Données à garder après des changements des deux côtés : 'me' ou 'peer'. */
  resolve(key, keep) {
    this.get(key); if (!['me', 'peer'].includes(keep)) throw err('Choix invalide');
    const t = this.live(key); if (!t.conflict) throw err('Rien à choisir : les deux appareils sont d’accord', 409);
    if (this.recs[key].role === 'guest') t.resolve = keep; else { t.choice = keep; this.kick(key); }
    this.set(key, { state: 'syncing' });
    return this.view(key);
  }
  async settings(key, { onConflict } = {}) {
    const r = this.get(key);
    if (r.role === 'guest') throw err(`Ce réglage se change sur ${this.peer(r)}`, 409);
    if (['ask', 'newest'].includes(onConflict)) { r.onConflict = onConflict; this.save(); this.kick(key); }
    return this.view(key);
  }
  /** Remet en place des données mises de côté (elles partent ensuite vers l'autre appareil). */
  async restore(key, id) {
    const u = this.unit(key); const was = this.running(key);
    const wait = await this.acquire(key); if (wait) { this.live(key).want = 0; throw err('Des données arrivent encore de l’autre appareil : réessayez à la fin', 409); }
    await this.exclusive(key, async () => { await this.stopUnit(key, 'Reprise de données mises de côté'); await u.exclusive(() => u.restoreKept(id)); });
    if (was) await this.startUnit(key);
    if (this.recs[key].role === 'driver') this.kick(key);
    return this.view(key);
  }
  drop(key) { const t = this.rt[key]; if (t) clearTimeout(t.timer); const n = this.unit(key).members(); delete this.recs[key]; delete this.rt[key]; this.save(); for (const x of n) bus.changed(x); }
  /** Arrête la synchronisation : chaque appareil garde sa copie. */
  async remove(key) {
    const r = this.get(key); const u = this.unit(key);
    if (r.role === 'driver' && devices.has(r.device)) await devices.raw(r.device, 'POST', `/api/sync/units/${encodeURIComponent(key)}/leave`, { id: r.id }, 5000).catch(() => {});
    this.drop(key);
    await u.exclusive(async () => {}); if (!u.kept().length) u.forget();
    log.info('synchro', `« ${u.name} » n’est plus synchronisée`);
    return { ok: true };
  }
  leave(key, id) { this.guest(key, id); this.drop(key); return { ok: true }; }
  /** App supprimée. */
  async forgetApp(name) { const a = this.manager.apps[name]; const key = `app:${name}`; if (a && this.recs[key]) { await this.remove(key); this.unit(key).forget(); delete this.units[key]; } }
  async forgetStack(name) { const key = `stack:${name}`; if (this.recs[key]) { await this.remove(key); this.unit(key).forget(); delete this.units[key]; } }

  /** App qui n'est que sur l'autre appareil (ou dont ses données sont les bonnes) : c'est lui qui l'envoie ici. */
  async pull({ key, device, onConflict } = {}) {
    if (!KEY_RE.test(key || '') || !devices.has(device)) throw err('Choisissez l’autre appareil');
    if (this.recs[key]) throw err('Déjà synchronisée', 409);
    return devices.raw(device, 'POST', '/api/sync/push', { key, onConflict });
  }
  push({ key, onConflict } = {}, from = null) {
    if (!from) throw err('Cet appareil n’est relié que dans un sens : reliez-les de nouveau avec le QR code', 409);
    return this.create({ key, device: from, onConflict });
  }

  /** Avant le démarrage des apps : une écriture coupée par un arrêt du téléphone est terminée. */
  async start() {
    for (const key of Object.keys(this.recs)) {
      const u = this.unit(key);
      if (!u.members().length) { if (this.recs[key].base) this.drop(key); continue; }
      try { if (await u.recover()) this.say(key, 'Mise à jour des données interrompue : terminée'); } catch (e) { log.error('synchro', `${key} : ${e.message}`); }
      this.loop(key);
    }
    let was = this.onMobile(); this.netTimer = setInterval(() => { const now = this.onMobile(); if (now !== was) { was = now; this.netChanged(); } }, TICK); this.netTimer.unref?.();
  }
  stop() { this.closed = true; clearInterval(this.netTimer); for (const t of Object.values(this.rt)) clearTimeout(t.timer); }
}

module.exports = { Sync };
