'use strict';
// Cœur de StackDroid : registre des apps, supervision des processus, mises à jour Git.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { spawn } = require('child_process');
const git = require('./git');
const logger = require('./logger');
const { postgres } = require('./postgres');
const bus = require('./events');
const dotenv = require('./dotenv');
const { Stats } = require('./stats');
const sources = require('./sources');
const native = require('./native');
const credentials = require('./credentials');
const containers = require('./containers');
const dockerfileMod = require('./dockerfile');
const catalog = require('./catalog');
const pyrt = require('./python');
const tc = require('./toolchains');
const listening = require('./listening');
const { runCommand } = require('./runcmd');
const { APPS_DIR, LOGS_DIR, DB_FILE, HOME, ROOT, ensureDirs, writeJson, isAndroid } = require('./paths');

const PRELOAD = path.join(__dirname, 'preload.js');
const STATIC_SERVE = path.join(__dirname, 'static-serve.js');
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
const EDITABLE = ['container', 'root', 'script', 'build', 'port', 'env', 'secrets', 'autostart', 'autorestart', 'autoUpdate', 'branch', 'database', 'healthPath', 'healthInterval', 'autoSync', 'power', 'inspect'];
const UPLOADS_DIR = path.join(HOME, 'uploads');
// fichiers gardés d'une app supprimée « sans effacer ses fichiers » : hors de APPS_DIR, le nom redevient libre
const DB_BACKUP = `${DB_FILE}.bak`;
const DELETED_DIR = path.join(HOME, 'deleted');
const UPLOAD_RE = /^[a-f0-9]{16}\.(zip|tgz|tar\.gz|tar)$/;
const SOURCE_TYPES = ['archive', 'url', 'npm', 'local'];
/** Dossier lisible par StackDroid (dossier du téléphone monté dans un conteneur : autorisation Android). */
const readable = (p) => { try { fs.accessSync(p, fs.constants.R_OK); return true; } catch (_) { return false; } };
const DEPS_RE = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|requirements\.txt|pyproject\.toml|setup\.py|Pipfile|composer\.(json|lock)|Gemfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|pom\.xml)$/;
const MASK = '••••••';
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// après une mise à jour, l'app doit tenir ce temps sans s'arrêter (sinon : retour à la version d'avant)
const VERIFY_MS = Number(process.env.DROIDNODE_VERIFY_MS) || 15000;
const HEALTH_GRACE_MS = Number(process.env.DROIDNODE_HEALTH_GRACE_MS) || 20000;
const HEALTH_FAILS = 3;
const TEMPLATES_DIR = path.join(ROOT, 'templates');
// pilotes PostgreSQL : une app qui en dépend reçoit sa base PostgreSQL (DATABASE_URL)
const PG_DRIVERS = ['pg', 'postgres', 'pg-promise', '@prisma/client', 'slonik', '@vercel/postgres', '@neondatabase/serverless'];

class Manager {
  constructor() {
    ensureDirs();
    this.apps = {};     // config persistée
    this.rt = {};       // état d'exécution (non persisté)
    this.timers = {};   // timers d'auto-update
    this.cleanups = {}; // nom → ménage en cours d'une app supprimée (attendu avant de recréer ce nom)
    // délais de détection d'une commande finie qui ne rend pas la main (raccourcis par les tests)
    this.execTimings = process.env.DROIDNODE_EXEC_IDLE_MS ? { idleMs: Number(process.env.DROIDNODE_EXEC_IDLE_MS), tickMs: 200 } : {};
    this.stats = new Stats();
    this.load();
  }

  // ---------- persistance ----------
  load() {
    const read = (f) => { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('contenu inattendu'); return j; };
    this.apps = {};
    if (!fs.existsSync(DB_FILE)) return;
    try { this.apps = read(DB_FILE); this.keepCopy(); return; } catch (e) {
      // liste des apps abîmée : gardée de côté (jamais écrasée), et la dernière copie saine est reprise
      const kept = `${DB_FILE}.abime-${Date.now()}`;
      try { fs.copyFileSync(DB_FILE, kept); } catch (_) { /* illisible */ }
      logger.error('démon', `Liste des apps illisible (${e.message}) : copie dans ${kept}`);
    }
    try { this.apps = read(DB_BACKUP); logger.warn('démon', `Liste des apps reprise de la dernière copie saine (${Object.keys(this.apps).length} app(s))`); } catch (_) { /* pas de copie */ }
  }
  save() {
    // la version précédente, saine, est mise de côté de temps en temps (voir load)
    if (Date.now() - (this.copiedAt || 0) > 10 * 60_000) this.keepCopy();
    writeJson(DB_FILE, this.apps);
  }
  keepCopy() {
    this.copiedAt = Date.now();
    try { if (fs.existsSync(DB_FILE) && fs.statSync(DB_FILE).size > 2) { fs.copyFileSync(DB_FILE, `${DB_BACKUP}.tmp`); fs.renameSync(`${DB_BACKUP}.tmp`, DB_BACKUP); } } catch (_) { /* ignore */ }
  }

  get(name) {
    const app = this.apps[name];
    if (!app) { const e = new Error(`App inconnue : ${name}`); e.status = 404; throw e; }
    return app;
  }
  runtime(name) {
    if (!this.rt[name]) this.rt[name] = { status: 'stopped', pid: null, startedAt: null, restarts: 0, lastExit: null, busy: null, progress: null };
    return this.rt[name];
  }

  view(name) {
    const app = this.get(name);
    const rt = this.runtime(name);
    const { child, stopping, restartTimer, healthTimer, portHints, progressTimer, ...pub } = rt;
    const ports = rt.status === 'running' ? this.ports(name) : [];
    const database = app.database && app.database.enabled
      ? { enabled: true, db: app.database.db || null, user: app.database.user || null, url: this.usesPostgres(app) ? postgres.url(app) : null, overridden: !!this.userEnv(app).DATABASE_URL }
      : { enabled: false, available: postgres.available() };
    // secrets : seules les clés sortent de l'API, jamais les valeurs
    const { secrets, webhook, ...conf } = app;
    return {
      ...conf, ...pub, ports, database,
      secrets: Object.fromEntries(Object.keys(secrets || {}).map((k) => [k, MASK])),
      dotenv: Object.keys(dotenv.load(this.cwd(app))),
      webhook: webhook ? { enabled: !!webhook.enabled, url: webhook.url || null, hookId: webhook.hookId || null, error: webhook.error || null, lastDelivery: webhook.lastDelivery || null } : { enabled: false },
      stats: rt.status === 'running' ? this.stats.get(name) : null,
      canRollback: !app.container && !!((app.previousHead && app.git) || (app.source && this.snapshots && this.snapshots[name])),
      container: app.container ? this.containerView(app) : null,
      lang: app.container ? 'container' : app.lang || tc.detect(this.cwd(app)) || (pyrt.isProject(this.cwd(app)) ? 'python' : 'node'),
      source: app.source ? { type: app.source.type, url: app.source.url || null, npm: app.source.npm || null, version: app.source.version || null, path: app.source.path || null, file: app.source.file || null, updatedAt: app.source.updatedAt || null } : null,
      autoSync: app.autoSync || 0,
      tasks: (app.tasks || []).length,
      uptime: rt.startedAt && rt.status === 'running' ? Date.now() - rt.startedAt : 0,
      inspector: app.inspect ? this.inspectorInfo(name) : null,
      sqlite: this.sqliteFiles(app),
      icon: !!this.iconFile(app),
      sync: this.syncView ? this.syncView(name) : null,
    };
  }
  list() { return Object.keys(this.apps).sort().map((n) => this.view(n)); }

  /** Logo fourni par l'image d'un conteneur (/usr/share/pixmaps/stackdroid-icon.png), sinon null. */
  iconFile(app) {
    if (!app || !app.container) return null;
    try {
      const root = fs.realpathSync(containers.rootfsOf(app));
      const f = fs.realpathSync(path.join(root, 'usr/share/pixmaps/stackdroid-icon.png'));
      if (!f.startsWith(root + path.sep)) return null; // lien qui sortirait du conteneur
      const st = fs.statSync(f);
      return st.isFile() && st.size > 0 && st.size < 2 * 1024 * 1024 ? f : null;
    } catch (_) { return null; }
  }

  /** Logo de l'app en base64 (liste, fiche, raccourci de l'écran d'accueil). */
  icon(name) {
    const f = this.iconFile(this.get(name));
    return f ? { type: 'image/png', data: fs.readFileSync(f).toString('base64') } : { type: null, data: null };
  }
  /** Bases SQLite de l'app (et des volumes d'un conteneur), relues au plus toutes les 30 s. */
  sqliteFiles(app) {
    this.sqliteCache = this.sqliteCache || {};
    const c = this.sqliteCache[app.name];
    if (c && Date.now() - c.at < 30000) return c.files;
    let list = [];
    try { if (app.dir && fs.existsSync(app.dir)) list = require('./sqlite').files(app.dir, { max: 10 }); } catch (_) { /* illisible */ }
    this.sqliteCache[app.name] = { at: Date.now(), files: list };
    return list;
  }

