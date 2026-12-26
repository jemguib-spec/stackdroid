'use strict';
// Données d'une app (ou d'une stack) vues par la synchronisation (sync.js) :
//   - scan()     : inventaire exact à un instant donné (fichiers, liens, dossiers, base PostgreSQL) ;
//   - missing(), getChunks(), putChunks() : échange par morceaux de 1 Mo, seuls ceux qui changent voyagent ;
//   - commit()   : remplace les données par celles d'un autre inventaire, en entier ou pas du tout.
//
// Copie cohérente sans arrêter l'app : l'inventaire n'est rendu que si AUCUN fichier n'a bougé pendant
// sa lecture (sinon erreur BUSY, on réessaie). Une base SQLite, MariaDB, LevelDB… copiée ainsi est dans
// l'état exact du disque à cet instant : elle se rouvre comme après une coupure de courant (journal compris).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const igit = require('isomorphic-git');
const { HOME, APPS_DIR, writeJson } = require('./paths');
const { postgres } = require('./postgres');
const containers = require('./containers');
const { STACKS_DIR, appName } = require('./stacks');
const tc = require('./toolchains');

const DIR = path.join(HOME, 'sync');
const CHUNK = 1024 * 1024;
const MAX_FILES = 100000;
const RACY_MS = 60;        // fichier écrit il y a moins que ça : sa date ne prouve pas encore qu'il est stable
const PG_RECHECK_MS = 60e3; // app arrêtée : sa base est tout de même revérifiée de temps en temps
const KEEP = 3;
// générés sur chaque appareil, jamais synchronisés
const SKIP_APP = new Set(['node_modules', '.git', '.next', '.cache', '.turbo', '.venv', 'venv', '__pycache__']);
const SKIP_BUILT = new Set(['dist', 'build', 'target', 'out']);
// fichiers propres au processus en cours ; les « 000123.log » de LevelDB sont des données
const NOISE = /(\.pid|\.sock|-shm|\.droidnode-\d+\.tmp)$/i;
const isNoise = (n) => NOISE.test(n) || (/\.log(\.\d+)?$/i.test(n) && !/^\d+\.log$/i.test(n));
const DB_FILE = /(\.(db|db3|sqlite|sqlite3|mdb|ldb|sst|ibd|rdb|aof|wt|frm|myd|myi|h2)(-wal|-journal)?|^(ibdata\d*|ib_logfile\d+|PG_VERSION|CURRENT|MANIFEST-\d+|\d+\.log))$/i;
// bases dont les fichiers dépendent du processeur (32 ou 64 bits)
const NATIVE_DB = /(^|\/)(PG_VERSION|ibdata1|WiredTiger|data\.mdb)$/;

const err = (msg, status = 400, code) => Object.assign(new Error(msg), { status, ...(code ? { code } : {}) });
const busyErr = () => err('L’app écrit en ce moment', 409, 'BUSY');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const isDb = (p) => DB_FILE.test(p.split('/').pop());
const same = (a, b) => !!a && !!b && a.s === b.s && a.c.length === b.c.length && a.c.every((x, i) => x === b.c[i]);
const digest = (o) => { const h = crypto.createHash('sha256'); for (const k of Object.keys(o).sort()) h.update(JSON.stringify([k, o[k]])); return h.digest('hex'); };
/** Empreinte d'un inventaire (les dossiers vides et les droits n'y comptent pas). */
function hashOf(m) {
  const files = {}; for (const [p, f] of Object.entries(m.files)) files[p] = [f.s, f.c];
  const pg = {}; for (const [n, f] of Object.entries(m.pg)) pg[n] = [f.s, f.c];
  return `${digest({ f: digest(files), l: digest(m.links) })}.${Object.keys(pg).length ? digest(pg) : '0'}`;
}
const filesHash = (h) => String(h).split('.')[0];

/** Dump SQL sans ce qui change à chaque exécution (jeton \\restrict, versions en commentaire). */
function stableDump(buf) {
  const clean = (b) => Buffer.from(b.toString('latin1').replace(/^\\(un)?restrict .*\n/gm, '').replace(/^-- Dumped (from|by) .*\n/gm, ''), 'latin1');
  if (buf.length < 8192) return clean(buf);
  return Buffer.concat([clean(buf.subarray(0, 4096)), buf.subarray(4096, buf.length - 512), clean(buf.subarray(buf.length - 512))]);
}

