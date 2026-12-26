'use strict';
// Sauvegarde légère, faite chaque jour (.dnbackup = JSON compressé gzip) ; la sauvegarde complète est dans
// fullbackup.js. Contenu de la légère :
//   - réglages des apps (dépôt, branche, commande, port, variables, secrets*, santé…) ;
//   - fichiers des apps sans dépôt Git (créées depuis un modèle ou un dossier), hors node_modules ;
//   - bases PostgreSQL (pg_dump de chaque app) ;
//   - partages Wi-Fi, tunnels, comptes Git*.
//   (* seulement si « avec les secrets » : le fichier contient alors des mots de passe et tokens.)
// Une sauvegarde automatique est faite chaque jour dans <DROIDNODE_HOME>/backups (7 gardées).
// La restauration ajoute ce qui manque (re-clone les dépôts, recrée les bases) sans écraser l'existant.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { HOME, APPS_DIR } = require('./paths');
const credentials = require('./credentials');
const log = require('./logger');
const { postgres } = require('./postgres');

const DIR = path.join(HOME, 'backups');
const FULL_RE = /^(import-)?complete-/;
const KEEP_AUTO = 7;
const MAX_APP_FILES = 25 * 1024 * 1024; // fichiers d'une app sans Git : au-delà, non sauvegardés
const SKIP = new Set(['node_modules', '.git', '.next', '.cache', 'dist', 'build', '.turbo']);
const KEPT = ['healthInterval', 'template', 'tasks', 'power', 'inspect', 'source', 'autoSync'];
const FILE_RE = /^[\w.-]+\.dnbackup$/;

function packDir(dir, skip = SKIP) {
  const files = {}; let size = 0;
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!skip.has(e.name)) walk(r); continue; }
      if (!e.isFile()) continue;
      const buf = fs.readFileSync(path.join(dir, r));
      size += buf.length;
      if (size > MAX_APP_FILES) throw new Error(`plus de ${MAX_APP_FILES >> 20} Mo de fichiers`);
      files[r] = buf.toString('base64');
    }
  };
  walk('');
  return files;
}
function unpackDir(files, dir) {
  const root = path.resolve(dir) + path.sep;
  for (const [rel, b64] of Object.entries(files)) {
    const out = path.resolve(dir, rel);
    if (!out.startsWith(root)) continue; // protection contre « ../ »
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(b64, 'base64'));
  }
}

/** Réglages d'une app enregistrée → options de manager.add() pour la recréer (hors origine des fichiers). */
function addOptions(name, c, stacks = null) {
  const opts = {
    name, branch: c.branch, script: c.script, build: c.build, port: c.port, env: c.env || {},
    autostart: c.autostart, autorestart: c.autorestart !== false, autoUpdate: c.autoUpdate, healthPath: c.healthPath, start: false,
    root: c.root, secrets: c.secrets, requiredSecrets: c.requiredSecrets,
  };
  if (c.container) {
    Object.assign(opts, c.container.build ? { containerBuild: (c.catalog && require('./catalog').buildFor(c.catalog)) || c.container.build } : { image: c.container.ref });
    Object.assign(opts, { cmd: c.container.cmd, entrypoint: c.container.entrypoint, user: c.container.user, volumes: c.container.volumes, port: c.container.mainPort,
      workdir: c.container.workdir, aliases: c.container.aliases, hosts: c.container.hosts, catalog: c.catalog });
    if (c.stack && stacks && stacks.stacks[c.stack]) Object.assign(opts, { stack: c.stack, service: c.service });
  }
  return opts;
}

class Backup {
  constructor({ manager, network, tunnels, stacks = null, version }) {
    Object.assign(this, { manager, network, tunnels, stacks, version });
    fs.mkdirSync(DIR, { recursive: true });
  }

