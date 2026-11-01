'use strict';
// Cœur de DroidNode : registre des apps, supervision des processus, mises à jour Git.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { spawn } = require('child_process');
const git = require('./git');
const logger = require('./logger');
const { postgres } = require('./postgres');
const { APPS_DIR, LOGS_DIR, DB_FILE, HOME, ensureDirs, isAndroid } = require('./paths');

const PRELOAD = path.join(__dirname, 'preload.js');
const RUN_DIR = path.join(HOME, 'run');
// adaptations Android (ports < 1024 déplacés, dossiers parents créés) ; forçables pour les tests
const COMPAT = isAndroid || process.env.DROIDNODE_COMPAT === '1';

// Sur Android, DROIDNODE_SHELL pointe vers « dnsh » (src/android/sh.js) qui rend les commandes
// de node_modules/.bin utilisables sans droit d'exécution sur les fichiers.
const SHELL = process.env.DROIDNODE_SHELL || 'sh';
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_LOG = 5 * 1024 * 1024; // rotation à 5 Mo
// bases embarquées : un seul processus peut les ouvrir à la fois
const EMBEDDED_DB = ['@electric-sql/pglite', 'better-sqlite3', 'sqlite3', 'sql.js', 'lowdb', 'nedb', '@seald-io/nedb', 'level', 'classic-level'];
const MAX_JOB_OUT = 1024 * 1024; // sortie gardée par commande du terminal
const EDITABLE = ['script', 'build', 'port', 'env', 'autostart', 'autorestart', 'autoUpdate', 'branch', 'database'];
// pilotes PostgreSQL : une app qui en dépend reçoit sa base PostgreSQL (DATABASE_URL)
const PG_DRIVERS = ['pg', 'postgres', 'pg-promise', '@prisma/client', 'slonik', '@vercel/postgres', '@neondatabase/serverless'];

class Manager {
  constructor() {
    ensureDirs();
    this.apps = {};     // config persistée
    this.rt = {};       // état d'exécution (non persisté)
    this.timers = {};   // timers d'auto-update
    this.load();
  }