async function readAt(file, pos, len) {
  const h = await fsp.open(file, 'r');
  try {
    const b = Buffer.alloc(len); let n = 0;
    while (n < len) { const { bytesRead } = await h.read(b, n, len - n, pos + n); if (!bytesRead) break; n += bytesRead; }
    return b.subarray(0, n);
  } finally { await h.close(); }
}

class Unit {
  /** key : « app:<nom> » ou « stack:<nom> ». */
  constructor(key, { manager, stacks }) {
    const i = key.indexOf(':');
    Object.assign(this, { key, kind: key.slice(0, i), name: key.slice(i + 1), manager, stacks });
    this.dir = path.join(DIR, `${this.kind}-${this.name}`);
    this.lock = Promise.resolve();
    this.pgCache = {};
  }

  /** Une seule lecture ou écriture des données à la fois ; start() de l'app attend aussi ici. */
  exclusive(fn) { const p = this.lock.then(fn); this.lock = p.catch(() => {}); return p; }

  exists() { return this.kind === 'stack' ? !!(this.stacks.stacks[this.name] && this.stacks.stacks[this.name].state !== 'creating') : !!this.manager.apps[this.name]; }
  members() {
    if (this.kind === 'app') return this.manager.apps[this.name] ? [this.name] : [];
    const s = this.stacks.stacks[this.name];
    return s ? s.order.map((svc) => appName(this.name, svc)).filter((n) => this.manager.apps[n]) : [];
  }
  /** Dossiers synchronisés : { préfixe: { dir, app } }. */
  roots() {
    const out = {};
    for (const n of this.members()) { const a = this.manager.apps[n]; out[n] = a.container ? { dir: path.join(a.dir, 'volumes') } : { dir: a.dir, app: a }; }
    if (this.kind === 'stack') out['@stack'] = { dir: path.join(STACKS_DIR, this.name), stack: true };
    return out;
  }
  /** Dossiers du téléphone montés dans un conteneur : hors de portée de la synchronisation. */
  outside() {
    const base = path.join(STACKS_DIR, this.name); const src = path.join(base, 'src');
    const inside = (p, d) => p === d || p.startsWith(d + path.sep);
    return this.members().filter((n) => this.manager.apps[n].container)
      .flatMap((n) => containers.volumes(this.manager.apps[n])).filter((v) => !v.named && !(this.kind === 'stack' && inside(v.host, base) && !inside(v.host, src))).map((v) => v.host);
  }
  skip(root, rel, name) {
    if (isNoise(name)) return true;
    if (root.stack) return rel === 'src' || rel === 'docker-compose.yml';
    if (!root.app) return false;
    if (SKIP_APP.has(name)) return true;
    if (SKIP_BUILT.has(name) && root.app.build) return true;
    return name === 'vendor' && !!tc.detect(this.manager.cwd(root.app));
  }
  /** Fichiers suivis par Git : ils viennent du dépôt. Les bases et le dossier data/ restent des données. */
  async tracked(root) {
    if (!root.app || !fs.existsSync(path.join(root.dir, '.git'))) return null;
    let at; try { at = fs.statSync(path.join(root.dir, '.git', 'index')).mtimeMs; } catch (_) { return null; }
    if (this.gitCache && this.gitCache.at === at) return this.gitCache.set;
    const list = await igit.listFiles({ fs, dir: root.dir });
    const set = new Set(list.filter((p) => !isDb(p) && !p.startsWith('data/')));
    this.gitCache = { at, set };
    return set;
  }