  /** Contenu de la sauvegarde (objet). */
  async build({ secrets = true, databases = true } = {}) {
    const m = this.manager;
    const out = { droidnode: 'backup', format: 1, version: this.version, createdAt: new Date().toISOString(), secrets: !!secrets, apps: {}, files: {}, databases: {}, warnings: [] };
    for (const [name, app] of Object.entries(m.apps)) {
      const conf = JSON.parse(JSON.stringify(app));
      delete conf.installError; delete conf.history;
      if (!secrets) {
        delete conf.secrets;
        if (conf.database) delete conf.database.password;
        if (conf.webhook) delete conf.webhook.secret;
      }
      out.apps[name] = conf;
      // app sans dépôt Git dans le dossier de StackDroid : ses fichiers n'existent nulle part ailleurs
      // conteneur : l'image se retélécharge, seules ses données (volumes) sont sauvegardées
      if (app.container) {
        const vols = path.join(app.dir, 'volumes');
        if (fs.existsSync(vols)) { try { out.files[name] = packDir(vols, new Set()); } catch (e) { out.warnings.push(`${name} : volumes non sauvegardés (${e.message}), faites une sauvegarde complète`); } }
      } else if (!app.repo && app.dir.startsWith(APPS_DIR + path.sep) && fs.existsSync(app.dir)) {
        try { out.files[name] = packDir(app.dir); } catch (e) { out.warnings.push(`${name} : fichiers non sauvegardés (${e.message}), faites une sauvegarde complète`); }
      }
      if (databases && app.database && app.database.enabled && app.database.db && postgres.available()) {
        try { out.databases[name] = zlib.gzipSync(await postgres.dump(app)).toString('base64'); } catch (e) { out.warnings.push(`${name} : base non sauvegardée (${e.message})`); }
      }
    }
    // stacks (fichier compose, ordre de démarrage) ; celles issues d'un dépôt Git : leurs services seuls
    if (this.stacks) {
      out.stacks = {};
      for (const [n, s] of Object.entries(this.stacks.stacks)) if (s.state === 'ready' && !s.git && (secrets || !Object.keys(s.variables || {}).length)) out.stacks[n] = JSON.parse(JSON.stringify(s));
    }
    out.network = { shares: this.network.shares.map((s) => (secrets ? s : (({ auth, ...x }) => x)(s))) };
    out.tunnels = Object.fromEntries(Object.entries(this.tunnels.conf).map(([k, c]) => [k, secrets ? c : (({ auth, token, ...x }) => x)(c)]));
    if (secrets) out.credentials = credentials.load();
    return out;
  }

  /** Écrit une sauvegarde dans backups/ et renvoie sa description. */
  async create({ secrets = true, databases = true, auto = false } = {}) {
    const data = await this.build({ secrets, databases });
    const stamp = data.createdAt.replace(/[:]/g, '-').replace(/\..+$/, '');
    const file = `${auto ? 'auto' : 'stackdroid'}-${stamp}.dnbackup`;
    const buf = zlib.gzipSync(JSON.stringify(data));
    fs.writeFileSync(path.join(DIR, file), buf, { mode: 0o600 });
    log.info('sauvegarde', `${file} : ${Object.keys(data.apps).length} app(s), ${Object.keys(data.databases).length} base(s)${data.warnings.length ? ` — ${data.warnings.join(' ; ')}` : ''}`);
    if (auto) this.prune();
    // stockage en ligne (cloud.js) : envoi en arrière-plan, l'échec est noté sans bloquer la sauvegarde
    let cloud = null;
    if (this.onCreate) {
      const p = this.onCreate(file, buf, { auto });
      if (p && p.then) cloud = p.then((r) => (r ? { sent: true, encrypted: r.encrypted } : null), (e) => ({ sent: false, error: e.message }));
    }
    const out = { ...this.describe(file), warnings: data.warnings };
    if (cloud && !auto) out.cloud = await cloud;
    return out;
  }

  prune() {
    const autos = this.list().filter((b) => b.auto && !b.full);
    for (const b of autos.slice(KEEP_AUTO)) fs.rmSync(path.join(DIR, b.file), { force: true });
  }

  describe(file) {
    const st = fs.statSync(path.join(DIR, file));
    return { file, path: path.join(DIR, file), size: st.size, at: st.mtime.toISOString(), auto: /^(auto|complete-auto)-/.test(file), imported: file.startsWith('import-'), full: FULL_RE.test(file) };
  }
  list() {
    let files = [];
    try { files = fs.readdirSync(DIR).filter((f) => FILE_RE.test(f)); } catch (_) { /* aucun */ }
    return files.map((f) => this.describe(f)).sort((a, b) => b.at.localeCompare(a.at));
  }
  file(name) {
    if (!FILE_RE.test(String(name))) throw Object.assign(new Error('Nom de sauvegarde invalide'), { status: 400 });
    const p = path.join(DIR, name);
    if (!fs.existsSync(p)) throw Object.assign(new Error('Sauvegarde introuvable'), { status: 404 });
    return p;
  }
  remove(name) { fs.rmSync(this.file(name)); }
  isFull(name) { return FULL_RE.test(name); }

