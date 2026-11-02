'use strict';
// Explorateur des bases SQLite d'une app (fichiers .db, .sqlite, .sqlite3 dans son dossier) : mêmes
// réponses que l'explorateur PostgreSQL (dbexplorer.js), pour la même interface. Moteur SQLite inclus
// dans Node.js (node:sqlite) : rien à installer.
//
// SQLite gère les accès simultanés : l'app peut tourner pendant qu'on lit ou modifie (attente jusqu'à
// 5 s si elle écrit au même moment). Une table sans clé primaire est modifiée par son « rowid ».
const fs = require('fs');
const path = require('path');

const PAGE_MAX = 200;
const RESULT_MAX = 1000;
const DB_EXT = /\.(db|sqlite|sqlite3|db3)$/i;
const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'rootfs', 'target', 'vendor', '.cache', 'dist', 'build']);
const MAGIC = Buffer.from('SQLite format 3\0');
const qi = (s) => `"${String(s).replace(/"/g, '""')}"`;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

let sqlite = null;
function engine() {
  if (sqlite) return sqlite;
  // node:sqlite affiche un avertissement « expérimental » une fois : on le tait (bruit dans le journal)
  const emit = process.emitWarning;
  process.emitWarning = function (w, ...rest) { if (/SQLite is an experimental/i.test(String(w && w.message ? w.message : w))) return; emit.call(process, w, ...rest); };
  try { sqlite = require('node:sqlite'); } catch (_) { throw err('SQLite indisponible dans cette version de Node.js (22.13 ou plus récent requis)', 501); }
  return sqlite;
}

/** Fichiers SQLite de l'app (vérifiés par leur en-tête), du plus gros au plus petit. */
function files(dir, { max = 40 } = {}) {
  const out = [];
  const walk = (rel, depth) => {
    if (out.length >= max || depth > 6) return;
    let entries = [];
    try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(r, depth + 1); continue; }
      if (!e.isFile() || !DB_EXT.test(e.name)) continue;
      try {
        const fd = fs.openSync(path.join(dir, r), 'r'); const b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0); fs.closeSync(fd);
        if (b.equals(MAGIC)) out.push({ path: r, size: fs.statSync(path.join(dir, r)).size });
      } catch (_) { /* illisible */ }
    }
  };
  walk('', 0);
  return out.sort((a, b) => b.size - a.size);
}

function resolve(dir, file) {
  const rel = String(file || '');
  if (!rel) {
    const all = files(dir);
    if (!all.length) throw err('Aucune base SQLite dans cette app', 404);
    return { abs: path.join(dir, all[0].path), rel: all[0].path };
  }
  const abs = path.resolve(dir, rel);
  if (!abs.startsWith(path.resolve(dir) + path.sep)) throw err('Chemin hors de l’app');
  if (!fs.existsSync(abs)) throw err(`Base introuvable : ${rel}`, 404);
  return { abs, rel: path.relative(dir, abs) };
}

function open(dir, file, { readOnly = false } = {}) {
  const { DatabaseSync } = engine();
  const f = resolve(dir, file);
  const db = new DatabaseSync(f.abs, { readOnly });
  try { db.exec('PRAGMA busy_timeout = 5000'); } catch (_) { /* ignore */ }
  return { db, file: f.rel, abs: f.abs };
}
function withDb(dir, file, fn, opts) {
  const h = open(dir, file, opts);
  try { return fn(h.db, h); } catch (e) {
    if (!e.status && /SQLITE|syntax|no such|constraint|datatype|mismatch/i.test(`${e.code || ''} ${e.message}`)) throw err(e.message);
    throw e;
  } finally { try { h.db.close(); } catch (_) { /* ignore */ } }
}
const rowsArray = (stmt, params = []) => {
  if (typeof stmt.setReturnArrays === 'function') { stmt.setReturnArrays(true); return { columns: stmt.columns().map((c) => c.name), rows: stmt.all(...params) }; }
  const objs = stmt.all(...params);
  const columns = typeof stmt.columns === 'function' ? stmt.columns().map((c) => c.name) : Object.keys(objs[0] || {});
  return { columns, rows: objs.map((o) => columns.map((c) => o[c])) };
};
/** Valeurs affichables (BLOB en hexadécimal, grands entiers en texte). */
const show = (v) => (v == null ? null : Buffer.isBuffer(v) || v instanceof Uint8Array ? `x'${Buffer.from(v).toString('hex').slice(0, 200)}'` : typeof v === 'bigint' ? v.toString() : v);