  // ---------- inventaire ----------
  async walk() {
    const files = new Map(); const links = {}; const dirs = {};
    for (const [id, root] of Object.entries(this.roots())) {
      const tracked = await this.tracked(root);
      const go = async (rel) => {
        let list; try { list = await fsp.readdir(path.join(root.dir, rel), { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') { if (rel) throw busyErr(); return; } throw e; }
        for (const e of list) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (this.skip(root, r, e.name) || (tracked && tracked.has(r))) continue;
          const abs = path.join(root.dir, r); const p = `${id}/${r}`;
          let st; try { st = await fsp.lstat(abs, { bigint: true }); } catch (_) { throw busyErr(); }
          const mode = Number(st.mode) & 0o777;
          if (st.isDirectory()) { dirs[p] = mode; await go(r); continue; }
          if (st.isSymbolicLink()) { links[p] = await fsp.readlink(abs).catch(() => { throw busyErr(); }); continue; }
          if (!st.isFile()) continue;
          files.set(p, { abs, size: Number(st.size), mode, mtime: Number(st.mtimeNs / 1000000n), sig: `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}` });
          if (files.size > MAX_FILES) throw err(`Plus de ${MAX_FILES} fichiers : trop pour la synchronisation`, 413);
        }
      };
      await go('');
    }
    return { files, links, dirs };
  }
  cacheFile() { return path.join(this.dir, 'index.json'); }
  /** Inventaire { files, links, dirs, pg, hash, latest }. fresh : base PostgreSQL relue quoi qu'il arrive. */
  async scan({ fresh = false } = {}) {
    if (!this.cache) { try { this.cache = JSON.parse(await fsp.readFile(this.cacheFile(), 'utf8')); } catch (_) { this.cache = {}; } }
    const a = await this.walk();
    const files = {}; const cache = {}; let hashed = 0; let latest = 0; const now = Date.now();
    for (const [p, f] of a.files) {
      const old = this.cache[p];
      if (old && old[0] === f.sig) { cache[p] = old; } else {
        if (Math.abs(now - f.mtime) < RACY_MS) throw busyErr();
        const c = [];
        const h = await fsp.open(f.abs, 'r').catch(() => { throw busyErr(); });
        try {
          const buf = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(1, f.size)));
          for (let pos = 0; pos < f.size;) {
            const want = Math.min(CHUNK, f.size - pos); let n = 0;
            while (n < want) { const r = await h.read(buf, n, want - n, pos + n); if (!r.bytesRead) throw busyErr(); n += r.bytesRead; }
            c.push(sha(buf.subarray(0, want))); pos += want;
          }
        } finally { await h.close(); }
        cache[p] = this.cache[p] = [f.sig, c]; hashed++;
      }
      files[p] = { s: f.size, m: f.mode, c: cache[p][1] };
      if (f.mtime > latest) latest = f.mtime;
    }
    const pg = await this.scanPg(fresh);
    // rien n'a bougé pendant la lecture : c'est bien l'état des données à un seul et même instant
    const b = hashed || Object.keys(pg).length ? await this.walk() : a;
    if (b !== a && (b.files.size !== a.files.size || JSON.stringify(b.links) !== JSON.stringify(a.links) || [...a.files].some(([p, f]) => !b.files.has(p) || b.files.get(p).sig !== f.sig))) throw busyErr();
    if (hashed || Object.keys(cache).length !== Object.keys(this.cache).length) { this.cache = cache; fs.mkdirSync(this.dir, { recursive: true }); writeJson(this.cacheFile(), cache); }
    const m = { files, links: a.links, dirs: a.dirs, pg };
    for (const n of Object.keys(pg)) latest = Math.max(latest, this.pgCache[n].changedAt || 0);
    m.hash = hashOf(m); m.latest = latest;
    this.last = m;
    return m;
  }