  // ---------- logs ----------
  logFile(name) { return path.join(LOGS_DIR, `${name}.log`); }
  log(name, text) {
    if (this.rt[name] && this.rt[name].child && !text.startsWith('[stackdroid ')) this.watchPortErrors(name, text);
    const file = this.logFile(name);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > MAX_LOG) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, text);
    } catch (_) { /* ignore */ }
    bus.appLog(name, text);
  }
  sys(name, msg) {
    this.log(name, `[stackdroid ${new Date().toISOString()}] ${msg}\n`);
    // les événements (pas les commandes $ …) vont aussi dans le journal du démon
    if (msg.startsWith('$ ')) return;
    const level = /ÉCHEC|échou|Erreur|introuvable/i.test(msg) ? 'error'
      : /Redémarrage automatique|code=[1-9]|signal=SIGKILL|ne répond plus/.test(msg) ? 'warn' : 'info';
    logger[level](name, msg);
  }
  /** Événement notable (journal + bus : notifications Android, interface en direct). */
  event(name, type, message, opts = {}) {
    bus.emitEvent(type, name, message, opts);
    bus.changed(name);
  }

  readLogs(name, lines = 200) {
    this.get(name);
    const tail = (file, max) => {
      let fd; try { fd = fs.openSync(file, 'r'); } catch (_) { return Buffer.alloc(0); }
      try {
        const size = fs.fstatSync(fd).size; const len = Math.min(size, max);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        return buf;
      } finally { fs.closeSync(fd); }
    };
    const MAX = 512 * 1024;
    let buf = tail(this.logFile(name), MAX);
    // fichier tout juste tourné : la fin du précédent complète
    if (buf.length < MAX / 8) buf = Buffer.concat([tail(`${this.logFile(name)}.1`, MAX - buf.length), buf]);
    if (!buf.length) return '';
    return buf.toString('utf8').split('\n').slice(-Math.max(1, lines) - 1).join('\n');
  }
  clearLogs(name) {
    this.get(name);
    try { fs.writeFileSync(this.logFile(name), ''); fs.rmSync(`${this.logFile(name)}.1`, { force: true }); } catch (_) { /* ignore */ }
  }

  /**
   * Lance une commande d'installation / de build en streamant sa sortie dans le log de l'app.
   * Fin détectée de façon robuste (src/runcmd.js) : un sous-processus qui garde la sortie ouverte
   * ou un build qui ne rend pas la main après avoir réussi ne bloquent plus l'installation.
   */
  exec(name, command, cwd, extraEnv = {}) {
    this.sys(name, `$ ${command}`);
    return runCommand(command, {
      cwd, env: { ...process.env, ...extraEnv }, shell: SHELL,
      onData: (s) => this.log(name, s),
      onNote: (s) => this.sys(name, s),
      ...this.execTimings,
    });
  }

  async withBusy(name, label, fn) {
    const rt = this.runtime(name);
    if (rt.busy) throw Object.assign(new Error(`Opération déjà en cours : ${rt.busy}`), { status: 409 });
    if (this.held && this.held.has(name)) throw Object.assign(new Error('Sauvegarde de cette app en cours : réessayez juste après'), { status: 409 });
    rt.busy = label; rt.progress = null;
    bus.changed(name);
    // gardée pour que remove() attende la fin de l'opération avant d'effacer le dossier
    const p = (async () => { try { return await fn(); } finally { rt.busy = null; rt.progress = null; rt.pending = null; bus.changed(name); } })();
    rt.pending = p;
    return p;
  }

  /**
   * Avancement de l'opération en cours, entre from et to (en %), à appeler avec une part de 0 à 1.
   * Ne recule jamais, et reste sous 100 tant que l'opération n'est pas finie.
   */
  progress(name, from, to) {
    const rt = this.runtime(name);
    return (part) => {
      const pct = Math.max(0, Math.min(99, Math.floor(from + (to - from) * Math.min(1, part))));
      if (!rt.busy || !Number.isFinite(pct) || pct <= (rt.progress ?? -1)) return;
      rt.progress = pct;
      // l'interface relit la liste à chaque annonce : deux par seconde suffisent
      if (!rt.progressTimer) { rt.progressTimer = setTimeout(() => { rt.progressTimer = null; bus.changed(name); }, 500); rt.progressTimer.unref(); }
    };
  }

  /**
   * Libère <APPS_DIR>/<name> avant d'y créer une app : un dossier laissé par une app supprimée
   * (ou par une ancienne version) ne doit pas bloquer le nom. Rien n'est perdu : un dossier de
   * conteneur garde ses volumes (réutilisés, comme les volumes nommés de Docker), le reste est
   * déplacé dans ~/.droidnode/deleted. Refus seulement si une app enregistrée utilise ce dossier.
   */
  async freeAppDir(name, target, { container = false, fresh = false } = {}) {
    if (this.cleanups[name]) await this.cleanups[name].catch(() => {});
    if (!fs.existsSync(target)) return;
    this.checkDirFree(name, target);
    // repartir de zéro : les anciennes données sont mises de côté, jamais effacées
    if (container && fresh) {
      this.clearContainerDir(target);
      if (fs.existsSync(target)) logger.info(name, `Anciennes données mises de côté dans ${this.stashDir(name, target)}`);
      return;
    }
    const entries = fs.readdirSync(target);
    if (container && (entries.includes('rootfs') || entries.every((x) => ['volumes', '.droidnode', 'src'].includes(x)))) {
      this.clearContainerDir(target);
      if (entries.some((x) => x !== 'volumes')) logger.info(name, `Restes d'un ancien conteneur « ${name} » effacés (volumes gardés)`);
      return;
    }
    if (!entries.length) { fs.rmSync(target, { recursive: true, force: true }); return; }
    const kept = this.stashDir(name, target);
    logger.warn(name, `Ancien dossier ${target} déplacé dans ${kept}`);
  }
  checkDirFree(name, target) {
    const inside = (a, b) => a === b || a.startsWith(b + path.sep);
    const user = Object.values(this.apps).find((a) => a.name !== name && a.dir && (inside(a.dir, target) || inside(target, a.dir)));
    if (user) throw Object.assign(new Error(`Le dossier ${target} est utilisé par l'app « ${user.name} »`), { status: 409 });
  }
  /** Déplace un dossier dans ~/.droidnode/deleted/<nom>-<date> et retourne le nouveau chemin. */
  stashDir(name, dir) {
    fs.mkdirSync(DELETED_DIR, { recursive: true });
    let dest = path.join(DELETED_DIR, `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    for (let i = 2; fs.existsSync(dest); i++) dest = dest.replace(/(~\d+)?$/, `~${i}`);
    try { fs.renameSync(dir, dest); } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      fs.cpSync(dir, dest, { recursive: true }); containers.rmrf(dir);
    }
    return dest;
  }
  /** Données (volumes) laissées par un conteneur supprimé sous ce nom : reprises par défaut par le prochain. */
  leftovers(name) {
    if (this.apps[name] || this.cleanups[name]) return false;
    try { const v = path.join(APPS_DIR, name, 'volumes'); return fs.readdirSync(v).some((x) => { const p = path.join(v, x); return !fs.statSync(p).isDirectory() || fs.readdirSync(p).length > 0; }); } catch (_) { return false; }
  }
  /** Dossier d'un conteneur : tout est effacé sauf volumes/ (le rootfs se recrée depuis l'image). */
  clearContainerDir(dir) {
    if (!fs.existsSync(dir)) return;
    for (const x of fs.readdirSync(dir)) {
      if (x === 'volumes') continue;
      // reste ineffaçable : mis de côté, il ne doit pas bloquer le nom
      try { containers.rmrf(path.join(dir, x)); } catch (e) { logger.warn(path.basename(dir), `${x} mis de côté (${e.code || e.message}) : ${this.stashDir(`${path.basename(dir)}-${x}`, path.join(dir, x))}`); }
    }
    const vol = path.join(dir, 'volumes');
    if (!fs.existsSync(vol) || !fs.readdirSync(vol).length) containers.rmrf(dir);
  }

  // ---------- ajout / suppression ----------
  detectBuild(dir) {
    const lang = tc.detect(dir);
    if (lang) return tc.LANGS[lang].build(dir) || '';
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      return pkg.scripts && pkg.scripts.build ? 'npm run build' : '';
    } catch (_) { return ''; }
  }
  detectScript(dir) {
    const lang = tc.detect(dir);
    if (lang) return tc.LANGS[lang].script(dir);
    if (pyrt.isProject(dir)) return pyrt.detectScript(dir);
    let scripts = {};
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      scripts = pkg.scripts || {};
      if (scripts.start) return 'npm start';
      if (pkg.main && fs.existsSync(path.join(dir, pkg.main))) return `node ${pkg.main}`;
    } catch (_) { /* pas de package.json */ }
    for (const f of ['server.js', 'index.js', 'app.js', 'main.js', 'server.mjs', 'index.mjs']) {
      if (fs.existsSync(path.join(dir, f))) return `node ${f}`;
    }
    // pas de script start : ce que le projet prévoit pour servir son résultat, sinon pour se lancer
    for (const s of ['preview', 'serve', 'dev']) if (scripts[s]) return `npm run ${s}`;
    // site sans serveur (vite build sans preview, dossier HTML) : servi par StackDroid
    return `node ${JSON.stringify(STATIC_SERVE)}`;
  }

  /** Dossier où l'app est installée et lancée : celui de l'app, ou le sous-dossier de son projet. */
  cwd(app) { return app.root ? path.join(app.dir, app.root) : app.dir; }
  /**
   * Projet hors de la racine du dépôt (package.json dans web/, app/, server/…) : rien de reconnaissable
   * à la racine, un seul sous-dossier qui l'est (ou un seul qui a un script start). '' = la racine.
   */
  detectRoot(dir) {
    const known = (d) => fs.existsSync(path.join(d, 'package.json')) || !!tc.detect(d) || pyrt.isProject(d);
    if (!fs.existsSync(dir) || known(dir)) return '';
    let subs = [];
    try {
      subs = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !['node_modules', 'docs', 'test', 'tests', 'examples'].includes(e.name) && known(path.join(dir, e.name)))
        .map((e) => e.name);
    } catch (_) { return ''; }
    if (subs.length === 1) return subs[0];
    const startable = subs.filter((d) => { try { return !!(JSON.parse(fs.readFileSync(path.join(dir, d, 'package.json'), 'utf8')).scripts || {}).start; } catch (_) { return false; } });
    return startable.length === 1 ? startable[0] : '';
  }
  detectRootOf(app) {
    app.root = this.detectRoot(app.dir);
    if (app.root) this.sys(app.name, `Projet trouvé dans le sous-dossier ${app.root}/ : installé et lancé depuis là`);
  }

  /** Modèles d'app prêts à l'emploi (dossier templates/ : template.json + fichiers). */
  templates() {
    let ids = [];
    try { ids = fs.readdirSync(TEMPLATES_DIR).filter((d) => fs.existsSync(path.join(TEMPLATES_DIR, d, 'template.json'))); } catch (_) { return []; }
    return ids.map((id) => ({ id, ...JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, id, 'template.json'), 'utf8')) }))
      .sort((a, b) => (a.order || 99) - (b.order || 99));
  }
  createFromTemplate(id, name, target) {
    const t = this.templates().find((x) => x.id === id);
    if (!t) throw Object.assign(new Error(`Modèle inconnu : ${id}`), { status: 400 });
    const src = path.join(TEMPLATES_DIR, id);
    fs.cpSync(src, target, { recursive: true, filter: (f) => path.basename(f) !== 'template.json' });
    // « gitignore » : npm retire les .gitignore des paquets, le modèle le livre sans le point
    if (fs.existsSync(path.join(target, 'gitignore'))) fs.renameSync(path.join(target, 'gitignore'), path.join(target, '.gitignore'));
    const pkgFile = path.join(target, 'package.json');
    if (fs.existsSync(pkgFile)) {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      pkg.name = name.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
      fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
    }
    return t;
  }

  async add(opts) {
    const { name, dir, branch } = opts;
    const repo = opts.repo ? git.normalizeUrl(opts.repo) : null;
    if (!NAME_RE.test(name || '')) throw Object.assign(new Error('Nom invalide (lettres, chiffres, . _ -)'), { status: 400 });
    // une app dont l'installation a échoué peut être ajoutée à nouveau sous le même nom
    if (this.apps[name] && this.apps[name].installError) await this.remove(name, true);
    if (this.apps[name]) throw Object.assign(new Error(`L'app « ${name} » existe déjà`), { status: 409 });
    if (opts.image || opts.containerBuild) return this.addContainer(opts);
    const source = this.sourceFrom(opts);
    if (!repo && !dir && !opts.template && !source) throw Object.assign(new Error('Il faut une URL Git (repo), une archive, un paquet npm, un dossier ou un modèle'), { status: 400 });

    // Le dossier est libéré une fois l'app enregistrée : si l'ancienne app du même nom finit encore de
    // s'effacer (supprimée pendant une longue installation), la nouvelle est déjà visible et attend.
    let target; let prepare = null;
    if (source || repo) {
      target = path.join(APPS_DIR, name);
      this.checkDirFree(name, target);
      prepare = () => this.freeAppDir(name, target);
    } else if (opts.template && !dir) {
      target = path.join(APPS_DIR, name);
      await this.freeAppDir(name, target);
      const t = this.createFromTemplate(opts.template, name, target);
      if (t.env && !opts.env) opts.env = { ...t.env };
      if (t.healthPath && opts.healthPath === undefined) opts.healthPath = t.healthPath;
      if (t.secrets) opts.requiredSecrets = t.secrets;
    } else {
      target = path.resolve(dir);
      if (!fs.existsSync(target)) throw Object.assign(new Error(`Dossier introuvable : ${target}`), { status: 400 });
    }

    // enregistrement immédiat pour que l'UI voie l'opération en cours
    const record = this.apps[name] = {
      name, dir: target, repo: repo || null, branch: branch || null,
      script: opts.script || null, build: opts.build || null,
      port: opts.port ? Number(opts.port) : null, env: opts.env || {},
      autostart: !!opts.autostart, autorestart: opts.autorestart !== false,
      autoUpdate: Number(opts.autoUpdate) || 0, createdAt: new Date().toISOString(),
      ...(typeof opts.root === 'string' && !opts.root.split('/').includes('..') ? { root: opts.root } : {}),
      ...(opts.secrets && typeof opts.secrets === 'object' ? { secrets: opts.secrets } : {}),
      ...(opts.template ? { template: opts.template } : {}),
      ...(source ? { source } : {}),
      ...(source && source.type === 'local' && opts.autoSync ? { autoSync: Math.max(2, Number(opts.autoSync) || 0) } : {}),
      ...(opts.healthPath ? { healthPath: String(opts.healthPath) } : {}),
      ...(opts.requiredSecrets ? { requiredSecrets: opts.requiredSecrets } : {}),
    };
    this.save();
    bus.changed(name);

    // En cas d'échec, l'app reste dans la liste avec ses logs et l'erreur : on peut voir
    // ce qui s'est passé, corriger les réglages et réessayer (ou la supprimer).
    await this.withBusy(name, 'installation', async () => {
      try { if (prepare) await prepare(); } catch (e) { record.installError = e.message; this.save(); throw e; }
      if (this.apps[name] === record) await this.setup(name, opts.install !== false);
    });
    if (this.apps[name] !== record) throw Object.assign(new Error(`L'app « ${name} » a été supprimée pendant son installation`), { status: 409 });
    this.scheduleAutoUpdate(name);
    this.scheduleSync(name);
    if (opts.start && !this.missingSecrets(this.apps[name]).length) await this.start(name);
    else if (opts.start) this.sys(name, `Pas démarrée : secret(s) à fournir (${this.missingSecrets(this.apps[name]).join(', ')}) dans Réglages → Mots de passe et clés`);
    return this.view(name);
  }

  /** Clone (si besoin), npm install, build. En cas d'échec, l'erreur est gardée dans app.installError. */
  async setup(name, install = true) {
    const app = this.get(name);
    if (app.container) return this.containerSetup(name);
    // seuls les dossiers clonés par StackDroid (dans APPS_DIR) peuvent être effacés / reclonés
    const owned = app.dir.startsWith(APPS_DIR + path.sep);
    // part de chaque étape : récupération du code, dépendances, build (s'il y en a un)
    const fetched = this.progress(name, 0, 25);
    try {
      if (owned && app.repo && !(await git.isRepo(app.dir))) {
        fs.rmSync(app.dir, { recursive: true, force: true });
        this.sys(name, `git clone ${app.repo}${app.branch ? ` (branche ${app.branch})` : ''}`);
        await git.clone(app.repo, app.dir, app.branch, fetched);
      }
      if (owned && app.source && !(fs.existsSync(app.dir) && fs.readdirSync(app.dir).length)) await this.fetchSource(name, app.dir, { onProgress: fetched });
      fetched(1);
      if (await git.isRepo(app.dir)) {
        app.git = true;
        if (!app.repo) app.repo = await git.remoteUrl(app.dir);
        if (!app.branch) app.branch = await git.currentBranch(app.dir).catch(() => null);
      }
      // langage de l'app : Python si pas de package.json et des fichiers Python (requirements.txt, *.py…)
      // Rust, Go, PHP, Ruby, Java (langages installés à la demande), sinon Python ou Node.js
      // projet rangé dans un sous-dossier (package.json dans web/, app/…) : installé et lancé depuis là
      if (app.root == null) this.detectRootOf(app);
      const wd = this.cwd(app);
      app.lang = tc.detect(wd) || (pyrt.isProject(wd) ? 'python' : 'node');
      if (!app.script) app.script = this.detectScript(wd);
      // comme sur un ordinateur : npm run build s'il existe (null = automatique, '' = aucun build)
      if (app.build == null) app.build = this.detectBuild(wd);
      this.save();
      const ready = app.build ? 75 : 95;
      if (install) await this.installDeps(name, true, this.progress(name, 25, ready));
      this.progress(name, 25, ready)(1);
      if (app.build) await this.exec(name, app.build, this.cwd(app), this.appEnv(app));
      if (app.installError) { delete app.installError; this.save(); }
      this.sys(name, 'Installation terminée');
    } catch (err) {
      this.sys(name, `ÉCHEC de l'installation : ${err.message}`);
      this.event(name, 'install-failed', `Installation de « ${name} » échouée : ${err.message}`, { level: 'error', notify: true });
      // un clone interrompu ne doit pas être pris pour un dépôt valide
      if (owned && app.repo && !(await git.isRepo(app.dir).catch(() => false))) fs.rmSync(app.dir, { recursive: true, force: true });
      // une source à moitié téléchargée non plus : la prochaine tentative repart de zéro
      if (owned && app.source && !fs.existsSync(path.join(app.dir, 'package.json')) && !app.sourceFetched) fs.rmSync(app.dir, { recursive: true, force: true });
      app.installError = err.message;
      this.save();
      throw err;
    }
  }

  needsInstall(app) {
    if (app.installError) return true;
    if (app.container) return !containers.ready(app);
    if ((app.repo || app.source) && !fs.existsSync(app.dir)) return true;
    const wd = this.cwd(app);
    const lang = tc.detect(wd);
    if (lang) return !tc.installed(lang) || (!!app.build && !tc.LANGS[lang].built(wd));
    if (pyrt.isProject(wd)) return pyrt.needsInstall(wd);
    const pkgFile = path.join(wd, 'package.json');
    if (!fs.existsSync(pkgFile)) return false;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
      return deps.length > 0 && !fs.existsSync(path.join(wd, 'node_modules'));
    } catch (_) { return false; }
  }

  /** Réessaie l'installation complète (clone compris si besoin). */
  reinstall(name) {
    return this.withBusy(name, 'installation', () => this.setup(name, true));
  }

  /**
   * Suit une installation npm (0 à 1) : paquets du package-lock.json déjà écrits dans node_modules.
   * Sans fichier de verrouillage, leur nombre n'est pas connu d'avance : rien n'est annoncé.
   */
  watchNpm(dir, onProgress) {
    let list = [];
    try {
      const { packages } = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
      list = Object.entries(packages || {}).filter(([p, v]) => p.includes('node_modules/') && !v.link && !v.optional && !p.split('/').includes('..')).map(([p]) => path.join(dir, p, 'package.json'));
    } catch (_) { /* pas de verrouillage */ }
    if (!list.length) return () => {};
    const total = list.length;
    const t = setInterval(() => { list = list.filter((f) => !fs.existsSync(f)); onProgress((total - list.length) / total); }, 1000);
    return () => clearInterval(t);
  }

  async installDeps(name, inner = false, onProgress = null) {
    const app = this.get(name);
    const run = async () => {
      const wd = this.cwd(app);
      const lang = tc.detect(wd);
      if (lang) {
        // Rust, Go… : langage téléchargé une seule fois (paquets Termux), puis ses dépendances
        await tc.ensure(lang, (m) => this.sys(name, m));
        const cmd = tc.LANGS[lang].install(wd);
        if (cmd) await this.exec(name, cmd, wd, this.appEnv(app));
        else this.sys(name, `${tc.LANGS[lang].label} prêt`);
        return;
      }
      if (pyrt.isProject(wd)) {
        // Python : environnement virtuel propre à l'app (.venv) + pip install
        if (!pyrt.available()) throw new Error('Python est introuvable sur cet appareil');
        const cmd = pyrt.installCommand(wd);
        if (!cmd) { this.sys(name, 'Pas de dépendances Python à installer'); return; }
        await this.exec(name, cmd, wd, pyrt.env(wd, process.env));
        return;
      }
      if (!fs.existsSync(path.join(wd, 'package.json'))) { this.sys(name, 'Pas de package.json, rien à installer'); return; }
      const cmd = fs.existsSync(path.join(wd, 'package-lock.json')) ? 'npm ci || npm install' : 'npm install --no-package-lock';
      const done = onProgress ? this.watchNpm(wd, onProgress) : () => {};
      try { await this.exec(name, cmd, wd); } finally { done(); }
    };
    return inner ? run() : this.withBusy(name, 'npm install', run);
  }

  /**
   * Supprime une app et tout ce qui porte son nom, pour qu'une nouvelle app puisse le reprendre :
   * processus, minuteurs, logs, fichiers des ports, dossier dans APPS_DIR. Sans deleteFiles, rien
   * n'est perdu mais le nom est libéré : un conteneur garde ses volumes (réutilisés par un nouveau
   * conteneur du même nom), les fichiers d'une autre app sont déplacés dans ~/.droidnode/deleted.
   * Si une opération (installation, mise à jour…) est en cours, le ménage se fait à sa fin.
   */
  async remove(name, deleteFiles = false) {
    const app = this.get(name);
    const pending = this.rt[name] && this.rt[name].pending;
    await this.stop(name).catch(() => {});
    clearInterval(this.timers[name]);
    clearInterval(this.syncTimers && this.syncTimers[name]);
    clearTimeout(this.runtime(name).healthTimer);
    delete this.timers[name];
    if (this.snapshots) delete this.snapshots[name];
    delete this.apps[name];
    delete this.rt[name];
    this.save();
    bus.changed(name);
    const cleanup = (async () => {
      if (pending) await pending.catch(() => {});
      // seuls les dossiers créés par StackDroid (dans APPS_DIR) sont effacés ou déplacés
      if (app.dir.startsWith(APPS_DIR + path.sep) && fs.existsSync(app.dir)) {
        if (deleteFiles) containers.rmrf(app.dir);
        else if (app.container) this.clearContainerDir(app.dir);
        else logger.info(name, `Fichiers de « ${name} » gardés dans ${this.stashDir(name, app.dir)}`);
      }
      // couches d'image qui ne servent plus à aucun conteneur
      if (app.container) { const r = containers.prune(this.apps); if (r.removed) logger.info(name, `Cache des images : ${containers.fmt(r.freed)} libérés`); }
      // « supprimer avec les fichiers » efface aussi sa base PostgreSQL
      if (deleteFiles && app.database && app.database.db) await postgres.dropAppDb(app).catch((e) => logger.warn(name, `Base non supprimée : ${e.message}`));
      // une app recréée sous ce nom repart avec des logs et des ports vierges (sauf si elle existe déjà)
      if (!this.apps[name]) for (const f of [this.logFile(name), `${this.logFile(name)}.1`, this.portsFile(name), path.join(RUN_DIR, `${name}.inspect.json`)]) { try { fs.rmSync(f, { force: true }); } catch (_) { /* ignore */ } }
    })();
    const done = cleanup.finally(() => { if (this.cleanups[name] === done) delete this.cleanups[name]; });
    this.cleanups[name] = done;
    // pendant une opération en cours, on répond tout de suite : add() attendra la fin du ménage
    if (pending) { done.catch((e) => logger.warn(name, `Nettoyage incomplet : ${e.message}`)); return; }
    await done;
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
      if (k === 'secrets') {
        // fusion : valeur null ou '' = supprimer, valeur masquée = garder l'ancienne
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        const cur = { ...(app.secrets || {}) };
        for (const [sk, sv] of Object.entries(v)) {
          if (!ENV_KEY.test(sk)) throw Object.assign(new Error(`Nom de variable invalide : ${sk}`), { status: 400 });
          if (sv === null || sv === '') delete cur[sk];
          else if (sv !== MASK) cur[sk] = String(sv);
        }
        // une clé absente de la liste envoyée en entier (replace: true) est supprimée
        if (patch.secretsReplace) for (const sk of Object.keys(cur)) if (!(sk in v)) delete cur[sk];
        app.secrets = cur;
        continue;
      }
      if (k === 'root') {
        // sous-dossier du projet : chemin relatif, jamais en dehors du dossier de l'app
        v = String(v || '').trim().replace(/\\/g, '/').replace(/^\.?\/+|\/+$/g, '');
        if (v.split('/').some((x) => x === '..')) throw Object.assign(new Error('Dossier du projet invalide'), { status: 400 });
        if (v && !fs.existsSync(path.join(app.dir, v))) throw Object.assign(new Error(`Dossier introuvable : ${v}`), { status: 400 });
      }
      if (k === 'healthPath') { v = String(v || '').trim(); if (v && !v.startsWith('/')) v = '/' + v; }
      if (k === 'healthInterval') v = Math.max(5, Number(v) || 30);
      if (k === 'autoSync') v = Number(v) > 0 ? Math.max(2, Number(v)) : 0;
      if (k === 'container') { if (app.container) this.patchContainer(app, v); continue; }
      // batterie : pause sous un seuil / hors chargeur (power.js)
      if (k === 'power') { const p = require('./power').normalize(v); if (p) app.power = p; else delete app.power; continue; }
      // débogage Node.js : inspecteur ouvert au prochain démarrage (preload.js)
      if (k === 'inspect') {
        const port = v === true ? 9229 : Number(v && typeof v === 'object' ? v.port : v) || 0;
        if (port && !(port >= 1024 && port < 65536)) throw Object.assign(new Error('Port de l’inspecteur invalide (1024–65535)'), { status: 400 });
        if (port) app.inspect = { port }; else delete app.inspect;
        continue;
      }
      if (k === 'database') { app.database = { ...(app.database || {}), enabled: !!(v && (v === true || v.enabled)) }; continue; }
      app[k] = v;
    }
    this.save();
    this.scheduleAutoUpdate(name);
    this.scheduleSync(name);
    this.scheduleHealth(name);
    bus.changed(name);
    return this.view(name);
  }

  // ---------- terminal : commandes lancées à la main dans le dossier de l'app ----------
  /** Lance une commande (npm run admin -- …, npx …) ; sortie lue par morceaux avec jobOutput. */
  /** L'app utilise un pilote PostgreSQL (pg, postgres, Prisma…) ? */
  wantsPostgres(app) {
    const wd = this.cwd(app);
    if (tc.detect(wd)) return tc.wantsPostgres(wd);
    if (pyrt.isProject(wd)) return pyrt.wantsPostgres(wd);
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(wd, 'package.json'), 'utf8'));
      return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).some((d) => PG_DRIVERS.includes(d));
    } catch (_) { return false; }
  }
  /**
   * Base PostgreSQL de l'app : activée d'office si l'app a un pilote PostgreSQL et pas de DATABASE_URL
   * à elle, puis base + rôle créés (et PostgreSQL démarré) avant de lancer l'app ou une commande.
   */
  async prepareDatabase(app) {
    if (app.database === undefined && postgres.available() && !this.userEnv(app).DATABASE_URL && this.wantsPostgres(app)) {
      app.database = { enabled: true };
      this.sys(app.name, 'Base PostgreSQL activée (l\'app utilise un pilote PostgreSQL) : DATABASE_URL fournie automatiquement');
    }
    if (!(app.database && app.database.enabled)) return;
    Object.assign(app.database, await postgres.ensureAppDb(app));
    this.save();
  }
  usesPostgres(app) { return !!(app.database && app.database.enabled && app.database.user && !this.userEnv(app).DATABASE_URL); }
  /** Variables choisies par l'utilisateur : fichier .env du projet < réglages de l'app < secrets. */
  userEnv(app) { return { ...dotenv.load(this.cwd(app)), ...(app.env || {}), ...(app.secrets || {}) }; }

  /** Base de données embarquée (un seul processus à la fois) : PGlite, SQLite… */
  embeddedDb(app) {
    if (this.usesPostgres(app)) return null; // la base de l'app est le PostgreSQL de StackDroid
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.cwd(app), 'package.json'), 'utf8'));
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
      job.out += d;
      if (job.out.length > MAX_JOB_OUT) { job.dropped += job.out.length - MAX_JOB_OUT; job.out = job.out.slice(-MAX_JOB_OUT); }
    };
    await this.prepareDatabase(app);
    const l = this.commandFor(app, command, { FORCE_COLOR: '0' });
    const running = !!this.runtime(name).child;
    const db = this.embeddedDb(app);
    const pause = running && (opts.pause ?? !!db);
    if (pause) {
      add(`[StackDroid] Arrêt de l'app pendant la commande${db ? ` (base de données ${db} : un seul programme à la fois)` : ''}…\n`);
      await this.stop(name);
    }
    const p = spawn(l.cmd, l.args, { cwd: l.cwd, env: l.env, detached: true });
    job.child = p;
    p.stdout.setEncoding('utf8').on('data', add);
    p.stderr.setEncoding('utf8').on('data', add);
    p.stdin.on('error', () => {}); // saisie envoyée à une commande qui vient de finir
    p.on('error', (e) => { add(`\n${e.message}\n`); });
    p.on('close', async (code, signal) => {
      job.child = null;
      if (pause) {
        add('\n[StackDroid] Redémarrage de l\'app…\n');
        await this.start(name).then(() => add('[StackDroid] App relancée.\n'), (e) => add(`[StackDroid] Relance impossible : ${e.message}\n`));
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
  /** Programme à lancer pour une commande de l'app : dans son dossier de projet, ou DANS son conteneur (apk add, apt install…). */
  commandFor(app, command, extra = {}) {
    if (app.container) return containers.launch(app, { ...this.containerEnv(app), ...extra }, ['/bin/sh', '-c', command]);
    return { cmd: SHELL, args: ['-c', command], cwd: this.cwd(app), env: { ...this.appEnv(app), ...extra } };
  }
  /** Scripts npm du projet et dernières commandes, pour les raccourcis du terminal. */
  terminalInfo(name) {
    const app = this.get(name);
    let scripts = {};
    try { scripts = JSON.parse(fs.readFileSync(path.join(this.cwd(app), 'package.json'), 'utf8')).scripts || {}; } catch (_) { /* pas de package.json */ }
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
    const env = { ...process.env, ...(this.usesPostgres(app) ? postgres.appEnv(app) : {}), ...this.userEnv(app) };
    if (app.port) env.PORT = String(app.port);
    // Python : .venv d'abord dans le PATH, sorties immédiates, ports relevés par sitecustomize.py
    const wd = app.dir && this.cwd(app);
    if (wd && pyrt.isProject(wd)) Object.assign(env, pyrt.env(wd, env));
    const lang = wd && tc.detect(wd);
    if (lang) Object.assign(env, tc.envFor(lang));
    // préchargé dans chaque processus node de l'app : ports détectés (et déplacés si < 1024 sur Android)
    const pre = `--require ${JSON.stringify(PRELOAD)}`;
    env.NODE_OPTIONS = env.NODE_OPTIONS ? `${pre} ${env.NODE_OPTIONS}` : pre;
    env.DROIDNODE_PORTS_FILE = this.portsFile(app.name);
    if (app.inspect && app.inspect.port) env.DROIDNODE_INSPECT = String(app.inspect.port); else delete env.DROIDNODE_INSPECT;
    env.DROIDNODE_APP_DIR = app.dir;
    if (COMPAT) env.DROIDNODE_COMPAT = '1';
    return env;
  }
  portsFile(name) { return path.join(RUN_DIR, `${name}.ports.json`); }
  /** Débogage : port de l'inspecteur et adresse ws:// si le processus de l'app l'a ouvert (preload.js). */
  inspectorInfo(name) {
    const app = this.apps[name]; const rt = this.rt[name] || {};
    let open = null;
    try { open = JSON.parse(fs.readFileSync(path.join(RUN_DIR, `${name}.inspect.json`), 'utf8')); } catch (_) { /* pas encore ouvert */ }
    const live = !!(open && rt.child && open.at && Date.parse(open.at) >= (rt.startedAt || 0) - 1000);
    return { port: app.inspect.port, open: live, url: live ? open.url : null, pid: live ? open.pid : null };
  }
  /** Ports réellement ouverts par l'app (relevés par preload.js), du plus petit au plus grand. */
  ports(name) {
    const app = this.apps[name]; const rt = this.rt[name] || {};
    let list;
    if (app && (app.container || (app.dir && tc.detect(this.cwd(app))))) list = (rt.cports || []).map((p) => ({ ...p }));
    else { try { list = JSON.parse(fs.readFileSync(this.portsFile(name), 'utf8')).sort((a, b) => a.port - b.port); } catch (_) { return []; } }
    // ce qu'on sait de chaque port : interface web (titre de la page), https
    const web = rt.web || {};
    for (const p of list) if (web[p.port]) Object.assign(p, web[p.port]);
    // le port principal d'abord (réglé), puis les interfaces web : c'est lui qu'ouvrent partages et tunnels
    const main = Number((app && app.container && app.container.mainPort) || 0);
    const rank = (p) => (main && (p.requested === main || p.port === main) ? 0 : p.web ? 1 : 2);
    return list.map((p, i) => [p, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]);
  }

  /**
   * Interface web sur ce port ? GET / en http, puis en https (certificat non vérifié : souvent
   * auto-signé, comme EJBCA). Retourne { web, https, status, title } ou { web: false }.
   */
  probeWeb(port) {
    const once = (mod) => new Promise((resolve) => {
      const req = mod.get({ host: '127.0.0.1', port, path: '/', rejectUnauthorized: false, headers: { 'user-agent': 'StackDroid', accept: 'text/html,*/*' } }, (r) => {
        let body = ''; r.setEncoding('utf8');
        r.on('data', (c) => { if (body.length < 65536) body += c; });
        const done = () => {
          const t = body.match(/<title[^>]*>([^<]{1,120})<\/title>/i);
          resolve({ web: true, status: r.statusCode, title: t ? t[1].replace(/\s+/g, ' ').trim() : null, redirect: r.headers.location || null });
        };
        r.on('end', done); r.on('error', done);
        setTimeout(() => { r.destroy(); done(); }, 1500);
      });
      req.on('error', () => resolve(null));
      req.setTimeout(2500, () => { req.destroy(); resolve(null); });
    });
    return once(require('http')).then((r) => r || once(require('https')).then((s) => (s ? { ...s, https: true } : { web: false })));
  }

  /** Teste une fois chaque nouveau port ouvert (rt.web garde le résultat jusqu'à l'arrêt de l'app). */
  probeWebPorts(name) {
    const rt = this.rt[name]; if (!rt || !rt.child) return;
    rt.web = rt.web || {}; rt.webProbing = rt.webProbing || new Set();
    for (const p of this.ports(name)) {
      if (rt.web[p.port] || rt.webProbing.has(p.port)) continue;
      rt.webProbing.add(p.port);
      this.probeWeb(p.port).then((info) => {
        rt.webProbing.delete(p.port);
        if (!rt.child) return;
        rt.web[p.port] = info.web ? { web: true, https: !!info.https, title: info.title || null } : { web: false };
        if (info.web) this.sys(name, `Interface web détectée sur le port ${p.port}${info.https ? ' (https)' : ''}${info.title ? ` : « ${info.title} »` : ''}`);
        bus.changed(name);
      });
    }
  }

  /** Secrets demandés par le modèle de l'app et pas encore fournis. */
  missingSecrets(app) { return (app.requiredSecrets || []).filter((k) => !this.userEnv(app)[k]); }

  async start(name) {
    const app = this.get(name);
    const rt = this.runtime(name);
    if (rt.child) return this.view(name);
    // copie en cours (fullbackup.js) : l'app est relancée toute seule dès la fin
    if (this.held && this.held.has(name)) throw Object.assign(new Error('Sauvegarde de cette app en cours : elle redémarre juste après'), { status: 409 });
    // app synchronisée avec un autre appareil (sync.js) : une seule copie ouverte à la fois
    if (this.guard) { await this.guard(name); if (rt.child) return this.view(name); }
    const missing = this.missingSecrets(app);
    if (missing.length) throw Object.assign(new Error(`Secret à fournir avant de démarrer : ${missing.join(', ')} (Réglages → Mots de passe et clés)`), { status: 400 });
    // app ajoutée avant la détection des sous-dossiers : son dossier de projet est cherché une fois
    if (!app.container && app.root === undefined && fs.existsSync(app.dir)) { this.detectRootOf(app); this.save(); }
    // dépendances d'abord : installation précédente ratée, ou node_modules absent
    if (this.needsInstall(app)) {
      this.sys(name, 'Dépendances manquantes : installation avant le démarrage');
      await this.withBusy(name, 'installation', () => this.setup(name, true));
      if (rt.child) return this.view(name);
    } else if (!app.container && app.build == null && fs.existsSync(app.dir)) {
      // installée sans build connu : comme sur un ordinateur, on construit une fois avant de lancer
      app.build = this.detectBuild(this.cwd(app));
      this.save();
      if (app.build) {
        await this.withBusy(name, 'build', () => this.exec(name, app.build, this.cwd(app), this.appEnv(app))).catch((err) => {
          this.sys(name, `ÉCHEC du build : ${err.message}`);
          app.installError = err.message; this.save(); throw err;
        });
      }
      if (rt.child) return this.view(name);
    }
    if (!fs.existsSync(app.dir)) throw new Error(`Dossier introuvable : ${app.dir}`);
    if (!app.container && !fs.existsSync(this.cwd(app))) throw Object.assign(new Error(`Dossier du projet introuvable : ${app.root} (Réglages → Avancé → Dossier du projet)`), { status: 400 });
    await this.prepareDatabase(app).catch((e) => { this.sys(name, `ÉCHEC PostgreSQL : ${e.message}`); throw e; });
    if (rt.child) return this.view(name);
    clearTimeout(rt.restartTimer);
    rt.stopping = false;
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.rmSync(this.portsFile(name), { force: true });
    // ancienne instance restée en vie (StackDroid fermé brutalement, proot sans --kill-on-exit…) :
    // elle garderait les ports et le service ne pourrait pas démarrer
    await this.reapOrphans(name);
    if (rt.child) return this.view(name);
    rt.portHints = new Set(); rt.portConflicts = [];
    this.checkPorts(name, app.container ? containers.ports(app).map((x) => x.port) : [app.port].filter(Boolean));
    const mark = { [listening.MARK]: name };
    let child;
    if (app.container) {
      const l = containers.launch(app, { ...this.containerEnv(app), ...mark });
      this.sys(name, `Démarrage du conteneur ${app.container.image.ref} : ${containers.describe(app)}${l.user !== '0:0' ? ` (utilisateur ${l.user})` : ''}`);
      const cp = containers.ports(app);
      const blocked = cp.filter((x) => x.blocked); const moved = cp.filter((x) => x.port !== x.requested);
      if (blocked.length) this.sys(name, `Attention : port(s) ${blocked.map((x) => x.requested).join(', ')} interdits sans root sur Android ; réglez le service sur un port ≥ 1024 (variables d'environnement ou fichier de configuration dans un volume)`);
      if (moved.length) this.sys(name, `Ports < 1024 interdits sans root : ${moved.map((x) => `${x.requested} → ${x.port}`).join(', ')}`);
      // entrée gardée ouverte (jamais écrite) : un programme qui la lit attend au lieu de s'arrêter
      child = spawn(l.cmd, l.args, { cwd: l.cwd, env: l.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdin.on('error', () => {});
      rt.cports = [];
      setTimeout(() => this.probeContainerPorts(name), 1500).unref?.();
    } else {
      this.sys(name, `Démarrage : ${app.script}${app.port ? ` (PORT=${app.port})` : ''}`);
      // detached => groupe de processus propre, pour tuer aussi les sous-processus (npm -> node)
      child = spawn(SHELL, ['-c', app.script], {
        cwd: this.cwd(app), env: { ...this.appEnv(app), ...mark }, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    rt.child = child;
    rt.pid = child.pid;
    rt.status = 'running';
    rt.startedAt = Date.now();
    // utf8 : un « é » coupé entre deux paquets reste un « é »
    child.stdout.setEncoding('utf8').on('data', (d) => this.log(name, d));
    child.stderr.setEncoding('utf8').on('data', (d) => this.log(name, d));
    child.on('error', (err) => {
      this.sys(name, `Erreur : ${err.message}`);
      // programme jamais lancé : 'exit' n'arrivera pas, l'app ne doit pas rester « en marche »
      if (!child.pid) this.onExit(name, child, 127, null);
    });
    child.on('exit', (code, signal) => this.onExit(name, child, code, signal));
    rt.health = app.healthPath ? { ok: null, fails: 0 } : null;
    this.scheduleHealth(name, HEALTH_GRACE_MS);
    bus.changed(name);
    return this.view(name);
  }

  /** Processus d'une précédente exécution de l'app qui tournent encore hors de notre contrôle : arrêtés. */
  async reapOrphans(name) {
    const rt = this.rt[name] || {};
    const mine = new Set(rt.child && rt.pid ? listening.descendants(rt.pid) : []);
    const orphans = listening.marked(name).filter((x) => !mine.has(x.pid));
    if (!orphans.length) return 0;
    const desc = orphans.slice(0, 3).map((x) => `${x.pid}${listening.cmdline(x.pid) ? ` ${listening.cmdline(x.pid).split(' ')[0].split('/').pop()}` : ''}`).join(', ');
    this.sys(name, `Ancienne instance encore en marche (processus ${desc}${orphans.length > 3 ? '…' : ''}) : arrêtée pour libérer ses ports`);
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
    for (const x of orphans) { try { process.kill(x.pid, 'SIGTERM'); } catch (_) { /* déjà mort */ } }
    const t = Date.now();
    while (Date.now() - t < 5000 && orphans.some((x) => alive(x.pid))) await new Promise((r) => setTimeout(r, 150));
    for (const x of orphans) if (alive(x.pid)) { try { process.kill(x.pid, 'SIGKILL'); } catch (_) { /* ignore */ } }
    return orphans.length;
  }

  /** Qui occupe ce port, en clair (une autre app StackDroid, un processus, ou un programme du téléphone). */
  describePortOwner(name, port) {
    const o = listening.portOwner(port);
    if (!o || !o.inUse) return null;
    const other = o.owners.find((x) => x.app && x.app !== name);
    if (other) return { app: other.app, text: `l'app « ${other.app} » de StackDroid : arrêtez-la ou changez son port` };
    const self = o.owners.find((x) => x.app === name);
    if (self) return { self: true, text: `une autre copie de cette app (processus ${self.pid})` };
    const p = o.owners[0];
    if (p) return { pid: p.pid, text: `le processus ${p.pid} (${p.cmd.split(' ')[0].split('/').pop() || '?'}), lancé hors de StackDroid : arrêtez-le (Terminal : kill ${p.pid}) ou changez de port` };
    return { text: 'un autre programme du téléphone (une autre app Android, ou Termux) : fermez-le ou changez de port' };
  }

  /** Avant le démarrage : ports voulus déjà occupés ? Prévenir avec le coupable plutôt qu'un plantage obscur. */
  checkPorts(name, ports) {
    const rt = this.runtime(name);
    for (const port of [...new Set(ports)]) {
      const who = this.describePortOwner(name, port);
      if (!who) continue;
      rt.portHints.add(port); rt.portConflicts.push({ port, owner: who.text });
      this.sys(name, `Attention : le port ${port} est déjà pris par ${who.text}`);
      this.event(name, 'port', `« ${name} » : port ${port} déjà pris par ${who.app ? `« ${who.app} »` : 'un autre programme'}`, { level: 'warn' });
    }
  }

  /** Dans les logs : « Address already in use » / EADDRINUSE → on dit quel port et qui le tient. */
  watchPortErrors(name, text) {
    const rt = this.rt[name];
    for (const line of text.split('\n')) {
      const port = listening.addrInUse(line);
      if (port == null) continue;
      if (!rt.portHints) rt.portHints = new Set();
      if (rt.portHints.has(port)) continue;
      rt.portHints.add(port);
      if (!port) { this.sys(name, 'Un port demandé par l\'app est déjà utilisé : arrêtez l\'autre service qui l\'occupe ou changez de port'); continue; }
      const who = this.describePortOwner(name, port);
      const owner = who ? who.text : 'un programme qui vient de s\'arrêter, ou d\'un autre utilisateur';
      (rt.portConflicts = rt.portConflicts || []).push({ port, owner });
      this.sys(name, `Diagnostic : le port ${port} est déjà pris par ${owner}. Le service qui l'utilise dans l'app ne démarrera pas tant qu'il n'est pas libre.`);
      this.event(name, 'port', `« ${name} » : port ${port} déjà utilisé`, { level: 'warn', notify: true });
    }
  }

  onExit(name, child, code, signal) {
    const rt = this.runtime(name);
    if (rt.child !== child) return;
    const ranFor = Date.now() - (rt.startedAt || Date.now());
    rt.child = null;
    rt.pid = null;
    rt.cports = []; rt.web = {};
    rt.lastExit = { code, signal, at: new Date().toISOString() };
    this.sys(name, `Processus terminé (code=${code}, signal=${signal})`);
    const app = this.apps[name];
    clearTimeout(rt.healthTimer);
    if (rt.stopping || !app) { rt.status = 'stopped'; rt.stopping = false; bus.changed(name); return; }
    rt.status = 'crashed';
    const why = signal ? `signal ${signal}` : `code ${code}`;
    if (!app.autorestart) {
      this.event(name, 'crash', `« ${name} » s'est arrêtée (${why})`, { level: 'error', notify: true });
      return;
    }
    if (ranFor > 30000) rt.restarts = 0;
    const delay = Math.min(30000, 1000 * 2 ** rt.restarts);
    rt.restarts++;
    rt.status = 'restarting';
    // une fois, ça arrive ; trois plantages de suite méritent une notification
    this.event(name, 'crash', rt.restarts >= 3 ? `« ${name} » a planté ${rt.restarts} fois de suite (${why})` : `« ${name} » a planté (${why}), redémarrage`,
      { level: rt.restarts >= 3 ? 'error' : 'warn', notify: rt.restarts === 3 });
    this.sys(name, `Redémarrage automatique dans ${delay / 1000}s (tentative ${rt.restarts})`);
    const again = () => {
      if (!this.apps[name] || rt.status !== 'restarting') return;
      // mise à jour ou installation en cours : on relance quand elle est finie
      if (rt.busy) { rt.restartTimer = setTimeout(again, 1000); return; }
      this.start(name).catch((e) => {
        this.sys(name, e.message);
        if (rt.child || rt.status !== 'restarting') return;
        rt.status = 'crashed';
        this.event(name, 'crash', `« ${name} » n'a pas pu redémarrer : ${e.message}`, { level: 'error', notify: true });
      });
    };
    rt.restartTimer = setTimeout(again, delay);
  }

  stop(name) {
    this.get(name);
    const rt = this.runtime(name);
    clearTimeout(rt.restartTimer);
    clearTimeout(rt.healthTimer);
    const child = rt.child;
    if (!child) { rt.status = 'stopped'; bus.changed(name); return Promise.resolve(this.view(name)); }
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
    const [files, stashes, unpushed] = await Promise.all([git.changes(app.dir), git.stashCount(app.dir), git.unpushed(app.dir)]);
    return { repo: true, remote, branch, head, log, changes: status, files, stashes, unpushed, branches, author: git.author(), ...ab };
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

  /**
   * git pull + npm install si besoin + build + redémarrage si l'app tournait.
   * Si l'installation, le build ou le redémarrage échoue (l'app s'arrête, ou ne répond plus à son
   * contrôle de santé), l'app revient toute seule à la version d'avant et le commit fautif est noté :
   * la mise à jour automatique ne le réessaie pas tant qu'un nouveau commit n'est pas publié.
   */
  async update(name, { force = false, auto = false, keepLocal = false, upload = null } = {}) {
    const app = this.get(name);
    if (app.container) return this.updateContainer(name, { force, auto });
    if (app.source && !(await git.isRepo(app.dir))) return this.updateSource(name, { force, auto, upload });
    if (keepLocal) {
      // modifications locales : mises de côté, mise à jour, puis reprises
      const stashed = (await git.changes(app.dir)).length > 0;
      if (stashed) await this.gitStash(name, 'push', 'Avant mise à jour');
      try { return await this.update(name, { force, auto }); } finally {
        if (stashed) await this.gitStash(name, 'pop').catch((e) => this.sys(name, `Reprise des modifications impossible (${e.message}) : elles restent mises de côté (onglet Git)`));
      }
    }
    return this.withBusy(name, 'mise à jour', async () => {
      if (!(await git.isRepo(app.dir))) throw new Error("Cette app n'est pas un dépôt Git");
      const before = await git.head(app.dir);
      this.sys(name, 'git pull --ff-only');
      await git.fetch(app.dir);
      if (auto && app.badCommit && (await git.upstreamHead(app.dir)) === app.badCommit) {
        this.sys(name, `Mise à jour automatique ignorée : ${app.badCommit.slice(0, 7)} a déjà échoué (en attente d'un nouveau commit)`);
        return { updated: false, head: before, skipped: app.badCommit };
      }
      await git.pull(app.dir);
      const after = await git.head(app.dir);
      this.runtime(name).updateAvailable = false;
      if (before === after && !force) {
        this.sys(name, 'Déjà à jour');
        return { updated: false, head: after };
      }
      const files = before === after ? [] : await git.changedFiles(app.dir, before, after);
      this.sys(name, `Mise à jour ${before.slice(0, 7)} → ${after.slice(0, 7)} (${files.length} fichier(s))`);
      const wasRunning = !!this.runtime(name).child;
      try {
        if (force || files.some((f) => DEPS_RE.test(f))) await this.installDeps(name, true);
        if (app.build) await this.exec(name, app.build, this.cwd(app), this.appEnv(app));
        if (wasRunning) { await this.restart(name); await this.verifyStart(name); }
      } catch (err) {
        if (before === after) throw err; // réinstallation forcée : rien à annuler
        this.sys(name, `ÉCHEC de la mise à jour vers ${after.slice(0, 7)} : ${err.message}`);
        await this.rollbackTo(name, before, after, err.message, wasRunning);
        throw Object.assign(new Error(`Mise à jour annulée (${err.message}) : retour à ${before.slice(0, 7)}`), { status: 409, rolledBack: true });
      }
      const subject = await git.subject(app.dir, after);
      app.previousHead = before;
      app.lastUpdate = { from: before, to: after, at: new Date().toISOString(), ok: true, subject };
      delete app.badCommit;
      this.save();
      this.event(name, 'update', `« ${name} » mise à jour : ${subject || after.slice(0, 7)}`, { notify: true, data: { from: before, to: after } });
      return { updated: true, from: before, to: after, files, restarted: wasRunning };
    });
  }

  /** Revient au commit `target` (fichiers, dépendances, build) et relance l'app si demandé. */
  async rollbackTo(name, target, from, reason, restart) {
    const app = this.get(name);
    this.sys(name, `Retour arrière vers ${target.slice(0, 7)}${reason ? ` (${reason})` : ''}`);
    await this.stop(name);
    try {
      await git.resetTo(app.dir, target);
      const files = await git.changedFiles(app.dir, target, from).catch(() => []);
      if (files.some((f) => DEPS_RE.test(f))) await this.installDeps(name, true);
      if (app.build) await this.exec(name, app.build, this.cwd(app), this.appEnv(app));
      if (restart) { this.runtime(name).restarts = 0; await this.start(name); }
    } catch (e) {
      this.sys(name, `ÉCHEC du retour arrière : ${e.message}`);
      this.event(name, 'rollback-failed', `Retour arrière de « ${name} » impossible : ${e.message}`, { level: 'error', notify: true });
      throw e;
    }
    app.badCommit = from;
    app.previousHead = from;
    app.lastUpdate = { from: target, to: from, at: new Date().toISOString(), ok: false, rolledBack: true, error: reason || null };
    this.save();
    this.event(name, 'rollback', reason
      ? `« ${name} » : mise à jour ${from.slice(0, 7)} annulée (${reason}), retour à ${target.slice(0, 7)}`
      : `« ${name} » revenue à ${target.slice(0, 7)}`, { level: reason ? 'error' : 'info', notify: !!reason });
  }

  /** Bouton « Revenir à la version précédente ». Refaire un retour arrière ré-applique la version récente. */
  async rollback(name) {
    const app = this.get(name);
    if (app.source && !app.git) return this.rollbackSource(name);
    if (!app.previousHead) throw Object.assign(new Error('Aucune version précédente connue (pas encore de mise à jour)'), { status: 400 });
    return this.withBusy(name, 'retour arrière', async () => {
      const current = await git.head(app.dir);
      const target = app.previousHead;
      const wasRunning = !!this.runtime(name).child || this.runtime(name).status === 'restarting';
      await this.rollbackTo(name, target, current, null, wasRunning);
      return { from: current, to: target, restarted: wasRunning, subject: await git.subject(app.dir, target) };
    });
  }

  /** Après un redémarrage : l'app doit rester en marche (et répondre à son contrôle de santé s'il y en a un). */
  async verifyStart(name) {
    const app = this.get(name);
    const rt = this.runtime(name);
    const t0 = Date.now();
    while (Date.now() - t0 < VERIFY_MS) {
      await new Promise((r) => setTimeout(r, 250));
      if (rt.status !== 'running' || !rt.child) {
        const e = rt.lastExit;
        throw new Error(`l'app s'est arrêtée après la mise à jour${e ? ` (${e.signal ? 'signal ' + e.signal : 'code ' + e.code})` : ''}`);
      }
    }
    if (app.healthPath) {
      let last;
      for (let i = 0; i < 6; i++) {
        last = await this.probeHealth(name);
        if (last.ok) return;
        await new Promise((r) => setTimeout(r, 2500));
      }
      throw new Error(`contrôle de santé ${app.healthPath} en échec (${last.error || 'HTTP ' + last.status})`);
    }
  }

  // ---------- contrôle de santé ----------
  /** GET http://127.0.0.1:<port><healthPath> : réponse < 500 en moins de 5 s = en bonne santé. */
  probeHealth(name) {
    const app = this.get(name);
    const ports = this.ports(name);
    const port = app.port || (ports[0] && ports[0].port);
    if (!port) return Promise.resolve({ ok: false, error: 'aucun port ouvert' });
    const t = Date.now();
    return new Promise((resolve) => {
      const req = require('http').get({ host: '127.0.0.1', port, path: app.healthPath || '/', headers: { 'user-agent': 'StackDroid-health' } }, (r) => {
        r.resume();
        resolve({ ok: r.statusCode < 500, status: r.statusCode, ms: Date.now() - t });
      });
      req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
      req.setTimeout(5000, () => req.destroy(Object.assign(new Error('délai dépassé (5 s)'), { code: 'délai dépassé (5 s)' })));
    });
  }

  scheduleHealth(name, delay) {
    const rt = this.runtime(name);
    clearTimeout(rt.healthTimer);
    const app = this.apps[name];
    if (!app || !app.healthPath || !rt.child) { if (app && !app.healthPath) rt.health = null; return; }
    const every = Math.max(5, Number(app.healthInterval) || 30) * 1000;
    rt.healthTimer = setTimeout(() => this.checkHealth(name).catch(() => {}), delay ?? every);
    rt.healthTimer.unref?.();
  }

  async checkHealth(name) {
    const app = this.apps[name]; const rt = this.runtime(name);
    if (!app || !app.healthPath || !rt.child || rt.busy) return this.scheduleHealth(name);
    const r = await this.probeHealth(name);
    if (!rt.child) return undefined;
    const h = rt.health || (rt.health = { fails: 0 });
    const was = h.ok;
    Object.assign(h, { ok: r.ok, status: r.status || null, ms: r.ms || null, error: r.error || null, at: new Date().toISOString() });
    if (r.ok) {
      if (h.fails >= HEALTH_FAILS || was === false) this.event(name, 'health', `« ${name} » répond de nouveau`, { level: 'info' });
      h.fails = 0;
    } else {
      h.fails++;
      this.sys(name, `Contrôle de santé ${app.healthPath} : ne répond plus (${r.error || 'HTTP ' + r.status}, ${h.fails}/${HEALTH_FAILS})`);
      if (h.fails >= HEALTH_FAILS && app.autorestart) {
        this.event(name, 'health', `« ${name} » ne répond plus (${r.error || 'HTTP ' + r.status}) : redémarrage`, { level: 'error', notify: true });
        h.fails = 0;
        await this.restart(name).catch((e) => this.sys(name, `ÉCHEC du redémarrage : ${e.message}`));
        return undefined; // start() reprogramme le contrôle
      }
    }
    bus.changed(name);
    return this.scheduleHealth(name);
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
        if (app.container) { await this.updateContainer(name, { auto: true }); return; }
        if (app.source && !app.git) { if (['url', 'npm'].includes(app.source.type)) await this.updateSource(name, { auto: true }); return; }
        const { behind } = await this.checkUpdates(name);
        if (behind > 0) { this.sys(name, `Auto-update : ${behind} nouveau(x) commit(s)`); await this.update(name, { auto: true }); }
      } catch (e) { this.sys(name, `Auto-update échouée : ${e.message}`); }
    }, ms);
    this.timers[name].unref?.();
  }

  // ---------- sources hors Git : archive, adresse, paquet npm, dossier du téléphone ----------
  /** Lit la source demandée dans les options d'ajout (ou null). */
  sourceFrom(opts) {
    if (opts.archive) {
      if (!UPLOAD_RE.test(String(opts.archive))) throw Object.assign(new Error('Archive envoyée inconnue'), { status: 400 });
      if (!fs.existsSync(path.join(UPLOADS_DIR, opts.archive))) throw Object.assign(new Error('Archive envoyée introuvable (expirée ?) : renvoyez le fichier'), { status: 400 });
      return { type: 'archive', upload: opts.archive, file: opts.archiveName ? String(opts.archiveName).slice(0, 120) : null };
    }
    if (opts.archiveUrl) return { type: 'url', url: sources.archiveUrl(opts.archiveUrl) };
    if (opts.npm) return { type: 'npm', npm: String(opts.npm).trim() };
    if (opts.local) return { type: 'local', path: sources.checkLocal(opts.local) };
    return null;
  }

  /** Enregistre un fichier envoyé (archive) ; renvoie son identifiant pour POST /api/apps { archive }. */
  saveUpload(buf, name = '') {
    const ext = /\.tar\.gz$/i.test(name) ? 'tar.gz' : /\.tgz$/i.test(name) ? 'tgz' : /\.tar$/i.test(name) ? 'tar' : buf[0] === 0x1f && buf[1] === 0x8b ? 'tgz' : 'zip';
    sources.readArchive(buf, `x.${ext}`); // vérifie que c'est bien une archive lisible
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    // ménage : envois de plus d'un jour
    for (const f of fs.readdirSync(UPLOADS_DIR)) { try { if (Date.now() - fs.statSync(path.join(UPLOADS_DIR, f)).mtimeMs > 86400000) fs.rmSync(path.join(UPLOADS_DIR, f)); } catch (_) { /* ignore */ } }
    const id = `${crypto.randomBytes(8).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(UPLOADS_DIR, id), buf);
    return { id, size: buf.length, name: name || null };
  }

  /** Télécharge / copie la source de l'app dans `dir` (keep : dossiers de données à ne pas écraser). */
  async fetchSource(name, dir, { keep = null, upload = null, prefetched = null, onProgress } = {}) {
    const app = this.get(name); const src = app.source;
    if (src.type === 'local') {
      this.sys(name, `Copie depuis le dossier du téléphone ${src.path}`);
      // empreinte prise avant la copie : un fichier modifié pendant celle-ci est repris à la vérification suivante
      const signature = sources.signature(src.path);
      const r = sources.syncDir(src.path, dir);
      src.signature = signature;
      src.updatedAt = new Date().toISOString();
      app.sourceFetched = true; this.save();
      return { changed: r.changed.concat(r.removed) };
    }
    let buf; let hint = '';
    if (src.type === 'archive') {
      const id = upload || src.upload;
      const file = path.join(UPLOADS_DIR, String(id || ''));
      if (!id || !UPLOAD_RE.test(id) || !fs.existsSync(file)) throw Object.assign(new Error('Archive introuvable : renvoyez le fichier'), { status: 400 });
      this.sys(name, `Extraction de l'archive ${src.file || id}`);
      buf = fs.readFileSync(file); hint = id;
    } else if (src.type === 'url') {
      if (prefetched) buf = prefetched;
      else { this.sys(name, `Téléchargement de ${src.url}`); ({ buf } = await sources.download(src.url, { onProgress })); }
      hint = src.url;
      src.hash = crypto.createHash('sha1').update(buf).digest('hex');
    } else if (src.type === 'npm') {
      const r = await sources.npmResolve(src.npm);
      this.sys(name, `Paquet npm ${r.name}@${r.version}`);
      ({ buf } = await sources.download(r.tarball, { onProgress })); hint = 'x.tgz';
      src.version = r.version; src.package = r.name;
    }
    const entries = sources.readArchive(buf, hint);
    const n = sources.extractTo(entries, dir, { keep });
    const files = sources.stripRoot(entries).map((e) => e.name);
    this.sys(name, `${n} fichier(s) extrait(s)`);
    if (src.type === 'archive') { fs.rmSync(path.join(UPLOADS_DIR, upload || src.upload), { force: true }); delete src.upload; }
    src.updatedAt = new Date().toISOString();
    app.sourceFetched = true; this.save();
    return { changed: files };
  }

  /** Copie de sécurité des fichiers de l'app (hors dépendances et données) avant une mise à jour sans Git. */
  snapshot(dir) {
    const files = {}; let size = 0;
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (!rel && sources.KEEP_ON_UPDATE.has(e.name)) continue;
        if (e.name === '.git' || e.name === 'node_modules') continue;
        if (e.isDirectory()) walk(r);
        else if (e.isFile()) { const b = fs.readFileSync(path.join(dir, r)); size += b.length; if (size > 80 * 1024 * 1024) throw new Error('app trop grosse pour une copie de sécurité'); files[r] = b; }
      }
    };
    walk('');
    return files;
  }
  restoreSnapshot(dir, files) {
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (!rel && sources.KEEP_ON_UPDATE.has(e.name)) continue;
        if (e.name === '.git' || e.name === 'node_modules') continue;
        if (e.isDirectory()) walk(r); else if (!(r in files)) fs.rmSync(path.join(dir, r), { force: true });
      }
    };
    walk('');
    for (const [r, b] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, r)), { recursive: true }); fs.writeFileSync(path.join(dir, r), b); }
  }

  /**
   * Mise à jour d'une app sans Git : nouvelle version de l'archive (envoyée ou en ligne), du paquet npm, ou du
   * dossier du téléphone. Comme pour Git : npm install si besoin, build, redémarrage, et retour à la version
   * d'avant si elle ne démarre pas.
   */
  async updateSource(name, { force = false, upload = null, auto = false } = {}) {
    const app = this.get(name);
    if (!app.source) throw Object.assign(new Error('Cette app n’a pas de source à mettre à jour'), { status: 400 });
    return this.withBusy(name, 'mise à jour', async () => {
      const src = app.source;
      if (src.type === 'archive' && !upload) throw Object.assign(new Error('Envoyez la nouvelle archive (.zip / .tgz)'), { status: 400 });
      if (src.type === 'npm' && !force) {
        const r = await sources.npmResolve(src.npm);
        if (r.version === src.version) { this.sys(name, `Déjà à jour (${r.name}@${r.version})`); return { updated: false, version: r.version }; }
      }
      let prefetched = null;
      if (src.type === 'url' && !force) {
        this.sys(name, `Téléchargement de ${src.url}`);
        ({ buf: prefetched } = await sources.download(src.url));
        if (crypto.createHash('sha1').update(prefetched).digest('hex') === src.hash) { this.sys(name, 'Archive inchangée : déjà à jour'); return { updated: false }; }
      }
      if (src.type === 'local' && !force && src.signature && sources.signature(src.path) === src.signature) {
        if (!auto) this.sys(name, 'Dossier inchangé : déjà à jour');
        return { updated: false };
      }
      const before = this.snapshot(app.dir);
      const beforeVersion = src.version || null;
      const wasRunning = !!this.runtime(name).child;
      let changed = [];
      try {
        ({ changed } = await this.fetchSource(name, app.dir, { keep: sources.KEEP_ON_UPDATE, upload, prefetched }));
        if (force || changed.some((f) => DEPS_RE.test(f))) await this.installDeps(name, true);
        if (app.build) await this.exec(name, app.build, this.cwd(app), this.appEnv(app));
        if (wasRunning) { await this.restart(name); await this.verifyStart(name); }
      } catch (err) {
        this.sys(name, `ÉCHEC de la mise à jour : ${err.message} — retour à la version d'avant`);
        await this.stop(name);
        this.restoreSnapshot(app.dir, before);
        if (beforeVersion) src.version = beforeVersion;
        this.save();
        if (changed.some((f) => DEPS_RE.test(f))) await this.installDeps(name, true).catch(() => {});
        if (wasRunning) await this.start(name).catch(() => {});
        this.event(name, 'rollback', `« ${name} » : mise à jour annulée (${err.message}), version d'avant remise`, { level: 'error', notify: true });
        throw Object.assign(new Error(`Mise à jour annulée (${err.message}) : version d'avant remise`), { status: 409, rolledBack: true });
      }
      this.snapshots = this.snapshots || {};
      this.snapshots[name] = before;
      app.lastUpdate = { at: new Date().toISOString(), ok: true, subject: src.type === 'npm' ? `${src.package || src.npm}@${src.version}` : src.type === 'local' ? `${changed.length} fichier(s) synchronisé(s)` : (src.file || src.url || 'nouvelle archive') };
      this.save();
      this.event(name, 'update', `« ${name} » mise à jour : ${app.lastUpdate.subject}`, { notify: !auto });
      return { updated: true, files: changed.length, version: src.version || null, restarted: wasRunning };
    });
  }

  /** Retour à la version d'avant la dernière mise à jour sans Git (gardée en mémoire jusqu'au redémarrage de StackDroid). */
  async rollbackSource(name) {
    const app = this.get(name);
    const snap = this.snapshots && this.snapshots[name];
    if (!snap) throw Object.assign(new Error('Aucune version précédente gardée'), { status: 400 });
    return this.withBusy(name, 'retour arrière', async () => {
      const wasRunning = !!this.runtime(name).child;
      const current = this.snapshot(app.dir);
      await this.stop(name);
      this.restoreSnapshot(app.dir, snap);
      this.snapshots[name] = current;
      const deps = new Set([...Object.keys(current), ...Object.keys(snap)].filter((f) => DEPS_RE.test(f)));
      if ([...deps].some((f) => !current[f] || !snap[f] || !current[f].equals(snap[f]))) await this.installDeps(name, true).catch(() => {});
      if (app.build) await this.exec(name, app.build, this.cwd(app), this.appEnv(app)).catch(() => {});
      if (wasRunning) await this.start(name);
      if (app.source && app.source.type === 'local') delete app.source.signature; // pour pouvoir resynchroniser
      app.lastUpdate = { at: new Date().toISOString(), ok: false, rolledBack: true, subject: 'version précédente' };
      this.save();
      this.event(name, 'rollback', `« ${name} » revenue à la version précédente`, {});
      return { ok: true, restarted: wasRunning };
    });
  }

  /** Dossier du téléphone : resynchronisation automatique toutes les N secondes si des fichiers ont changé. */
  scheduleSync(name) {
    this.syncTimers = this.syncTimers || {};
    clearInterval(this.syncTimers[name]); delete this.syncTimers[name];
    const app = this.apps[name];
    if (!app || !app.source || app.source.type !== 'local' || !app.autoSync) return;
    this.syncTimers[name] = setInterval(() => {
      const rt = this.runtime(name);
      if (rt.busy || !this.apps[name]) return;
      let sig; try { sig = sources.signature(app.source.path); } catch (_) { return; }
      if (sig === app.source.signature) return;
      this.sys(name, 'Fichiers modifiés dans le dossier du téléphone : synchronisation');
      this.updateSource(name, { auto: true }).catch((e) => this.sys(name, `Synchronisation : ${e.message}`));
    }, app.autoSync * 1000);
    this.syncTimers[name].unref?.();
  }

  // ---------- modules natifs ----------
  nativeInfo(name) {
    const app = this.get(name);
    return native.analyze(this.cwd(app), this.readLogs(name, 400));
  }
  async nativeFix(name, from) {
    const app = this.get(name);
    const r = native.apply(this.cwd(app), from);
    this.sys(name, r.removed ? `Module natif ${from} retiré de package.json (facultatif)` : `Module natif ${from} remplacé par ${r.to} dans package.json`);
    await this.withBusy(name, 'installation', () => this.setup(name, true));
    return { ...r, view: this.view(name) };
  }

  // ---------- Git : modifier et publier depuis le téléphone ----------
  async gitRepo(name) {
    const app = this.get(name);
    if (!(await git.isRepo(app.dir))) throw Object.assign(new Error("Cette app n'est pas un dépôt Git (initialisez-le d'abord)"), { status: 400 });
    return app;
  }
  async gitDiff(name, file) { const app = await this.gitRepo(name); return git.diff(app.dir, file); }
  async gitDiscard(name, file) {
    const app = await this.gitRepo(name);
    const r = await git.discard(app.dir, file);
    this.sys(name, `Modification annulée : ${file}`);
    return r;
  }
  async gitCommit(name, { message, files, push = false } = {}) {
    const app = await this.gitRepo(name);
    return this.withBusy(name, 'commit', async () => {
      const r = await git.commit(app.dir, { message, files });
      this.sys(name, `git commit ${r.oid.slice(0, 7)} « ${String(message).split('\n')[0]} » (${r.files} fichier(s), ${r.author.name})`);
      if (push) { await this.gitPushInner(name); r.pushed = true; }
      return r;
    });
  }
  async gitPushInner(name) {
    const app = this.get(name);
    const r = await git.push(app.dir);
    this.sys(name, `git push origin ${r.branch}`);
    // ce qui vient d'être envoyé est la version en place : la mise à jour automatique ne doit rien refaire
    this.runtime(name).updateAvailable = false;
    this.event(name, 'push', `« ${name} » : modifications envoyées sur ${r.branch}`, {});
    return r;
  }
  async gitPush(name) { await this.gitRepo(name); return this.withBusy(name, 'envoi (push)', () => this.gitPushInner(name)); }
  /** Récupère les commits distants en fusionnant avec les commits locaux (branches qui ont divergé). */
  async gitSync(name) {
    const app = await this.gitRepo(name);
    return this.withBusy(name, 'synchronisation', async () => {
      const before = await git.head(app.dir);
      const r = await git.merge(app.dir);
      this.sys(name, r.alreadyMerged ? 'Déjà à jour avec le dépôt distant' : `Fusion avec origin : ${before.slice(0, 7)} → ${r.oid.slice(0, 7)}`);
      if (!r.alreadyMerged) {
        const files = await git.changedFiles(app.dir, before, r.oid).catch(() => []);
        if (files.some((f) => DEPS_RE.test(f))) await this.installDeps(name, true);
        if (app.build) await this.exec(name, app.build, this.cwd(app), this.appEnv(app));
        if (this.runtime(name).child) await this.restart(name);
      }
      return r;
    });
  }
  async gitStash(name, op, message) {
    const app = await this.gitRepo(name);
    const r = await git.stash(app.dir, op, message);
    if (op !== 'list') this.sys(name, { push: 'Modifications mises de côté (stash)', pop: 'Modifications reprises (stash pop)', apply: 'Modifications réappliquées (stash apply)', drop: 'Modifications mises de côté supprimées', clear: 'Toutes les mises de côté supprimées' }[op] || `stash ${op}`);
    return r;
  }
  async gitInit(name) {
    const app = this.get(name);
    const r = await git.init(app.dir);
    app.git = true; app.branch = r.branch; this.save();
    this.sys(name, `Dépôt Git créé (branche ${r.branch}), premier commit ${r.oid.slice(0, 7)}`);
    bus.changed(name);
    return r;
  }
  /**
   * Publie l'app : crée le dépôt sur GitHub (compte connecté) ou utilise l'adresse donnée, puis envoie le code.
   * L'app devient une app Git classique (mises à jour, webhook…).
   */
  async gitPublish(name, { url, github: gh, private: priv = true } = {}) {
    const app = this.get(name);
    if (!(await git.isRepo(app.dir))) await this.gitInit(name);
    return this.withBusy(name, 'publication', async () => {
      let remote = url ? git.normalizeUrl(url) : null; let created = null;
      if (!remote && gh) {
        created = await credentials.githubCreateRepo({ name: String(gh === true ? name : gh), private: priv });
        remote = created.cloneUrl;
        this.sys(name, `Dépôt GitHub créé : ${created.fullName}${created.private ? ' (privé)' : ''}`);
      }
      if (!remote) throw Object.assign(new Error('Indiquez une adresse de dépôt ou choisissez GitHub'), { status: 400 });
      // modifications pas encore commitées : on les inclut dans un commit
      if ((await git.changes(app.dir)).length) await git.commit(app.dir, { message: 'Publication depuis StackDroid' });
      await git.setRemote(app.dir, remote);
      await this.gitPushInner(name);
      app.repo = remote; app.git = true; app.branch = await git.currentBranch(app.dir);
      // la source d'origine (archive, npm…) est remplacée par le dépôt
      delete app.source; delete app.sourceFetched;
      this.save();
      bus.changed(name);
      return { remote, created };
    });
  }

  // ---------- conteneurs (images Docker / OCI lancées avec proot) ----------
  /** Variables données au conteneur : réglages, secrets, base PostgreSQL (accessible en 127.0.0.1). */
  containerEnv(app) {
    return { ...(this.usesPostgres(app) ? postgres.appEnv(app) : {}), ...this.userEnv(app) };
  }

  containerView(app) {
    const c = app.container; const img = c.image || {};
    return {
      ref: c.ref, cmd: c.cmd || null, entrypoint: c.entrypoint || null, user: c.user || null, volumes: c.volumes || [], mainPort: c.mainPort || null,
      build: c.build ? { repo: c.build.repo || null, branch: c.build.branch || null, dir: c.build.dir || null, dockerfile: c.build.dockerfile, context: c.build.context, target: c.build.target || null, commit: c.build.commit || null } : null,
      image: c.image ? {
        digest: img.digest, platform: img.platform, size: img.size, created: img.created, pulledAt: img.pulledAt,
        title: img.title, description: img.description, url: img.url, layers: (img.layers || []).length,
        entrypoint: img.entrypoint, cmd: img.cmd, workdir: img.workdir, user: img.user, exposed: img.exposed || [], volumes: img.volumes || [],
      } : null,
      command: c.image ? containers.describe(app) : null,
      mounts: containers.volumes(app).map((v) => ({ guest: v.guest, host: v.host, named: v.named, ...(v.named ? {} : { ok: readable(v.host) }) })),
      declaredPorts: containers.ports(app),
      ready: containers.ready(app),
      interactive: c.image ? containers.interactive(app) : false,
      available: containers.available(),
    };
  }

  /**
   * Nouveau conteneur : options { name, image, port, cmd, entrypoint, user, volumes, env, start, autostart }.
   * containerBuild (au lieu de image) : image construite sur le téléphone à partir d'un Dockerfile,
   * { repo, branch, dockerfile, context, target, args } (dépôt Git cloné dans <app>/src) ou
   * { dir, dockerfile, context, … } (dossier déjà présent : service « build: » d'une stack).
   */
  async addContainer(opts) {
    const { name } = opts;
    if (!containers.available()) throw Object.assign(new Error('Conteneurs indisponibles sur cet appareil (proot introuvable)'), { status: 503 });
    const build = opts.containerBuild ? this.normalizeBuild(opts.containerBuild) : null;
    const ref = build ? { name: this.buildRef(build) } : containers.parseRef(opts.image);
    const target = path.join(APPS_DIR, name);
    // volumes d'une sauvegarde restaurée ou d'un conteneur supprimé du même nom : réutilisés
    this.checkDirFree(name, target);
    const lines = (v) => (Array.isArray(v) ? v : String(v || '').split('\n')).map((x) => String(x).trim()).filter(Boolean);
    const record = this.apps[name] = {
      name, dir: target, kind: 'container', repo: null, branch: null, script: null, build: '', port: null,
      env: opts.env && typeof opts.env === 'object' ? opts.env : {},
      autostart: !!opts.autostart, autorestart: opts.autorestart !== false,
      autoUpdate: Number(opts.autoUpdate) || 0, createdAt: new Date().toISOString(),
      container: {
        ref: ref.name, image: null, ...(build ? { build } : {}), cmd: opts.cmd ? String(opts.cmd) : null, entrypoint: opts.entrypoint ? String(opts.entrypoint) : null,
        user: opts.user ? String(opts.user) : null, volumes: lines(opts.volumes), mainPort: Number(opts.port) || null,
        ...(opts.workdir ? { workdir: String(opts.workdir) } : {}),
        // stack : noms des autres services (→ 127.0.0.1 dans /etc/hosts) et hôtes ajoutés (extra_hosts)
        ...(Array.isArray(opts.aliases) && opts.aliases.length ? { aliases: opts.aliases.map(String).filter((x) => /^[\w.-]+$/.test(x)) } : {}),
        ...(Array.isArray(opts.hosts) && opts.hosts.length ? { hosts: opts.hosts.map(String).filter((x) => /^[\w.:-]+ [\w.-]+$/.test(x)) } : {}),
      },
      ...(opts.stack ? { stack: String(opts.stack), service: String(opts.service || name) } : {}),
      ...(opts.catalog ? { catalog: String(opts.catalog) } : {}),
      ...(opts.healthPath ? { healthPath: String(opts.healthPath) } : {}),
      ...(opts.secrets && typeof opts.secrets === 'object' ? { secrets: opts.secrets } : {}),
    };
    this.save();
    bus.changed(name);
    await this.withBusy(name, build ? 'construction de l’image' : 'téléchargement de l’image', async () => {
      try { await this.freeAppDir(name, target, { container: true, fresh: !!opts.fresh }); } catch (e) { record.installError = e.message; this.save(); throw e; }
      if (this.apps[name] === record) await this.containerSetup(name);
    });
    if (this.apps[name] !== record) throw Object.assign(new Error(`Le conteneur « ${name} » a été supprimé pendant sa création`), { status: 409 });
    this.scheduleAutoUpdate(name);
    if (opts.start) await this.start(name);
    return this.view(name);
  }

  /**
   * Télécharge l'image si besoin (ou à nouveau avec refresh) et (re)crée le système de fichiers du
   * conteneur. Les volumes ne sont jamais effacés.
   */
  async containerSetup(name, { refresh = false } = {}) {
    const app = this.get(name); const c = app.container;
    const rootfs = containers.rootfsOf(app);
    try {
      fs.mkdirSync(app.dir, { recursive: true });
      let info = null; let built = null;
      const tmp = path.join(app.dir, 'rootfs.new');
      if (c.build) {
        // app du catalogue construite avec StackDroid : Dockerfile et fichiers de la version installée
        // (« Recréer » après une mise à jour de StackDroid prend le nouveau bureau commun)
        const fresh = app.catalog && c.build.dir ? catalog.buildFor(app.catalog) : null;
        if (fresh) { c.build = this.normalizeBuild(fresh); this.save(); }
        built = await this.buildImage(name, tmp, { pull: refresh });
      } else if (!c.image || refresh) {
        this.sys(name, `Image ${c.ref} : lecture du registre`);
        info = await containers.inspect(c.ref);
        this.sys(name, `Variante ${info.platform} · ${info.layers.length} couche(s) · ${containers.fmt(info.size)} compressés`);
        await containers.pullLayers(info, { log: (m) => this.sys(name, m), onProgress: this.progress(name, 0, 70) });
      } else {
        // couches effacées du cache (nettoyage) : retéléchargées à l'identique
        await containers.pullLayers({ ref: containers.parseRef(c.ref), layers: c.image.layers }, { log: (m) => this.sys(name, m), onProgress: this.progress(name, 0, 70) });
      }
      if (!built) {
        const layers = info ? info.layers : c.image.layers;
        this.sys(name, 'Création du système de fichiers du conteneur');
        await containers.buildRootfs({ layers }, tmp, { log: (m) => this.sys(name, m), onProgress: this.progress(name, 70, 98) });
      }
      const wasRunning = !!this.runtime(name).child;
      if (wasRunning) await this.stop(name);
      containers.rmrf(rootfs);
      fs.renameSync(tmp, rootfs);
      const image = built || (info ? containers.imageConf(info) : null);
      if (image) { if (c.image && c.image.digest !== image.digest) c.previousDigest = c.image.digest; c.image = image; }
      containers.seedVolumes(app, rootfs);
      if (app.installError) delete app.installError;
      this.save();
      this.sys(name, `Conteneur prêt : ${containers.describe(app)}`);
      if (wasRunning) await this.start(name);
      return { digest: c.image.digest };
    } catch (err) {
      containers.rmrf(path.join(app.dir, 'rootfs.new'));
      containers.rmrf(path.join(app.dir, 'build.tmp'));
      if (err.output && !String(err.message).includes(err.output)) this.sys(name, `Dernières lignes :\n${err.output}`);
      this.sys(name, `ÉCHEC de la création du conteneur : ${err.message}`);
      this.event(name, 'install-failed', `Conteneur « ${name} » : ${err.message}`, { level: 'error', notify: true });
      app.installError = err.message;
      this.save();
      throw err;
    }
  }

  /** Repart d'un conteneur neuf (même image) : tout est effacé sauf les volumes. */
  recreateContainer(name) {
    const app = this.get(name);
    if (!app.container) throw Object.assign(new Error('Ce n’est pas un conteneur'), { status: 400 });
    return this.withBusy(name, 'recréation du conteneur', () => this.containerSetup(name));
  }

  /** Nouvelle version de l'image publiée ? Téléchargée, conteneur recréé (volumes gardés) et relancé. */
  async updateContainer(name, { force = false, auto = false } = {}) {
    const app = this.get(name); const c = app.container;
    if (c.build) return this.updateBuiltContainer(name, { force, auto });
    return this.withBusy(name, 'mise à jour de l’image', async () => {
      const info = await containers.inspect(c.ref);
      const from = c.image ? c.image.digest : null;
      if (!force && from === info.digest && containers.ready(app)) {
        if (!auto) this.sys(name, `Image ${c.ref} déjà à jour`);
        return { updated: false };
      }
      this.sys(name, `Nouvelle version de ${c.ref} : ${(from || '').slice(7, 19) || '—'} → ${info.digest.slice(7, 19)}`);
      await this.containerSetup(name, { refresh: true });
      const r = containers.prune(this.apps);
      if (r.removed) this.sys(name, `Anciennes couches effacées : ${containers.fmt(r.freed)} libérés`);
      this.event(name, 'updated', `« ${name} » : image ${c.ref} mise à jour`, { level: 'info', notify: auto });
      return { updated: true, from: (from || '').slice(7), to: info.digest.slice(7) };
    });
  }

  /** Nom affiché d'une image construite sur le téléphone. */
  buildRef(build) {
    return build.repo ? `git:${build.repo.replace(/^https:\/\//, '').replace(/\.git$/, '')}${build.branch ? '#' + build.branch : ''}` : `build:${path.basename(build.dockerfile.includes('/') ? path.dirname(build.dockerfile) : build.dir)}`;
  }

  /** Options de construction (Dockerfile) vérifiées : chemins relatifs, sans sortie du dossier source. */
  normalizeBuild(b) {
    if (!b || typeof b !== 'object') throw Object.assign(new Error('Construction : options manquantes'), { status: 400 });
    const rel = (p, def) => {
      const v = path.posix.normalize(String(p || def).trim().replace(/\\/g, '/')).replace(/^\/+/, '').replace(/\/+$/, '') || '.';
      if (v === '..' || v.startsWith('../')) throw Object.assign(new Error(`Chemin hors du dépôt : ${p}`), { status: 400 });
      return v;
    };
    const out = {};
    if (b.repo) {
      out.repo = git.normalizeUrl(b.repo);
      if (b.branch) out.branch = String(b.branch).trim();
    } else if (b.dir) {
      out.dir = path.resolve(String(b.dir));
    } else throw Object.assign(new Error('Construction : il faut un dépôt Git (repo) ou un dossier (dir)'), { status: 400 });
    out.context = rel(b.context, '.');
    out.dockerfile = rel(b.dockerfile, path.posix.join(out.context, 'Dockerfile'));
    if (b.target) out.target = String(b.target).trim();
    if (b.args && typeof b.args === 'object' && Object.keys(b.args).length) out.args = Object.fromEntries(Object.entries(b.args).map(([k, v]) => [String(k), String(v)]));
    if (b.commit) out.commit = String(b.commit);
    return out;
  }

  /** Dossier du code à construire : clone du dépôt (<app>/src) ou dossier donné. */
  buildSource(app) {
    const b = app.container.build;
    return b.repo ? path.join(app.dir, 'src') : b.dir;
  }

  /**
   * Construit l'image du conteneur à partir du Dockerfile (dépôt cloné si besoin, git pull si pull) dans
   * dest. Renvoie la configuration d'image (comme containers.imageConf).
   */
  async buildImage(name, dest, { pull = false } = {}) {
    const app = this.get(name); const b = app.container.build;
    const src = this.buildSource(app);
    if (b.repo) {
      if (!(await git.isRepo(src))) {
        containers.rmrf(src);
        this.sys(name, `git clone ${b.repo}${b.branch ? ` (branche ${b.branch})` : ''}`);
        await git.clone(b.repo, src, b.branch, this.progress(name, 0, 10));
      } else if (pull) {
        this.sys(name, 'git pull');
        await git.pull(src);
      }
      b.commit = await git.head(src);
      this.sys(name, `Commit ${b.commit.slice(0, 7)} : ${(await git.subject(src, b.commit).catch(() => '')) || ''}`.trim());
    }
    if (!fs.existsSync(src)) throw Object.assign(new Error(`Dossier du code introuvable : ${src}`), { status: 409 });
    const inside = (rel) => {
      const p = path.resolve(src, rel);
      if (p !== src && !p.startsWith(src + path.sep)) throw Object.assign(new Error(`Chemin hors du dépôt : ${rel}`), { status: 400 });
      return p;
    };
    const dockerfile = inside(b.dockerfile); const context = inside(b.context);
    if (!fs.existsSync(dockerfile)) {
      const found = dockerfileMod.detect(dockerfileMod.listFiles(src));
      let msg = `Pas de ${b.dockerfile} dans ${b.repo ? 'le dépôt' : src}`;
      if (found.dockerfiles.length) msg += ` (Dockerfile trouvés : ${found.dockerfiles.slice(0, 5).join(', ')} : choisissez-en un)`;
      else if (found.composes.length) msg += ` : il contient ${found.composes[0]}, créez plutôt une stack depuis ce dépôt`;
      else msg += ' : ajoutez un Dockerfile au dépôt, ou ajoutez ce code comme une app (Node.js, Python…)';
      throw Object.assign(new Error(msg), { status: 422 });
    }
    this.sys(name, `Construction de l’image : ${b.dockerfile}${b.context !== '.' ? ` (dossier ${b.context})` : ''}${b.target ? `, étape ${b.target}` : ''}`);
    const t0 = Date.now();
    const r = await dockerfileMod.build({
      context, dockerfile, target: b.target || null, args: b.args || {}, dest, work: path.join(app.dir, 'build.tmp'),
      log: (m) => this.sys(name, m), output: (m) => this.log(name, `${m}\n`), onProgress: this.progress(name, b.repo ? 10 : 0, 98),
    });
    for (const w of r.warnings) this.sys(name, `Attention : ${w}`);
    this.sys(name, `Image construite en ${Math.round((Date.now() - t0) / 1000)} s (${r.steps} étape(s), base ${r.from || '—'})`);
    const lab = r.config.labels || {};
    const id = b.commit || crypto.createHash('sha256').update(fs.readFileSync(dockerfile)).digest('hex');
    return {
      ref: app.container.ref, digest: b.commit ? `commit:${id}` : `sha256:${id}`, platform: (({ os, architecture, variant }) => `${os}/${architecture}${variant ? '/' + variant : ''}`)(containers.platform()),
      size: r.size, created: new Date().toISOString(), layers: r.layers, built: true, from: r.from, commit: b.commit || null,
      env: r.config.env, entrypoint: r.config.entrypoint, cmd: r.config.cmd, workdir: r.config.workdir, user: r.config.user,
      exposed: r.config.exposed, volumes: r.config.volumes,
      title: lab['org.opencontainers.image.title'] || null, description: lab['org.opencontainers.image.description'] || null,
      url: lab['org.opencontainers.image.source'] || lab['org.opencontainers.image.url'] || (b.repo || null),
      pulledAt: new Date().toISOString(),
    };
  }

  /** Conteneur construit depuis Git : nouveaux commits ? git pull, reconstruction, relance (volumes gardés). */
  async updateBuiltContainer(name, { force = false, auto = false } = {}) {
    const app = this.get(name); const c = app.container; const b = c.build;
    return this.withBusy(name, 'mise à jour depuis Git', async () => {
      const src = this.buildSource(app);
      let from = b.commit || null; let to = from;
      if (b.repo && (await git.isRepo(src))) {
        await git.fetch(src);
        to = await git.upstreamHead(src) || from;
        if (!force && to === from && containers.ready(app)) {
          if (!auto) this.sys(name, `Dépôt déjà à jour (${(from || '').slice(0, 7)})`);
          return { updated: false };
        }
        if (to !== from) this.sys(name, `Nouveau commit : ${(from || '—').slice(0, 7)} → ${(to || '').slice(0, 7)}`);
      } else if (!force && containers.ready(app)) {
        if (!auto) this.sys(name, 'Rien à mettre à jour (pas de dépôt Git) : utilisez « Recréer » pour reconstruire');
        return { updated: false };
      }
      await this.containerSetup(name, { refresh: true });
      const r = containers.prune(this.apps);
      if (r.removed) this.sys(name, `Anciennes couches effacées : ${containers.fmt(r.freed)} libérés`);
      this.event(name, 'updated', `« ${name} » : image reconstruite${b.commit ? ` (commit ${b.commit.slice(0, 7)})` : ''}`, { level: 'info', notify: auto });
      return { updated: true, from: (from || '').slice(0, 12), to: (b.commit || '').slice(0, 12) };
    });
  }

  /** Réglages propres au conteneur (appliqués au prochain démarrage). */
  patchContainer(app, v) {
    if (!v || typeof v !== 'object') return;
    const c = app.container;
    // autre image (ou autre étiquette) : prise en compte par « Mettre à jour l'image »
    if (v.ref && !c.build && String(v.ref).trim() !== c.ref) c.ref = containers.parseRef(v.ref).name;
    // conteneur construit depuis Git : autre branche, autre Dockerfile, autre étape (au prochain « Mettre à jour »)
    if (c.build && v.build && typeof v.build === 'object') {
      const nb = this.normalizeBuild({ ...c.build, ...v.build });
      if (c.build.repo && nb.branch !== c.build.branch) {
        throw Object.assign(new Error('Changer de branche : créez un nouveau conteneur depuis cette branche'), { status: 400 });
      }
      c.build = { ...nb, ...(c.build.commit ? { commit: c.build.commit } : {}) };
    }
    for (const k of ['cmd', 'entrypoint', 'user']) if (k in v) c[k] = v[k] == null || String(v[k]).trim() === '' ? null : String(v[k]).trim();
    if ('volumes' in v) {
      const list = (Array.isArray(v.volumes) ? v.volumes : String(v.volumes || '').split('\n')).map((x) => String(x).trim()).filter(Boolean);
      for (const x of list) if (!x.startsWith('/')) throw Object.assign(new Error(`Volume invalide : ${x} (chemin absolu, ex. /data ou /sdcard/dossier:/data)`), { status: 400 });
      c.volumes = list;
    }
    if ('mainPort' in v) c.mainPort = Number(v.mainPort) || null;
  }

  /** Rust, Go, PHP… : ports où les processus de l'app écoutent (lus dans /proc). */
  probeListening(name) {
    const rt = this.rt[name]; if (!rt || !rt.child) return;
    let real = [];
    try { real = require('./listening').listeningPorts(rt.pid); } catch (_) { return; }
    const open = real.map((r) => ({ requested: r.port, port: r.port, local: r.local }));
    const before = new Set((rt.cports || []).map((x) => x.port));
    for (const x of open) if (!before.has(x.port)) this.sys(name, `Port ${x.port} ouvert${rt.startedAt ? ` après ${Math.round((Date.now() - rt.startedAt) / 1000)} s` : ''}`);
    if (JSON.stringify(open) !== JSON.stringify(rt.cports || [])) { rt.cports = open; bus.changed(name); }
  }

  /** Ports réellement ouverts par le conteneur (connexion testée sur les ports déclarés). */
  probeContainerPorts(name) {
    const app = this.apps[name]; const rt = this.rt[name];
    if (!app || !rt || !rt.child || rt.probing) return;
    const list = containers.ports(app);
    // ports où le service écoute vraiment (lus dans /proc), y compris ceux que l'image ne déclare pas
    let real = [];
    try { real = require('./listening').listeningPorts(rt.pid); } catch (_) { /* /proc illisible */ }
    for (const r of real) if (!list.some((x) => x.port === r.port)) list.push({ requested: r.port, port: r.port, undeclared: true, local: r.local });
    if (!list.length) return;
    rt.probing = true;
    const net = require('net');
    Promise.all(list.map((x) => new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port: x.port });
      const done = (ok) => { s.destroy(); resolve(ok ? x : null); };
      s.setTimeout(600, () => done(false));
      s.once('connect', () => done(true));
      s.once('error', () => done(false));
    }))).then((r) => {
      rt.probing = false;
      const open = r.filter(Boolean);
      // en écoute d'après /proc mais pas joignable en 127.0.0.1 (ex. ::1 seulement) : compté quand même
      for (const x of list) if (x.undeclared && !open.includes(x)) open.push(x);
      const before = new Set((rt.cports || []).map((x) => x.port));
      for (const x of open) {
        if (before.has(x.port)) continue;
        const secs = rt.startedAt ? Math.round((Date.now() - rt.startedAt) / 1000) : null;
        this.sys(name, `Port ${x.port} ouvert${x.requested !== x.port ? ` (${x.requested} dans le conteneur)` : ''}${x.undeclared ? ' (non déclaré par l\'image)' : ''}${secs != null ? ` après ${secs} s` : ''}`);
      }
      const changed = JSON.stringify(open) !== JSON.stringify(rt.cports || []);
      rt.cports = open;
      if (changed) bus.changed(name);
    });
  }

  // ---------- cycle de vie du démon ----------
  /** Relevé processeur / mémoire des apps en marche (toutes les 5 s). */
  sampleStats() {
    const roots = {};
    for (const [n, rt] of Object.entries(this.rt)) if (rt.child && rt.pid) roots[n] = rt.pid;
    this.stats.sample(roots);
    for (const n of Object.keys(roots)) {
      if (this.apps[n] && this.apps[n].container) this.probeContainerPorts(n);
      else if (this.apps[n] && tc.detect(this.cwd(this.apps[n]))) this.probeListening(n);
      this.probeWebPorts(n);
    }
  }

  async boot() {
    this.sampleStats();
    this.statsTimer = setInterval(() => this.sampleStats(), Number(process.env.DROIDNODE_STATS_MS) || 5000);
    this.statsTimer.unref?.();
    for (const name of Object.keys(this.apps)) {
      // instances orphelines d'un précédent démon (fermé brutalement) : elles bloqueraient les ports
      if (!this.apps[name].autostart || this.apps[name].stack) await this.reapOrphans(name).catch(() => {});
      this.scheduleAutoUpdate(name);
      this.scheduleSync(name);
      // les services d'une stack démarrent dans l'ordre de leurs dépendances (stacks.js)
      if (this.apps[name].autostart && !this.apps[name].stack) await this.start(name).catch((e) => this.sys(name, e.code === 'ELSEWHERE' ? e.message : `Autostart échoué : ${e.message}`));
    }
  }
  async shutdown() {
    clearInterval(this.statsTimer);
    for (const t of Object.values(this.syncTimers || {})) clearInterval(t);
    for (const j of Object.values(this.jobs || {})) if (j.child) { try { process.kill(-j.child.pid, 'SIGTERM'); } catch (_) { /* ignore */ } }
    await Promise.all(Object.keys(this.apps).map((n) => this.stop(n).catch(() => {})));
    await postgres.stop();
  }
}

module.exports = { Manager, NAME_RE, MASK };