  // ---------- persistance ----------
  load() {
    try { this.apps = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (_) { this.apps = {}; }
  }
  save() {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.apps, null, 2));
    fs.renameSync(tmp, DB_FILE);
  }

  get(name) {
    const app = this.apps[name];
    if (!app) { const e = new Error(`App inconnue : ${name}`); e.status = 404; throw e; }
    return app;
  }
  runtime(name) {
    if (!this.rt[name]) this.rt[name] = { status: 'stopped', pid: null, startedAt: null, restarts: 0, lastExit: null, busy: null };
    return this.rt[name];
  }

  view(name) {
    const app = this.get(name);
    const rt = this.runtime(name);
    const { child, stopping, restartTimer, ...pub } = rt;
    const ports = rt.status === 'running' ? this.ports(name) : [];
    const database = app.database && app.database.enabled
      ? { enabled: true, db: app.database.db || null, user: app.database.user || null, url: this.usesPostgres(app) ? postgres.url(app) : null, overridden: !!(app.env && app.env.DATABASE_URL) }
      : { enabled: false, available: postgres.available() };
    return { ...app, ...pub, ports, database, uptime: rt.startedAt && rt.status === 'running' ? Date.now() - rt.startedAt : 0 };
  }
  list() { return Object.keys(this.apps).sort().map((n) => this.view(n)); }

  // ---------- logs ----------
  logFile(name) { return path.join(LOGS_DIR, `${name}.log`); }
  log(name, text) {
    const file = this.logFile(name);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, text);
    } catch (_) { /* ignore */ }
  }
  sys(name, msg) {
    this.log(name, `[droidnode ${new Date().toISOString()}] ${msg}\n`);
    // les événements (pas les commandes $ …) vont aussi dans le journal du démon
    if (msg.startsWith('$ ')) return;
    const level = /ÉCHEC|échou|Erreur|introuvable/i.test(msg) ? 'error'
      : /Redémarrage automatique|code=[1-9]|signal=SIGKILL/.test(msg) ? 'warn' : 'info';
    logger[level](name, msg);
  }

  readLogs(name, lines = 200) {
    this.get(name);
    const file = this.logFile(name);
    if (!fs.existsSync(file)) return '';
    const size = fs.statSync(file).size;
    const len = Math.min(size, 512 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    return buf.toString('utf8').split('\n').slice(-Math.max(1, lines) - 1).join('\n');
  }
  clearLogs(name) {
    this.get(name);
    try { fs.writeFileSync(this.logFile(name), ''); } catch (_) { /* ignore */ }
  }

  /** Lance une commande en streamant sa sortie dans le log de l'app. */
  exec(name, command, cwd, extraEnv = {}) {
    this.sys(name, `$ ${command}`);
    return new Promise((resolve, reject) => {
      const p = spawn(SHELL, ['-c', command], { cwd, env: { ...process.env, ...extraEnv } });
      const out = (d) => this.log(name, d.toString());
      p.stdout.on('data', out);
      p.stderr.on('data', out);
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`« ${command} » a échoué (code ${code}) — voir les logs`))));
    });
  }

  async withBusy(name, label, fn) {
    const rt = this.runtime(name);
    if (rt.busy) throw Object.assign(new Error(`Opération déjà en cours : ${rt.busy}`), { status: 409 });
    rt.busy = label;
    try { return await fn(); } finally { rt.busy = null; }
  }

  // ---------- ajout / suppression ----------
  detectBuild(dir) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      return pkg.scripts && pkg.scripts.build ? 'npm run build' : '';
    } catch (_) { return ''; }
  }
  detectScript(dir) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg.scripts && pkg.scripts.start) return 'npm start';
      if (pkg.main) return `node ${pkg.main}`;
    } catch (_) { /* pas de package.json */ }
    for (const f of ['server.js', 'index.js', 'app.js', 'main.js']) {
      if (fs.existsSync(path.join(dir, f))) return `node ${f}`;
    }
    return 'npm start';
  }

  async add(opts) {
    const { name, dir, branch } = opts;
    const repo = opts.repo ? git.normalizeUrl(opts.repo) : null;
    if (!NAME_RE.test(name || '')) throw Object.assign(new Error('Nom invalide (lettres, chiffres, . _ -)'), { status: 400 });
    // une app dont l'installation a échoué peut être ajoutée à nouveau sous le même nom
    if (this.apps[name] && this.apps[name].installError) await this.remove(name, true);
    if (this.apps[name]) throw Object.assign(new Error(`L'app « ${name} » existe déjà`), { status: 409 });
    if (!repo && !dir) throw Object.assign(new Error('Il faut une URL Git (repo) ou un dossier (dir)'), { status: 400 });

    let target;
    if (repo) {
      target = path.join(APPS_DIR, name);
      if (fs.existsSync(target)) throw Object.assign(new Error(`Le dossier ${target} existe déjà`), { status: 409 });
    } else {
      target = path.resolve(dir);
      if (!fs.existsSync(target)) throw Object.assign(new Error(`Dossier introuvable : ${target}`), { status: 400 });
    }

    // enregistrement immédiat pour que l'UI voie l'opération en cours
    this.apps[name] = {
      name, dir: target, repo: repo || null, branch: branch || null,
      script: opts.script || null, build: opts.build || null,
      port: opts.port ? Number(opts.port) : null, env: opts.env || {},
      autostart: !!opts.autostart, autorestart: opts.autorestart !== false,
      autoUpdate: Number(opts.autoUpdate) || 0, createdAt: new Date().toISOString(),
    };
    this.save();

    // En cas d'échec, l'app reste dans la liste avec ses logs et l'erreur : on peut voir
    // ce qui s'est passé, corriger les réglages et réessayer (ou la supprimer).
    await this.withBusy(name, 'installation', () => this.setup(name, opts.install !== false));
    this.scheduleAutoUpdate(name);
    if (opts.start) await this.start(name);
    return this.view(name);
  }

  /** Clone (si besoin), npm install, build. En cas d'échec, l'erreur est gardée dans app.installError. */
  async setup(name, install = true) {
    const app = this.get(name);
    // seuls les dossiers clonés par DroidNode (dans APPS_DIR) peuvent être effacés / reclonés
    const owned = app.dir.startsWith(APPS_DIR + path.sep);
    try {
      if (owned && app.repo && !(await git.isRepo(app.dir))) {
        fs.rmSync(app.dir, { recursive: true, force: true });
        this.sys(name, `git clone ${app.repo}${app.branch ? ` (branche ${app.branch})` : ''}`);
        await git.clone(app.repo, app.dir, app.branch);
      }
      if (await git.isRepo(app.dir)) {
        app.git = true;
        if (!app.repo) app.repo = await git.remoteUrl(app.dir);
        if (!app.branch) app.branch = await git.currentBranch(app.dir).catch(() => null);
      }
      if (!app.script) app.script = this.detectScript(app.dir);
      // comme sur un ordinateur : npm run build s'il existe (null = automatique, '' = aucun build)
      if (app.build == null) app.build = this.detectBuild(app.dir);
      this.save();
      if (install) await this.installDeps(name, true);
      if (app.build) await this.exec(name, app.build, app.dir, this.appEnv(app));
      if (app.installError) { delete app.installError; this.save(); }
      this.sys(name, 'Installation terminée');
    } catch (err) {
      this.sys(name, `ÉCHEC de l'installation : ${err.message}`);
      // un clone interrompu ne doit pas être pris pour un dépôt valide
      if (owned && app.repo && !(await git.isRepo(app.dir).catch(() => false))) fs.rmSync(app.dir, { recursive: true, force: true });
      app.installError = err.message;
      this.save();
      throw err;
    }
  }

  needsInstall(app) {
    if (app.installError) return true;
    if (app.repo && !fs.existsSync(app.dir)) return true;
    const pkgFile = path.join(app.dir, 'package.json');
    if (!fs.existsSync(pkgFile)) return false;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
      return deps.length > 0 && !fs.existsSync(path.join(app.dir, 'node_modules'));
    } catch (_) { return false; }
  }

  /** Réessaie l'installation complète (clone compris si besoin). */
  reinstall(name) {
    return this.withBusy(name, 'installation', () => this.setup(name, true));
  }

  async installDeps(name, inner = false) {
    const app = this.get(name);
    const run = async () => {
      if (!fs.existsSync(path.join(app.dir, 'package.json'))) { this.sys(name, 'Pas de package.json, rien à installer'); return; }
      const cmd = fs.existsSync(path.join(app.dir, 'package-lock.json')) ? 'npm ci || npm install' : 'npm install --no-package-lock';
      await this.exec(name, cmd, app.dir);
    };
    return inner ? run() : this.withBusy(name, 'npm install', run);
  }

  async remove(name, deleteFiles = false) {
    const app = this.get(name);
    await this.stop(name).catch(() => {});
    clearInterval(this.timers[name]);
    delete this.timers[name];
    delete this.apps[name];
    delete this.rt[name];
    this.save();
    // on ne supprime les fichiers que s'ils ont été clonés par DroidNode
    if (deleteFiles && app.dir.startsWith(APPS_DIR + path.sep)) fs.rmSync(app.dir, { recursive: true, force: true });
    // « supprimer avec les fichiers » efface aussi sa base PostgreSQL
    if (deleteFiles && app.database && app.database.db) await postgres.dropAppDb(app).catch((e) => logger.warn(name, `Base non supprimée : ${e.message}`));
    try { fs.rmSync(this.logFile(name), { force: true }); } catch (_) { /* ignore */ }
  }

  update_config(name, patch) {
    const app = this.get(name);
    for (const k of Object.keys(patch || {})) {
      if (!EDITABLE.includes(k)) continue;
      let v = patch[k];
      if (k === 'port') v = v === '' || v == null ? null : Number(v);
      if (k === 'autoUpdate') v = Number(v) || 0;
      if (k === 'autostart' || k === 'autorestart') v = v === true || v === 'true' || v === '1' || v === 'on';
      if (k === 'env' && (typeof v !== 'object' || Array.isArray(v))) continue;
      if (k === 'database') { app.database = { ...(app.database || {}), enabled: !!(v && (v === true || v.enabled)) }; continue; }
      app[k] = v;
    }
    this.save();
    this.scheduleAutoUpdate(name);
    return this.view(name);
  }

  // ---------- terminal : commandes lancées à la main dans le dossier de l'app ----------
  /** Lance une commande (npm run admin -- …, npx …) ; sortie lue par morceaux avec jobOutput. */
  /** L'app utilise un pilote PostgreSQL (pg, postgres, Prisma…) ? */
  wantsPostgres(app) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(app.dir, 'package.json'), 'utf8'));
      return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).some((d) => PG_DRIVERS.includes(d));
    } catch (_) { return false; }
  }
  /**
   * Base PostgreSQL de l'app : activée d'office si l'app a un pilote PostgreSQL et pas de DATABASE_URL
   * à elle, puis base + rôle créés (et PostgreSQL démarré) avant de lancer l'app ou une commande.
   */
  async prepareDatabase(app) {
    if (app.database === undefined && postgres.available() && !(app.env && app.env.DATABASE_URL) && this.wantsPostgres(app)) {
      app.database = { enabled: true };
      this.sys(app.name, 'Base PostgreSQL activée (l\'app utilise un pilote PostgreSQL) : DATABASE_URL fournie automatiquement');
    }
    if (!(app.database && app.database.enabled)) return;
    Object.assign(app.database, await postgres.ensureAppDb(app));
    this.save();
  }
  usesPostgres(app) { return !!(app.database && app.database.enabled && app.database.user && !(app.env && app.env.DATABASE_URL)); }

  /** Base de données embarquée (un seul processus à la fois) : PGlite, SQLite… */
  embeddedDb(app) {
    if (this.usesPostgres(app)) return null; // la base de l'app est le PostgreSQL de DroidNode
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(app.dir, 'package.json'), 'utf8'));
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies });
      return deps.find((d) => EMBEDDED_DB.includes(d)) || null;
    } catch (_) { return null; }
  }

  /**
   * opts.pause : arrête l'app pendant la commande puis la relance. Par défaut quand l'app tourne et utilise
   * une base embarquée : sinon la commande (ex. npm run admin) modifie une 2e copie de la base que le
   * serveur en marche ne voit pas, et peut l'abîmer.
   */
  async runCommand(name, command, opts = {}) {
    const app = this.get(name);
    command = String(command || '').trim();
    if (!command) throw Object.assign(new Error('Commande vide'), { status: 400 });
    if (!fs.existsSync(app.dir)) throw Object.assign(new Error(`Dossier introuvable : ${app.dir}`), { status: 400 });
    this.jobs = this.jobs || {};
    const id = crypto.randomBytes(6).toString('hex');
    const job = { id, app: name, command, out: '', dropped: 0, done: false, code: null, startedAt: Date.now() };
    const add = (d) => {
      job.out += d.toString();
      if (job.out.length > MAX_JOB_OUT) { job.dropped += job.out.length - MAX_JOB_OUT; job.out = job.out.slice(-MAX_JOB_OUT); }
    };
    await this.prepareDatabase(app);
    const running = !!this.runtime(name).child;
    const db = this.embeddedDb(app);
    const pause = running && (opts.pause ?? !!db);
    if (pause) {
      add(`[DroidNode] Arrêt de l'app pendant la commande${db ? ` (base de données ${db} : un seul programme à la fois)` : ''}…\n`);
      await this.stop(name);
    }
    const p = spawn(SHELL, ['-c', command], { cwd: app.dir, env: { ...this.appEnv(app), FORCE_COLOR: '0' }, detached: true });
    job.child = p;
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    p.on('error', (e) => { add(`\n${e.message}\n`); });
    p.on('close', async (code, signal) => {
      job.child = null;
      if (pause) {
        add('\n[DroidNode] Redémarrage de l\'app…\n');
        await this.start(name).then(() => add('[DroidNode] App relancée.\n'), (e) => add(`[DroidNode] Relance impossible : ${e.message}\n`));
      }
      job.done = true; job.code = code ?? (signal ? `signal ${signal}` : null);
      // gardé 30 min pour pouvoir relire / copier le résultat
      setTimeout(() => { delete this.jobs[id]; }, 30 * 60_000).unref();
    });
    this.jobs[id] = job;
    // historique (10 dernières commandes distinctes)
    app.history = [command, ...(app.history || []).filter((c) => c !== command)].slice(0, 10);
    this.save();
    this.sys(name, `$ ${command} (terminal)`);
    return { id };
  }
  /** Scripts npm du projet et dernières commandes, pour les raccourcis du terminal. */
  terminalInfo(name) {
    const app = this.get(name);
    let scripts = {};
    try { scripts = JSON.parse(fs.readFileSync(path.join(app.dir, 'package.json'), 'utf8')).scripts || {}; } catch (_) { /* pas de package.json */ }
    const running = Object.values(this.jobs || {}).filter((j) => j.app === name)
      .map((j) => ({ id: j.id, command: j.command, done: j.done, code: j.code, startedAt: j.startedAt }));
    const db = this.embeddedDb(app);
    return { scripts, history: app.history || [], jobs: running, embeddedDb: db, running: !!this.runtime(name).child };
  }
  job(name, id) {
    const j = this.jobs && this.jobs[id];
    if (!j || j.app !== name) throw Object.assign(new Error('Commande inconnue ou expirée'), { status: 404 });
    return j;
  }
  /** Sortie à partir de la position « from » (positions absolues, même si le début a été tronqué). */
  jobOutput(name, id, from = 0) {
    const j = this.job(name, id);
    const total = j.dropped + j.out.length;
    const start = Math.max(0, Number(from) - j.dropped);
    return { id, command: j.command, out: j.out.slice(start), next: total, done: j.done, code: j.code };
  }
  /** Envoie du texte à la commande ; eof = fin de saisie (Ctrl-D). */
  jobInput(name, id, data, eof = false) {
    const j = this.job(name, id);
    if (!j.child) throw Object.assign(new Error('La commande est terminée'), { status: 409 });
    if (data) j.child.stdin.write(String(data));
    if (eof) j.child.stdin.end();
    return { ok: true };
  }
  jobKill(name, id) {
    const j = this.job(name, id);
    if (j.child) { try { process.kill(-j.child.pid, 'SIGTERM'); } catch (_) { try { j.child.kill('SIGTERM'); } catch (_) { /* ignore */ } } }
    return { ok: true };
  }

  // ---------- processus ----------
  appEnv(app) {
    const env = { ...process.env, ...(this.usesPostgres(app) ? postgres.appEnv(app) : {}), ...(app.env || {}) };
    if (app.port) env.PORT = String(app.port);
    // préchargé dans chaque processus node de l'app : ports détectés (et déplacés si < 1024 sur Android)
    const pre = `--require ${JSON.stringify(PRELOAD)}`;
    env.NODE_OPTIONS = env.NODE_OPTIONS ? `${pre} ${env.NODE_OPTIONS}` : pre;
    env.DROIDNODE_PORTS_FILE = this.portsFile(app.name);
    env.DROIDNODE_APP_DIR = app.dir;
    if (COMPAT) env.DROIDNODE_COMPAT = '1';
    return env;
  }
  portsFile(name) { return path.join(RUN_DIR, `${name}.ports.json`); }
  /** Ports réellement ouverts par l'app (relevés par preload.js), du plus petit au plus grand. */
  ports(name) {
    try { return JSON.parse(fs.readFileSync(this.portsFile(name), 'utf8')).sort((a, b) => a.port - b.port); } catch (_) { return []; }
  }

  async start(name) {
    const app = this.get(name);
    const rt = this.runtime(name);
    if (rt.child) return this.view(name);
    // dépendances d'abord : installation précédente ratée, ou node_modules absent
    if (this.needsInstall(app)) {
      this.sys(name, 'Dépendances manquantes : installation avant le démarrage');
      await this.withBusy(name, 'installation', () => this.setup(name, true));
      if (rt.child) return this.view(name);
    } else if (app.build == null && fs.existsSync(app.dir)) {
      // installée sans build connu : comme sur un ordinateur, on construit une fois avant de lancer
      app.build = this.detectBuild(app.dir);
      this.save();
      if (app.build) {
        await this.withBusy(name, 'build', () => this.exec(name, app.build, app.dir, this.appEnv(app))).catch((err) => {
          this.sys(name, `ÉCHEC du build : ${err.message}`);
          app.installError = err.message; this.save(); throw err;
        });
      }
      if (rt.child) return this.view(name);
    }
    if (!fs.existsSync(app.dir)) throw new Error(`Dossier introuvable : ${app.dir}`);
    await this.prepareDatabase(app).catch((e) => { this.sys(name, `ÉCHEC PostgreSQL : ${e.message}`); throw e; });
    if (rt.child) return this.view(name);
    clearTimeout(rt.restartTimer);
    rt.stopping = false;
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.rmSync(this.portsFile(name), { force: true });
    this.sys(name, `Démarrage : ${app.script}${app.port ? ` (PORT=${app.port})` : ''}`);
    // detached => groupe de processus propre, pour tuer aussi les sous-processus (npm -> node)
    const child = spawn(SHELL, ['-c', app.script], {
      cwd: app.dir, env: this.appEnv(app), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    rt.child = child;
    rt.pid = child.pid;
    rt.status = 'running';
    rt.startedAt = Date.now();
    child.stdout.on('data', (d) => this.log(name, d.toString()));
    child.stderr.on('data', (d) => this.log(name, d.toString()));
    child.on('error', (err) => this.sys(name, `Erreur : ${err.message}`));
    child.on('exit', (code, signal) => this.onExit(name, child, code, signal));
    return this.view(name);
  }

  onExit(name, child, code, signal) {
    const rt = this.runtime(name);
    if (rt.child !== child) return;
    const ranFor = Date.now() - (rt.startedAt || Date.now());
    rt.child = null;
    rt.pid = null;
    rt.lastExit = { code, signal, at: new Date().toISOString() };
    this.sys(name, `Processus terminé (code=${code}, signal=${signal})`);
    const app = this.apps[name];
    if (rt.stopping || !app) { rt.status = 'stopped'; rt.stopping = false; return; }
    rt.status = 'crashed';
    if (!app.autorestart) return;
    if (ranFor > 30000) rt.restarts = 0;
    const delay = Math.min(30000, 1000 * 2 ** rt.restarts);
    rt.restarts++;
    rt.status = 'restarting';
    this.sys(name, `Redémarrage automatique dans ${delay / 1000}s (tentative ${rt.restarts})`);
    rt.restartTimer = setTimeout(() => {
      if (this.apps[name] && rt.status === 'restarting') this.start(name).catch((e) => this.sys(name, e.message));
    }, delay);
  }

  stop(name) {
    this.get(name);
    const rt = this.runtime(name);
    clearTimeout(rt.restartTimer);
    const child = rt.child;
    if (!child) { rt.status = 'stopped'; return Promise.resolve(this.view(name)); }
    rt.stopping = true;
    this.sys(name, 'Arrêt demandé');
    return new Promise((resolve) => {
      const kill = (sig) => { try { process.kill(-child.pid, sig); } catch (_) { try { child.kill(sig); } catch (__) { /* déjà mort */ } } };
      const t = setTimeout(() => kill('SIGKILL'), 8000);
      child.once('exit', () => { clearTimeout(t); resolve(this.view(name)); });
      kill('SIGTERM');
    });
  }

  async restart(name) {
    await this.stop(name);
    this.runtime(name).restarts = 0;
    return this.start(name);
  }

  // ---------- Git ----------
  async gitInfo(name) {
    const app = this.get(name);
    if (!(await git.isRepo(app.dir))) return { repo: false };
    const [branch, head, log, status, branches, remote, ab] = await Promise.all([
      git.currentBranch(app.dir), git.head(app.dir), git.log(app.dir, 15),
      git.status(app.dir), git.branches(app.dir), git.remoteUrl(app.dir), git.aheadBehind(app.dir),
    ]);
    return { repo: true, remote, branch, head, log, changes: status, branches, ...ab };
  }

  /** Vérifie s'il existe des commits distants non récupérés. */
  async checkUpdates(name) {
    const app = this.get(name);
    if (!(await git.isRepo(app.dir))) throw new Error("Cette app n'est pas un dépôt Git");
    await git.fetch(app.dir);
    const ab = await git.aheadBehind(app.dir);
    this.runtime(name).updateAvailable = ab.behind > 0;
    return ab;
  }

  /** git pull + npm install si besoin + build + redémarrage si l'app tournait. */
  async update(name, { force = false } = {}) {
    const app = this.get(name);
    return this.withBusy(name, 'mise à jour', async () => {
      if (!(await git.isRepo(app.dir))) throw new Error("Cette app n'est pas un dépôt Git");
      const before = await git.head(app.dir);
      this.sys(name, 'git pull --ff-only');
      await git.fetch(app.dir);
      await git.pull(app.dir);
      const after = await git.head(app.dir);
      this.runtime(name).updateAvailable = false;
      if (before === after && !force) {
        this.sys(name, 'Déjà à jour');
        return { updated: false, head: after };
      }
      const files = before === after ? [] : await git.changedFiles(app.dir, before, after);
      this.sys(name, `Mise à jour ${before.slice(0, 7)} → ${after.slice(0, 7)} (${files.length} fichier(s))`);
      if (force || files.some((f) => /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json)$/.test(f))) {
        await this.installDeps(name, true);
      }
      if (app.build) await this.exec(name, app.build, app.dir, this.appEnv(app));
      const wasRunning = !!this.runtime(name).child;
      if (wasRunning) await this.restart(name);
      return { updated: true, from: before, to: after, files, restarted: wasRunning };
    });
  }

  async checkout(name, branch) {
    const app = this.get(name);
    return this.withBusy(name, 'checkout', async () => {
      this.sys(name, `git checkout ${branch}`);
      await git.checkout(app.dir, branch);
      app.branch = branch;
      this.save();
      return { branch };
    }).then(async (r) => { await this.update(name, { force: true }).catch((e) => this.sys(name, e.message)); return r; });
  }

  scheduleAutoUpdate(name) {
    clearInterval(this.timers[name]);
    delete this.timers[name];
    const app = this.apps[name];
    if (!app || !app.autoUpdate) return;
    const ms = Math.max(1, app.autoUpdate) * 60000;
    this.timers[name] = setInterval(async () => {
      try {
        if (this.runtime(name).busy) return;
        const { behind } = await this.checkUpdates(name);
        if (behind > 0) { this.sys(name, `Auto-update : ${behind} nouveau(x) commit(s)`); await this.update(name); }
      } catch (e) { this.sys(name, `Auto-update échouée : ${e.message}`); }
    }, ms);
    this.timers[name].unref?.();
  }

  // ---------- cycle de vie du démon ----------
  async boot() {
    for (const name of Object.keys(this.apps)) {
      this.scheduleAutoUpdate(name);
      if (this.apps[name].autostart) await this.start(name).catch((e) => this.sys(name, `Autostart échoué : ${e.message}`));
    }
  }
  async shutdown() {
    for (const j of Object.values(this.jobs || {})) if (j.child) { try { process.kill(-j.child.pid, 'SIGTERM'); } catch (_) { /* ignore */ } }
    await Promise.all(Object.keys(this.apps).map((n) => this.stop(n).catch(() => {})));
    await postgres.stop();
  }
}

module.exports = { Manager, NAME_RE };