  // ---------- base PostgreSQL de StackDroid ----------
  pgFile(n) { return path.join(this.dir, `pg-${n}.sql`); }
  pgMembers() { return this.members().filter((n) => { const d = this.manager.apps[n].database; return d && d.enabled && d.db; }); }
  async scanPg(fresh) {
    const out = {};
    for (const n of this.pgMembers()) {
      const app = this.manager.apps[n]; const c = this.pgCache[n] || (this.pgCache[n] = {});
      const running = !!this.manager.runtime(n).child;
      if (fresh || !c.f || running || c.wasRunning || Date.now() - c.checkedAt > PG_RECHECK_MS) {
        await postgres.ensure();
        // compteurs de lignes et forme des tables : bien moins cher qu'un export complet
        const sig = await postgres.sql("SELECT (SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0) FROM pg_stat_user_tables) || ':' || (SELECT coalesce(md5(string_agg(oid||'.'||relfilenode||'.'||relnatts, ',' ORDER BY oid)),'') FROM pg_class WHERE oid >= 16384)", app.database.db);
        if (fresh || !c.f || sig !== c.sig) {
          const buf = stableDump(await postgres.dump(app)); const f = { s: buf.length, c: [] };
          for (let i = 0; i < buf.length; i += CHUNK) f.c.push(sha(buf.subarray(i, i + CHUNK)));
          if (!c.f || !same(c.f, f) || !fs.existsSync(this.pgFile(n))) {
            fs.mkdirSync(this.dir, { recursive: true });
            await fsp.writeFile(`${this.pgFile(n)}.tmp`, buf, { mode: 0o600 }); await fsp.rename(`${this.pgFile(n)}.tmp`, this.pgFile(n));
            c.changedAt = Date.now();
          }
          c.f = f; c.sig = sig;
        }
        c.checkedAt = Date.now(); c.wasRunning = running;
      }
      out[n] = c.f;
    }
    return out;
  }

  // ---------- morceaux ----------
  chunkDir() { return path.join(this.dir, 'chunks'); }
  /** Où lire chaque morceau déjà présent ici : { empreinte: [fichier, position, taille] }. */
  where(extra = null) {
    const map = new Map();
    const put = (abs, f) => f.c.forEach((h, i) => { if (!map.has(h)) map.set(h, [abs, i * CHUNK, Math.min(CHUNK, f.s - i * CHUNK)]); });
    const add = (m, at, pgAt) => { for (const [p, f] of Object.entries(m.files)) put(at(p), f); for (const [n, f] of Object.entries(m.pg)) put(pgAt(n), f); };
    if (this.last) add(this.last, (p) => this.abs(p), (n) => this.pgFile(n));
    if (extra) add(extra.manifest, (p) => path.join(extra.dir, 'files', p), (n) => path.join(extra.dir, `pg-${n}.sql`));
    let got = []; try { got = fs.readdirSync(this.chunkDir()); } catch (_) { /* aucun */ }
    for (const h of got) if (/^[a-f0-9]{64}$/.test(h)) map.set(h, [path.join(this.chunkDir(), h), 0, null]);
    return map;
  }
  abs(p) { const i = p.indexOf('/'); return path.join(this.roots()[p.slice(0, i)].dir, p.slice(i + 1)); }
  missing(m) {
    const have = this.where(); const out = new Set();
    for (const f of [...Object.values(m.files), ...Object.values(m.pg)]) for (const h of f.c) if (!have.has(h)) out.add(h);
    return [...out];
  }
  async read(map, h) {
    const w = map.get(h); if (!w) throw err('Données modifiées entre-temps', 409, 'CHANGED');
    let b; try { b = w[2] === null ? await fsp.readFile(w[0]) : await readAt(w[0], w[1], w[2]); } catch (_) { throw err('Données modifiées entre-temps', 409, 'CHANGED'); }
    if (sha(b) !== h) { if (w[2] === null) fs.rmSync(w[0], { force: true }); throw err('Données modifiées entre-temps', 409, 'CHANGED'); }
    return b;
  }
  /** Plusieurs morceaux à la suite : [empreinte (32 octets)][taille (4)][données]… */
  async getChunks(list) {
    const map = this.where(); const out = [];
    for (const h of list) { const b = await this.read(map, h); const len = Buffer.alloc(4); len.writeUInt32BE(b.length); out.push(Buffer.from(h, 'hex'), len, b); }
    return Buffer.concat(out);
  }
  async putChunks(buf) {
    fs.mkdirSync(this.chunkDir(), { recursive: true });
    const st = await fsp.statfs(this.chunkDir()).catch(() => null);
    if (st && st.bavail * st.bsize < buf.length + 100 * CHUNK) throw err('Plus assez de place sur cet appareil', 507);
    let n = 0;
    for (let i = 0; i < buf.length;) {
      if (i + 36 > buf.length) throw err('Envoi incomplet');
      const h = buf.toString('hex', i, i + 32); const len = buf.readUInt32BE(i + 32); const b = buf.subarray(i + 36, i + 36 + len);
      if (b.length !== len || sha(b) !== h) throw err('Envoi abîmé');
      const f = path.join(this.chunkDir(), h);
      await fsp.writeFile(`${f}.tmp`, b, { mode: 0o600 }); await fsp.rename(`${f}.tmp`, f);
      i += 36 + len; n++;
    }
    return n;
  }