  /** Range dans backups/ un fichier reçu (write(chemin) l'écrit), sans jamais le charger en mémoire s'il est complet. */
  async importFile(write) {
    const tmp = path.join(DIR, `.import-${require('crypto').randomBytes(6).toString('hex')}.part`);
    try {
      await write(tmp);
      const { FullBackup } = require('./fullbackup');
      if (await FullBackup.info(tmp)) {
        await FullBackup.need(tmp);
        const file = `import-complete-${new Date().toISOString().replace(/[:]/g, '-').replace(/\..+$/, '')}.dnbackup`;
        fs.renameSync(tmp, path.join(DIR, file));
        return this.describe(file);
      }
      if (fs.statSync(tmp).size > 300 * 1024 * 1024) throw Object.assign(new Error('Ce fichier n’est pas une sauvegarde StackDroid'), { status: 400 });
      return this.importBuffer(fs.readFileSync(tmp));
    } finally { fs.rmSync(tmp, { force: true }); }
  }

  /** Enregistre un fichier envoyé (navigateur ou app Android) dans backups/ ; renvoie son nom. */
  importBuffer(buf) {
    const data = this.parse(buf); // refuse tout de suite un fichier qui n'est pas une sauvegarde
    const file = `import-${new Date().toISOString().replace(/[:]/g, '-').replace(/\..+$/, '')}.dnbackup`;
    fs.writeFileSync(path.join(DIR, file), zlib.gzipSync(JSON.stringify(data)), { mode: 0o600 });
    return this.describe(file);
  }

  parse(buf) {
    let text;
    try { text = (buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf).toString('utf8'); } catch (_) { text = ''; }
    let data; try { data = JSON.parse(text); } catch (_) { data = null; }
    if (!data || data.droidnode !== 'backup') throw Object.assign(new Error('Ce fichier n’est pas une sauvegarde StackDroid'), { status: 400 });
    return data;
  }

  /** Aperçu (sans rien changer) : ce que la restauration ferait. */
  preview(name) {
    const data = this.parse(fs.readFileSync(this.file(name)));
    const apps = Object.keys(data.apps).map((n) => ({
      name: n, exists: !!this.manager.apps[n], repo: data.apps[n].repo || null,
      files: !!data.files[n], database: !!data.databases[n],
    }));
    return { createdAt: data.createdAt, version: data.version, secrets: data.secrets, apps, shares: (data.network && data.network.shares || []).length, credentials: Object.keys((data.credentials && data.credentials.accounts) || {}) };
  }