function columns(db, table) {
  const info = db.prepare(`PRAGMA table_xinfo(${qi(table)})`).all();
  if (!info.length) throw err(`Table introuvable : ${table}`, 404);
  const cols = info.filter((c) => !c.hidden || c.hidden === 2 || c.hidden === 3).map((c) => ({
    name: c.name, type: c.type || 'ANY', nullable: !c.notnull && !c.pk, default: c.dflt_value, generated: c.hidden === 2 || c.hidden === 3, pk: c.pk > 0,
  }));
  if (!cols.some((c) => c.pk)) {
    const t = db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(table);
    const isView = db.prepare("SELECT type FROM sqlite_schema WHERE name = ?").get(table)?.type === 'view';
    if (!isView && !/WITHOUT\s+ROWID/i.test((t && t.sql) || '')) cols.unshift({ name: 'rowid', type: 'INTEGER', nullable: false, default: null, generated: true, pk: true, rowid: true });
  }
  return cols;
}

function tables(dir, file) {
  return withDb(dir, file, (db, h) => {
    const list = db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const out = list.map((t) => {
      let n = null;
      try { n = Number(db.prepare(`SELECT count(*) AS n FROM ${qi(t.name)}`).get().n); } catch (_) { /* vue invalide */ }
      return { schema: 'main', name: t.name, kind: t.type === 'view' ? 'vue' : 'table', estimate: n, size: null };
    });
    const version = db.prepare('SELECT sqlite_version() AS v').get().v;
    return { db: h.file, user: null, size: fs.statSync(h.abs).size, version: `SQLite ${version}`, engine: 'sqlite', file: h.file, files: files(dir), tables: out };
  }, { readOnly: true });
}

function rows(dir, file, table, { offset = 0, limit = 50, sort, desc, q } = {}) {
  return withDb(dir, file, (db) => {
    const cols = columns(db, table);
    const names = cols.map((c) => c.name);
    limit = Math.min(Math.max(1, Number(limit) || 50), PAGE_MAX);
    offset = Math.max(0, Number(offset) || 0);
    const params = [];
    let where = '';
    if (q) { where = `WHERE ${names.map((n) => `CAST(${qi(n)} AS TEXT) LIKE ?`).join(' OR ')}`; for (const _ of names) params.push(`%${q}%`); }
    const pk = cols.filter((c) => c.pk).map((c) => qi(c.name));
    const order = sort && names.includes(sort) ? `ORDER BY ${qi(sort)} ${desc ? 'DESC' : 'ASC'} NULLS LAST` : pk.length ? `ORDER BY ${pk.join(', ')}` : '';
    const r = rowsArray(db.prepare(`SELECT ${names.map(qi).join(', ')} FROM ${qi(table)} ${where} ${order} LIMIT ${limit} OFFSET ${offset}`), params);
    const total = Number(db.prepare(`SELECT count(*) AS n FROM ${qi(table)} ${where}`).get(...params).n);
    return { schema: 'main', table, columns: cols, rows: r.rows.map((row) => row.map(show)), total, offset, limit, editable: pk.length > 0 };
  }, { readOnly: true });
}