  // ---------- remplacement ----------
  /** Refuse un inventaire qui sortirait des dossiers de l'app. */
  check(m) {
    if (!m || typeof m !== 'object' || !m.files || !m.links || !m.dirs || !m.pg) throw err('Inventaire invalide');
    const roots = this.roots(); const pg = new Set(this.pgMembers());
    for (const p of [...Object.keys(m.files), ...Object.keys(m.links), ...Object.keys(m.dirs)]) {
      const parts = p.split('/'); const root = Object.hasOwn(roots, parts[0]) && roots[parts[0]];
      if (!root) throw err(`L’app n’a pas la même composition sur les deux appareils (${parts[0]})`, 409);
      if (parts.length < 2 || p.includes('\0') || parts.some((x) => !x || x === '.' || x === '..')) throw err('Chemin invalide');
      for (let i = 1; i < parts.length; i++) {
        if (this.skip(root, parts.slice(1, i + 1).join('/'), parts[i])) throw err(`Fichier inattendu : ${p}`);
        if (i > 1 && Object.hasOwn(m.links, parts.slice(0, i).join('/'))) throw err('Chemin invalide');
      }
    }
    for (const f of [...Object.values(m.files), ...Object.values(m.pg)]) if (!Number.isSafeInteger(f.s) || f.s < 0 || !Array.isArray(f.c) || f.c.length !== Math.ceil(f.s / CHUNK) || f.c.some((h) => !/^[a-f0-9]{64}$/.test(h))) throw err('Inventaire invalide');
    for (const n of Object.keys(m.pg)) if (!pg.has(n)) throw err('La base PostgreSQL de l’app n’est pas activée sur les deux appareils', 409);
    if (hashOf(m) !== m.hash) throw err('Inventaire abîmé');
  }