  /**
   * Restaure : apps manquantes (clone ou fichiers), leurs bases, partages et comptes manquants.
   * opts.overwriteDatabases : recharge aussi les bases des apps qui existent déjà.
   * Les clones peuvent être longs : ils continuent en arrière-plan (suivi dans les logs de chaque app).
   */
  async restore(name, { overwriteDatabases = false } = {}) {
    const data = this.parse(fs.readFileSync(this.file(name)));
    const m = this.manager;
    const report = { apps: [], databases: [], shares: 0, credentials: 0, errors: [] };
    // comptes Git d'abord : les dépôts privés en ont besoin pour être clonés
    if (data.credentials && data.credentials.accounts) {
      const cur = credentials.load();
      for (const [host, acc] of Object.entries(data.credentials.accounts)) if (!cur.accounts[host]) { cur.accounts[host] = acc; report.credentials++; }
      if (report.credentials) credentials.save(cur);
    }
    if (this.stacks) {
      for (const [n, s] of Object.entries(data.stacks || {})) if (!this.stacks.stacks[n]) this.stacks.stacks[n] = s;
      this.stacks.save();
    }
    const todo = [];
    for (const [appName, conf] of Object.entries(data.apps)) {
      if (m.apps[appName]) {
        if (overwriteDatabases && data.databases[appName]) todo.push({ name: appName, dbOnly: true });
        continue;
      }
      todo.push({ name: appName, conf });
    }
    const restoreDb = async (appName) => {
      const app = m.apps[appName];
      if (!data.databases[appName] || !app) return;
      if (!postgres.available()) { report.errors.push(`${appName} : PostgreSQL indisponible, base non restaurée`); return; }
      app.database = { ...(app.database || {}), enabled: true };
      const wasRunning = !!m.runtime(appName).child;
      if (wasRunning) await m.stop(appName);
      try {
        const r = await postgres.restore(app, zlib.gunzipSync(Buffer.from(data.databases[appName], 'base64')));
        m.save();
        report.databases.push(appName);
        m.sys(appName, `Base restaurée depuis la sauvegarde du ${data.createdAt}${r.warnings.length ? ` (${r.warnings.length} avertissement(s))` : ''}`);
      } catch (e) { report.errors.push(`${appName} : base non restaurée (${e.message})`); }
      if (wasRunning) await m.start(appName).catch(() => {});
    };
    const background = [];
    for (const t of todo) {
      if (t.dbOnly) { await restoreDb(t.name); continue; }
      const c = t.conf;
      let opts;
      try {
        opts = addOptions(t.name, c, this.stacks);
        if (c.container) {
          if (fs.existsSync(path.join(APPS_DIR, t.name))) throw new Error(`le dossier ${path.join(APPS_DIR, t.name)} existe déjà`);
          // volumes remis en place avant la création : ils ne sont pas remplacés par ceux de l'image
          if (data.files[t.name]) unpackDir(data.files[t.name], path.join(APPS_DIR, t.name, 'volumes'));
        } else if (c.repo) {
          opts.repo = c.repo;
        } else if (data.files[t.name]) {
          const dir = path.join(APPS_DIR, t.name);
          if (fs.existsSync(dir)) throw new Error(`le dossier ${dir} existe déjà`);
          unpackDir(data.files[t.name], dir);
          opts.dir = dir;
        } else if (c.dir && fs.existsSync(c.dir)) {
          opts.dir = c.dir;
        } else {
          throw new Error('fichiers absents de la sauvegarde (dossier local)');
        }
      } catch (e) { report.errors.push(`${t.name} : ${e.message}`); continue; }
      report.apps.push(t.name);
      const job = (async () => {
        try {
          await m.add(opts);
          const app = m.apps[t.name];
          // le reste des réglages, tels quels : tâches planifiées, batterie, débogage, origine des fichiers…
          for (const k of KEPT) if (c[k] !== undefined) app[k] = c[k];
          if (c.database && c.database.enabled) app.database = { enabled: true, db: c.database.db, user: c.database.user, ...(c.database.password ? { password: c.database.password } : {}) };
          m.save();
          m.scheduleSync(t.name);
          await restoreDb(t.name);
          if (c.autostart) await m.start(t.name).catch(() => {});
        } catch (e) {
          log.error('sauvegarde', `${t.name} : restauration échouée (${e.message})`);
        }
      })();
      background.push(job);
    }
    // partages Wi-Fi manquants (même app, ou même port)
    for (const s of (data.network && data.network.shares) || []) {
      if (this.network.shares.some((x) => x.port === s.port || (s.app && x.app === s.app))) continue;
      this.network.shares.push({ ...s, enabled: !!s.enabled && (!s.app || !!m.apps[s.app] || report.apps.includes(s.app)) });
      report.shares++;
    }
    if (report.shares) { this.network.save(); await this.network.boot(); }
    for (const [k, c] of Object.entries(data.tunnels || {})) if (!this.tunnels.conf[k]) this.tunnels.conf[k] = { ...c, enabled: false };
    this.tunnels.save();
    log.info('sauvegarde', `Restauration de ${name} : ${report.apps.length} app(s), ${report.shares} partage(s), ${report.credentials} compte(s)${report.errors.length ? ` — ${report.errors.join(' ; ')}` : ''}`);
    report.pending = background.length;
    this.lastRestore = Promise.allSettled(background);
    return report;
  }

  /** Sauvegarde automatique quotidienne (au démarrage si la dernière a plus de 24 h, puis toutes les 24 h). */
  schedule() {
    const tick = () => {
      const last = this.list().find((b) => b.auto && !b.full);
      if (last && Date.now() - Date.parse(last.at) < 23.5 * 3600e3) return;
      this.create({ auto: true }).catch((e) => log.warn('sauvegarde', `Sauvegarde automatique impossible : ${e.message}`));
    };
    this.timer = setTimeout(tick, 60_000); this.timer.unref?.();
    this.interval = setInterval(tick, 3600e3); this.interval.unref?.();
  }
  stop() { clearTimeout(this.timer); clearInterval(this.interval); }
}

module.exports = { Backup, DIR, addOptions, KEPT };