function whereKey(cols, key) {
  const pk = cols.filter((c) => c.pk);
  if (!pk.length) throw err('Table sans clé : modifiez-la avec la console SQL');
  if (!key || pk.some((c) => !(c.name in key))) throw err('Clé primaire manquante');
  return { text: pk.map((c) => `${qi(c.name)} = ?`).join(' AND '), values: pk.map((c) => key[c.name]) };
}
function checkKeys(cols, values) {
  const names = cols.filter((c) => !c.rowid).map((c) => c.name);
  const keys = Object.keys(values || {});
  for (const k of keys) if (!names.includes(k)) throw err(`Colonne inconnue : ${k}`);
  return keys;
}

function insert(dir, file, table, values) {
  return withDb(dir, file, (db) => {
    const keys = checkKeys(columns(db, table), values);
    const sql = keys.length ? `INSERT INTO ${qi(table)} (${keys.map(qi).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})` : `INSERT INTO ${qi(table)} DEFAULT VALUES`;
    const r = db.prepare(sql).run(...keys.map((k) => values[k]));
    return { ok: true, rowCount: Number(r.changes) };
  });
}
function update(dir, file, table, key, values) {
  return withDb(dir, file, (db) => {
    const cols = columns(db, table);
    const keys = checkKeys(cols, values);
    if (!keys.length) return { ok: true, rowCount: 0 };
    const w = whereKey(cols, key);
    db.exec('BEGIN');
    try {
      const r = db.prepare(`UPDATE ${qi(table)} SET ${keys.map((k) => `${qi(k)} = ?`).join(', ')} WHERE ${w.text}`).run(...keys.map((k) => values[k]), ...w.values);
      if (Number(r.changes) !== 1) throw err(Number(r.changes) ? 'Plusieurs lignes correspondent : rien n’a été modifié' : 'Ligne introuvable (supprimée entre-temps ?)', 409);
      db.exec('COMMIT');
      return { ok: true, rowCount: 1 };
    } catch (e) { try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ } throw e; }
  });
}
function remove(dir, file, table, key) {
  return withDb(dir, file, (db) => {
    const w = whereKey(columns(db, table), key);
    db.exec('BEGIN');
    try {
      const r = db.prepare(`DELETE FROM ${qi(table)} WHERE ${w.text}`).run(...w.values);
      if (Number(r.changes) !== 1) throw err(Number(r.changes) ? 'Plusieurs lignes correspondent : rien n’a été supprimé' : 'Ligne introuvable', 409);
      db.exec('COMMIT');
      return { ok: true, rowCount: 1 };
    } catch (e) { try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ } throw e; }
  });
}

/** Découpe un script SQL en requêtes (les « ; » dans les chaînes et commentaires sont respectés). */
function split(sql) {
  const out = []; let cur = ''; let q = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (q) { cur += ch; if (q === '--' ? ch === '\n' : q === '/*' ? (ch === '/' && sql[i - 1] === '*') : ch === q) q = null; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; cur += ch; continue; }
    if (ch === '-' && sql[i + 1] === '-') { q = '--'; cur += ch; continue; }
    if (ch === '/' && sql[i + 1] === '*') { q = '/*'; cur += ch; continue; }
    if (ch === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function query(dir, file, sql, { readOnly = false } = {}) {
  sql = String(sql || '').trim();
  if (!sql) throw err('Requête vide');
  return withDb(dir, file, (db) => {
    const t = Date.now(); const results = [];
    for (const s of split(sql)) {
      const stmt = db.prepare(s);
      const command = (s.match(/^\s*(\w+)/) || [])[1]?.toUpperCase() || '';
      const cols = typeof stmt.columns === 'function' ? stmt.columns() : [];
      if (cols.length) {
        const r = rowsArray(stmt);
        results.push({ command, rowCount: r.rows.length, columns: r.columns, rows: r.rows.slice(0, RESULT_MAX).map((row) => row.map(show)), truncated: r.rows.length > RESULT_MAX });
      } else {
        const r = stmt.run();
        results.push({ command, rowCount: Number(r.changes), columns: [], rows: [], truncated: false });
      }
    }
    return { ms: Date.now() - t, results };
  }, { readOnly });
}

module.exports = { files, tables, rows, insert, update, remove, query, split };