  /**
   * Remplace les données par l'inventaire m (ses morceaux déjà reçus). L'app doit être arrêtée.
   * expect : empreinte attendue des données actuelles, pour ne jamais écraser une modification imprévue.
   * keep : raison de garder une copie des données remplacées. extra : autre source de morceaux.
   */
  async commit(m, { expect = null, keep = null, extra = null } = {}) {
    if (this.members().some((n) => this.manager.runtime(n).child)) throw err('L’app tourne encore', 409, 'CHANGED');
    for (const n of this.members()) if (this.manager.apps[n].database && this.manager.apps[n].database.enabled) await this.manager.prepareDatabase(this.manager.apps[n]);
    this.check(m);
    const cur = await this.scan({ fresh: true });
    if (expect && cur.hash !== expect) throw err('Données modifiées entre-temps', 409, 'CHANGED');
    if (cur.hash === m.hash) return { hash: cur.hash, changed: [] };
    if (keep) await this.keep(cur, keep);
    const stage = path.join(this.dir, 'stage');
    containers.rmrf(stage); fs.mkdirSync(stage, { recursive: true });
    const map = this.where(extra);
    const assemble = async (f, out) => {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const h = await fsp.open(out, 'w', 0o600);
      try { for (const c of f.c) await h.writeFile(await this.read(map, c)); await h.sync(); } finally { await h.close(); }
    };
    const put = Object.keys(m.files).filter((p) => !same(m.files[p], cur.files[p]));
    for (const p of put) await assemble(m.files[p], path.join(stage, 'files', p));
    // base : rechargée à part ; la vraie n'est remplacée qu'une fois la copie complète
    const pg = Object.keys(m.pg).filter((n) => !same(m.pg[n], cur.pg[n]));
    for (const n of pg) {
      const f = path.join(stage, `pg-${n}.sql`); await assemble(m.pg[n], f);
      await this.loadPg(n, await fsp.readFile(f));
    }
    const plan = {
      put: Object.fromEntries(put.map((p) => [p, m.files[p].m])), pg,
      del: [...Object.keys(cur.files).filter((p) => !m.files[p]), ...Object.keys(cur.links).filter((p) => m.links[p] !== cur.links[p])],
      links: Object.fromEntries(Object.entries(m.links).filter(([p, t]) => cur.links[p] !== t)),
      dirs: m.dirs, rmdirs: Object.keys(cur.dirs).filter((p) => !(p in m.dirs)).sort().reverse(),
    };
    writeJson(this.journal(), plan);
    await this.apply(plan);
    await new Promise((r) => setTimeout(r, RACY_MS + 20)); // fichiers tout juste écrits : voir RACY_MS
    const now = await this.scan({ fresh: true });
    if (filesHash(now.hash) !== filesHash(m.hash)) throw err('Les données écrites ne correspondent pas à celles reçues', 500);
    containers.rmrf(this.chunkDir());
    return { hash: now.hash, changed: [...put, ...plan.del] };
  }
  journal() { return path.join(this.dir, 'commit.json'); }
  /** Met en place les données préparées. Peut être rejoué : une coupure au milieu est rattrapée par recover(). */
  async apply(plan) {
    const stage = path.join(this.dir, 'stage');
    for (const p of plan.del) await fsp.rm(this.abs(p), { force: true });
    for (const p of plan.rmdirs) await fsp.rmdir(this.abs(p)).catch(() => {});
    const real = (p) => { const st = fs.lstatSync(p, { throwIfNoEntry: false }); return !!st && st.isDirectory(); };
    for (const p of Object.keys(plan.dirs).sort()) {
      const d = this.abs(p);
      if (!real(d)) { fs.rmSync(d, { force: true }); fs.mkdirSync(d, { recursive: true }); }
      fs.chmodSync(d, plan.dirs[p] | 0o700);
    }
    for (const [p, mode] of Object.entries(plan.put)) {
      const from = path.join(stage, 'files', p); const to = this.abs(p);
      if (!fs.existsSync(from)) continue; // déjà en place (reprise après une coupure)
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (real(to)) containers.rmrf(to);
      fs.chmodSync(from, mode | 0o600);
      fs.renameSync(from, to);
      fs.rmSync(`${to}-shm`, { force: true }); // mémoire partagée de SQLite : celle de l'ancienne base
    }
    for (const [p, t] of Object.entries(plan.links)) { const to = this.abs(p); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.rmSync(to, { force: true, recursive: true }); fs.symlinkSync(t, to); }
    for (const n of plan.pg) { await this.swapPg(n); delete this.pgCache[n]; }
    fs.rmSync(this.journal(), { force: true });
    containers.rmrf(stage);
  }
  async recover() {
    let plan; try { plan = JSON.parse(fs.readFileSync(this.journal(), 'utf8')); } catch (_) { return false; }
    await this.apply(plan); return true;
  }
  tmpDb(app) { return `${app.database.db}_sync`.slice(0, 63); }
  async loadPg(n, sql) {
    const app = this.manager.apps[n]; const db = this.tmpDb(app);
    await postgres.ensure();
    await postgres.sql(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    const r = await postgres.restore({ name: `${n}~sync`, database: { ...app.database, db } }, sql);
    // sans gravité : extension déjà là, réglage inconnu d'une version plus ancienne
    const bad = r.warnings.filter((l) => !/extension|unrecognized configuration parameter/i.test(l));
    if (bad.length) { await postgres.sql(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`); throw err(`Base PostgreSQL non rechargée : ${bad[0]}`, 500); }
  }
  async swapPg(n) {
    const app = this.manager.apps[n]; const db = this.tmpDb(app);
    await postgres.ensure();
    if (!(await postgres.sql(`SELECT 1 FROM pg_database WHERE datname = '${db.replace(/'/g, "''")}'`))) return; // déjà fait
    await postgres.sql(`DROP DATABASE IF EXISTS "${app.database.db}" WITH (FORCE)`);
    await postgres.sql(`ALTER DATABASE "${db}" RENAME TO "${app.database.db}"`);
  }

  // ---------- copies de sécurité ----------
  keptDir() { return path.join(this.dir, 'kept'); }
  kept() {
    let l = []; try { l = fs.readdirSync(this.keptDir()); } catch (_) { return []; }
    return l.sort().reverse().map((id) => { try { const m = JSON.parse(fs.readFileSync(path.join(this.keptDir(), id, 'meta.json'), 'utf8')); return { id, at: m.at, why: m.why, size: m.size }; } catch (_) { return null; } }).filter(Boolean);
  }
  async keep(m, why) {
    if (!Object.keys(m.files).length && !Object.keys(m.pg).length) return null;
    const at = new Date().toISOString(); const id = at.replace(/[:.]/g, '-'); const d = path.join(this.keptDir(), id);
    let size = 0;
    const cp = async (from, to, s) => { size += s; fs.mkdirSync(path.dirname(to), { recursive: true }); await fsp.copyFile(from, to, fs.constants.COPYFILE_FICLONE); };
    try {
      for (const [p, f] of Object.entries(m.files)) await cp(this.abs(p), path.join(d, 'files', p), f.s);
      for (const [n, f] of Object.entries(m.pg)) await cp(this.pgFile(n), path.join(d, `pg-${n}.sql`), f.s);
      writeJson(path.join(d, 'manifest.json'), m);
      writeJson(path.join(d, 'meta.json'), { at, why, size });
    } catch (e) { containers.rmrf(d); throw e; }
    for (const old of this.kept().slice(KEEP)) containers.rmrf(path.join(this.keptDir(), old.id));
    return id;
  }
  /** Reprend une copie de sécurité (les données actuelles sont mises de côté à leur tour). */
  async restoreKept(id) {
    if (!this.kept().some((k) => k.id === id)) throw err('Copie introuvable', 404);
    // déplacée le temps de la reprise : le ménage de keep() ne doit pas l'effacer
    const from = path.join(this.keptDir(), id); const dir = path.join(this.dir, 'restore');
    containers.rmrf(dir); fs.renameSync(from, dir);
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      return await this.commit(manifest, { keep: 'avant la reprise d’une copie', extra: { dir, manifest } });
    } finally { fs.renameSync(dir, from); }
  }

