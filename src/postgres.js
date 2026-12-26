'use strict';
// PostgreSQL intégré à StackDroid : une seule instance (127.0.0.1), une base et un rôle par app.
//
// Sur Android, les binaires viennent du paquet postgresql de Termux, embarqué dans l'APK et extrait
// par l'app dans ses données (DROIDNODE_PG_BIN). Sur ordinateur (développement, tests), on utilise
// le PostgreSQL installé (/usr/lib/postgresql/*/bin, Homebrew, ou PATH).
//
// Le superutilisateur « postgres » a un mot de passe aléatoire (connexions refusées sans mot de passe,
// même en local : d'autres apps du téléphone peuvent joindre 127.0.0.1). Chaque app reçoit un rôle
// non superutilisateur propriétaire de sa base, et DATABASE_URL / PG* dans son environnement.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { HOME, LOGS_DIR } = require('./paths');
const log = require('./logger');

const DIR = path.join(HOME, 'postgres');
const DATA = path.join(DIR, 'data');
const SOCK = path.join(DIR, 'run');
const CONF = path.join(DIR, 'droidnode.json');
const LOG = path.join(LOGS_DIR, '_postgres.log');

function findBin() {
  const cands = [];
  if (process.env.DROIDNODE_PG_BIN) cands.push(process.env.DROIDNODE_PG_BIN);
  try {
    for (const v of fs.readdirSync('/usr/lib/postgresql').sort((a, b) => Number(b) - Number(a))) cands.push(`/usr/lib/postgresql/${v}/bin`);
  } catch (_) { /* pas de PostgreSQL Debian/Ubuntu */ }
  cands.push('/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH || '').split(':'));
  return cands.find((d) => d && fs.existsSync(path.join(d, 'postgres')) && fs.existsSync(path.join(d, 'initdb'))) || null;
}

const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'app';
const qi = (s) => `"${String(s).replace(/"/g, '""')}"`;   // identifiant SQL
const ql = (s) => `'${String(s).replace(/'/g, "''")}'`;   // littéral SQL

class Postgres {
  constructor() {
    this.bin = findBin();
    this.child = null;
    this.stopping = false;
    this.starting = null;
    this.failures = 0;
    this.cfg = null;
  }

  available() { return !!this.bin; }
  running() { return !!this.child; }

  config() {
    if (this.cfg) return this.cfg;
    try { this.cfg = JSON.parse(fs.readFileSync(CONF, 'utf8')); } catch (_) { this.cfg = {}; }
    let changed = false;
    if (!this.cfg.password) { this.cfg.password = crypto.randomBytes(18).toString('base64url'); changed = true; }
    if (!this.cfg.port) { this.cfg.port = Number(process.env.DROIDNODE_PG_PORT) || 5432; changed = true; }
    if (changed) { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(CONF, JSON.stringify(this.cfg, null, 2), { mode: 0o600 }); }
    return this.cfg;
  }

  env() {
    // les binaires Termux trouvent leurs bibliothèques par leur chemin intégré ; rien de spécial ici
    return { ...process.env, PGPASSWORD: this.config().password, LC_ALL: 'C', LANG: 'C' };
  }

  run(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
      const p = spawn(path.join(this.bin, cmd), args, { env: this.env(), ...opts });
      let out = '';
      p.stdout && p.stdout.on('data', (d) => { out += d; });
      p.stderr && p.stderr.on('data', (d) => { out += d; });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`${cmd} : ${out.trim().split('\n').slice(-3).join(' ') || `code ${code}`}`))));
    });
  }

  version() {
    try { return execFileSync(path.join(this.bin, 'postgres'), ['--version'], { encoding: 'utf8', env: this.env() }).match(/\d+(\.\d+)*/)[0]; } catch (_) { return null; }
  }

  async init() {
    if (fs.existsSync(path.join(DATA, 'PG_VERSION'))) return;
    fs.mkdirSync(DIR, { recursive: true });
    const pw = path.join(DIR, '.pw');
    fs.writeFileSync(pw, this.config().password + '\n', { mode: 0o600 });
    log.info('postgres', `Création de la base de données (${DATA})`);
    try {
      await this.run('initdb', ['-D', DATA, '-U', 'postgres', `--pwfile=${pw}`, '--auth=scram-sha-256',
        '--encoding=UTF8', '--locale=C', '--no-instructions']);
    } finally { fs.rmSync(pw, { force: true }); }
    // réglages pour un téléphone : peu de mémoire, pas d'écoute réseau hors 127.0.0.1
    fs.appendFileSync(path.join(DATA, 'postgresql.conf'), [
      '', '# StackDroid',
      "listen_addresses = '127.0.0.1'",
      'max_connections = 40',
      'shared_buffers = 64MB',
      'work_mem = 4MB',
      'maintenance_work_mem = 32MB',
      'max_wal_size = 256MB',
      'synchronous_commit = off',      // la latence d'écriture compte plus qu'une transaction perdue sur coupure brutale
      "timezone = 'Europe/Paris'",
      "log_timezone = 'Europe/Paris'",
      '',
    ].join('\n'));
  }

  /** Démarre PostgreSQL (création au premier appel) et attend qu'il accepte les connexions. */
  ensure() {
    if (!this.available()) return Promise.reject(Object.assign(new Error('PostgreSQL n\'est pas disponible sur cet appareil'), { status: 501 }));
    if (this.child && this.ready) return Promise.resolve();
    if (!this.starting) this.starting = this._start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async _start() {
    await this.init();
    if (!this.child) {
      fs.mkdirSync(SOCK, { recursive: true });
      fs.mkdirSync(LOGS_DIR, { recursive: true });
      // PostgreSQL resté d'un démon tué brutalement (Android peut le faire) : arrêté pour être relancé
      // et supervisé par ce démon ; puis fichier pid périmé supprimé
      await this.killOrphans();
      fs.rmSync(path.join(DATA, 'postmaster.pid'), { force: true });
      const out = fs.openSync(LOG, 'a');
      this.stopping = false;
      this.ready = false;
      const { port } = this.config();
      const p = spawn(path.join(this.bin, 'postgres'), ['-D', DATA, '-p', String(port), '-k', SOCK], { env: this.env(), stdio: ['ignore', out, out] });
      fs.closeSync(out);
      this.child = p;
      log.info('postgres', `Démarrage de PostgreSQL ${this.version() || ''} sur 127.0.0.1:${port}`);
      p.on('exit', (code, signal) => {
        this.child = null; this.ready = false;
        if (this.stopping) { log.info('postgres', 'PostgreSQL arrêté'); return; }
        this.failures++;
        const delay = Math.min(30000, 1000 * 2 ** Math.min(this.failures, 5));
        log.error('postgres', `PostgreSQL s'est arrêté (code=${code}, signal=${signal}) : relance dans ${delay / 1000} s — voir logs/_postgres.log`);
        setTimeout(() => { if (!this.stopping) this.ensure().catch(() => {}); }, delay).unref();
      });
    }
    for (let i = 0; i < 150; i++) {
      if (!this.child) throw new Error(`PostgreSQL n'a pas démarré : ${this.tail()}`);
      try { await this.sql('SELECT 1'); this.ready = true; this.failures = 0; return; } catch (_) { await new Promise((r) => setTimeout(r, 200)); }
    }
    throw new Error(`PostgreSQL ne répond pas : ${this.tail()}`);
  }

  /** Processus postgres lancés sur NOTRE dossier de données par un démon précédent (trouvés dans /proc). */
  orphans() {
    const out = [];
    let pids = [];
    try { pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch (_) { return out; }
    for (const pid of pids) {
      if (this.child && Number(pid) === this.child.pid) continue;
      try {
        const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
        if (/postgres$/.test(argv[0]) && argv.includes('-D') && argv[argv.indexOf('-D') + 1] === DATA) out.push(Number(pid));
      } catch (_) { /* processus disparu ou d'un autre utilisateur */ }
    }
    return out;
  }
  async killOrphans() {
    const pids = this.orphans();
    if (!pids.length) return;
    log.warn('postgres', `PostgreSQL resté d'un démarrage précédent (pid ${pids.join(', ')}) : arrêt avant relance`);
    for (const pid of pids) { try { process.kill(pid, 'SIGINT'); } catch (_) { /* déjà arrêté */ } }
    for (let i = 0; i < 75 && this.orphans().length; i++) await new Promise((r) => setTimeout(r, 200));
    for (const pid of this.orphans()) { try { process.kill(pid, 'SIGKILL'); } catch (_) { /* déjà arrêté */ } }
  }

  tail() {
    try { return fs.readFileSync(LOG, 'utf8').trim().split('\n').slice(-4).join(' | '); } catch (_) { return ''; }
  }

  sql(query, db = 'postgres') {
    return this.run('psql', ['-h', '127.0.0.1', '-p', String(this.config().port), '-U', 'postgres', '-d', db,
      '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-c', query]);
  }

  async stop() {
    this.stopping = true;
    const p = this.child;
    if (!p) return;
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { p.kill('SIGQUIT'); } catch (_) { /* déjà arrêté */ } }, 15000);
      p.once('exit', () => { clearTimeout(t); resolve(); });
      try { p.kill('SIGINT'); } catch (_) { resolve(); } // arrêt rapide : transactions annulées, données intactes
    });
  }

  /**
   * Base et rôle de l'app (créés si besoin). Renvoie { db, user, password }.
   * Appels simultanés pour une même app (restauration + démarrage + terminal…) : exécutés l'un après
   * l'autre, sinon deux « CREATE DATABASE » partent ensemble et le second échoue (« already exists »).
   */
  ensureAppDb(app) {
    this.locks = this.locks || new Map();
    const key = app.name;
    const prev = this.locks.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.ensureAppDbInner(app));
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
    return run;
  }
  async ensureAppDbInner(app) {
    await this.ensure();
    const d = app.database || {};
    const db = d.db || slug(app.name);
    const user = d.user || `${slug(app.name)}_app`;
    const password = d.password || crypto.randomBytes(18).toString('base64url');
    const hasRole = await this.sql(`SELECT 1 FROM pg_roles WHERE rolname = ${ql(user)}`);
    await this.sql(hasRole
      ? `ALTER ROLE ${qi(user)} WITH LOGIN PASSWORD ${ql(password)}`
      : `CREATE ROLE ${qi(user)} WITH LOGIN NOSUPERUSER CREATEDB PASSWORD ${ql(password)}`);
    const hasDb = await this.sql(`SELECT 1 FROM pg_database WHERE datname = ${ql(db)}`);
    if (!hasDb) {
      try {
        await this.sql(`CREATE DATABASE ${qi(db)} OWNER ${qi(user)} ENCODING 'UTF8' TEMPLATE template0`);
        log.info('postgres', `Base « ${db} » créée pour ${app.name}`);
      } catch (e) {
        // créée entre-temps par un autre programme : c'est ce qu'on voulait
        if (!/already exists|existe déjà/.test(e.message)) throw e;
      }
    }
    return { db, user, password };
  }

  url(app) {
    const d = app.database;
    return `postgresql://${encodeURIComponent(d.user)}:${encodeURIComponent(d.password)}@127.0.0.1:${this.config().port}/${encodeURIComponent(d.db)}`;
  }

  /** Variables données à l'app : DATABASE_URL (convention la plus répandue) et PG* (pg, psql…). */
  appEnv(app) {
    const d = app.database;
    return {
      DATABASE_URL: this.url(app), DATABASE_SSL: '0', PGSSLMODE: 'disable',
      PGHOST: '127.0.0.1', PGPORT: String(this.config().port), PGUSER: d.user, PGPASSWORD: d.password, PGDATABASE: d.db,
    };
  }

  /** Copie SQL complète de la base d'une app (pg_dump, sans propriétaires : restaurable sous un autre rôle). */
  async dump(app) {
    await this.ensure();
    const d = app.database;
    return new Promise((resolve, reject) => {
      const p = spawn(path.join(this.bin, 'pg_dump'), ['-h', '127.0.0.1', '-p', String(this.config().port), '-U', 'postgres', '-d', d.db,
        '--no-owner', '--no-acl', '--clean', '--if-exists', '--encoding=UTF8'], { env: this.env() });
      const out = []; let err = '';
      p.stdout.on('data', (c) => out.push(c));
      p.stderr.on('data', (c) => { err += c; });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`pg_dump : ${err.trim().split('\n').slice(-2).join(' ') || 'code ' + code}`))));
    });
  }

  /** Recharge une copie SQL dans la base de l'app, en se connectant avec SON rôle (objets à lui). */
  async restore(app, sql) {
    const d = await this.ensureAppDb(app);
    Object.assign(app.database, d);
    return new Promise((resolve, reject) => {
      const p = spawn(path.join(this.bin, 'psql'), ['-h', '127.0.0.1', '-p', String(this.config().port), '-U', d.user, '-d', d.db, '-X', '-q', '-v', 'ON_ERROR_STOP=0'],
        { env: { ...this.env(), PGPASSWORD: d.password } });
      let err = '';
      p.stdout.resume();
      p.stderr.on('data', (c) => { err += c; });
      p.on('error', reject);
      p.on('close', (code) => {
        // --clean : les « n'existe pas » de la première restauration ne sont pas des erreurs
        const errors = err.split('\n').filter((l) => /ERROR|ERREUR/.test(l) && !/does not exist|n'existe pas/.test(l));
        if (code !== 0) reject(new Error(`psql : ${err.trim().split('\n').slice(-2).join(' ') || 'code ' + code}`));
        else resolve({ warnings: errors.slice(0, 5) });
      });
      p.stdin.on('error', () => {});
      p.stdin.end(sql);
    });
  }

  // ---------- sauvegarde complète (fullbackup.js) ----------
  /** Toutes les bases (même celles d'apps supprimées) et leur propriétaire. */
  async databases() {
    const rows = await this.sql("SELECT json_build_object('db', datname, 'owner', pg_get_userbyid(datdba)) FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres' ORDER BY 1::text");
    return rows ? rows.split('\n').map((l) => JSON.parse(l)) : [];
  }
  /** Rôles des apps avec leur mot de passe (haché par PostgreSQL). */
  async roles() {
    const rows = await this.sql("SELECT json_build_object('name', rolname, 'login', rolcanlogin, 'createdb', rolcreatedb, 'super', rolsuper, 'hash', rolpassword) FROM pg_authid WHERE rolname <> 'postgres' AND rolname !~ '^pg_'");
    return rows ? rows.split('\n').map((l) => JSON.parse(l)) : [];
  }
  async addRoles(list) {
    for (const r of list) {
      if (await this.sql(`SELECT 1 FROM pg_roles WHERE rolname = ${ql(r.name)}`)) continue;
      await this.sql(`CREATE ROLE ${qi(r.name)} WITH ${r.login ? 'LOGIN' : 'NOLOGIN'} ${r.super ? 'SUPERUSER' : 'NOSUPERUSER'} ${r.createdb ? 'CREATEDB' : 'NOCREATEDB'}${r.hash ? ` PASSWORD ${ql(r.hash)}` : ''}`);
    }
  }
  /** Copie SQL d'une base dans un fichier (rien en mémoire), propriétaires et droits compris. */
  dumpTo(db, file) { return this.run('pg_dump', ['-h', '127.0.0.1', '-p', String(this.config().port), '-U', 'postgres', '-d', db, '--encoding=UTF8', '-f', file]); }
  /** Recrée une base depuis dumpTo(). Renvoie les erreurs SQL rencontrées (texte). */
  async load({ db, owner }, file) {
    await this.sql(`DROP DATABASE IF EXISTS ${qi(db)} WITH (FORCE)`); // reprise après une coupure
    await this.sql(`CREATE DATABASE ${qi(db)} OWNER ${qi(owner)} ENCODING 'UTF8' TEMPLATE template0`);
    const out = await this.run('psql', ['-h', '127.0.0.1', '-p', String(this.config().port), '-U', 'postgres', '-d', db, '-X', '-q', '-o', '/dev/null', '-v', 'ON_ERROR_STOP=0', '-f', file]);
    return out.split('\n').filter((l) => /ERROR|ERREUR|FATAL/.test(l)).slice(0, 5).map((l) => `Base ${db} : ${l.replace(/^psql:[^ ]+ /, '')}`);
  }

  async dropAppDb(app) {
    if (!app.database || !app.database.db) return;
    await this.ensure();
    await this.sql(`DROP DATABASE IF EXISTS ${qi(app.database.db)} WITH (FORCE)`);
    await this.sql(`DROP ROLE IF EXISTS ${qi(app.database.user)}`);
    log.info('postgres', `Base « ${app.database.db} » supprimée`);
  }

  async status() {
    const s = { available: this.available(), running: !!(this.child && this.ready), port: this.cfg ? this.cfg.port : null, version: this.available() ? this.version() : null, databases: [] };
    if (s.running) {
      try {
        const rows = await this.sql("SELECT datname, pg_database_size(datname) FROM pg_database WHERE datname NOT IN ('template0','template1','postgres') ORDER BY 1");
        s.databases = rows ? rows.split('\n').map((l) => { const [name, size] = l.split('|'); return { name, size: Number(size) }; }) : [];
      } catch (e) { s.error = e.message; }
    }
    return s;
  }
}

module.exports = { postgres: new Postgres(), slug };