  /** L'app contient-elle une base dont les fichiers dépendent du processeur ? */
  native(m) { return Object.keys(m.files).some((p) => NATIVE_DB.test(p)); }
  forget() { containers.rmrf(this.dir); }
}

/**
 * Fusion de deux inventaires modifiés chacun de leur côté depuis base. null si impossible sans perte :
 * même fichier touché des deux côtés, ou base de données en jeu.
 */
function merge(base, a, b) {
  if (!base || Object.keys(a.pg).length || Object.keys(b.pg).length) return null;
  const out = { files: {}, links: {}, dirs: { ...a.dirs, ...b.dirs }, pg: {} };
  const three = (o, x, y, eq, into) => {
    for (const p of new Set([...Object.keys(o), ...Object.keys(x), ...Object.keys(y)])) {
      const cx = !(eq(o[p], x[p]) || (o[p] === undefined && x[p] === undefined)); const cy = !(eq(o[p], y[p]) || (o[p] === undefined && y[p] === undefined));
      if ((cx || cy) && isDb(p)) return false;
      if (cx && cy && !(eq(x[p], y[p]) || (x[p] === undefined && y[p] === undefined))) return false;
      const v = cx ? x[p] : y[p]; if (v !== undefined) into[p] = v;
    }
    return true;
  };
  if (!three(base.files, a.files, b.files, same, out.files) || !three(base.links, a.links, b.links, (x, y) => x !== undefined && x === y, out.links)) return null;
  // un chemin devenu dossier d'un côté et fichier de l'autre
  for (const p of [...Object.keys(out.files), ...Object.keys(out.links)]) { const q = p.split('/'); if (p in out.dirs) return null; for (let i = 2; i < q.length; i++) { const d = q.slice(0, i).join('/'); if (d in out.files || d in out.links) return null; } }
  out.hash = hashOf(out); out.latest = Math.max(a.latest, b.latest);
  return out;
}

module.exports = { Unit, merge, hashOf, filesHash, stableDump, CHUNK, DIR, APPS_DIR };
