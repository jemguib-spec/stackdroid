'use strict';
// Explorateur de la base PostgreSQL d'une app : tables, lignes (tri, filtre, pages), modification
// de lignes par clé primaire et console SQL. Connexion avec le rôle DE L'APP (mêmes droits qu'elle).
const { Client } = require('pg');

const PAGE_MAX = 200;
const RESULT_MAX = 1000; // lignes renvoyées au plus par la console SQL
const TIMEOUT_MS = 15000;
const qi = (s) => `"${String(s).replace(/"/g, '""')}"`;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
// valeurs brutes (texte) : affichage fidèle, sans conversion en Date, nombre arrondi, etc.
const RAW = { getTypeParser: () => (v) => v };

class DbExplorer {
  /** @param {{ url: (app) => string, ensure: (app) => Promise<void> }} opts */
  constructor(opts) { this.opts = opts; }

  async with(app, fn) {
    if (!(app.database && app.database.enabled)) throw err('La base PostgreSQL de cette app n’est pas activée (Réglages → Base PostgreSQL)');
    await this.opts.ensure(app);
    const c = new Client({ connectionString: this.opts.url(app), types: RAW, statement_timeout: TIMEOUT_MS, application_name: 'droidnode-explorer' });
    await c.connect();
    try { return await fn(c); } catch (e) {
      // erreur SQL (code SQLSTATE à 5 caractères) : c'est la requête qui est en cause, pas StackDroid
      if (!e.status && /^[0-9A-Z]{5}$/.test(e.code || '')) throw err(e.position ? `${e.message} (position ${e.position})` : e.message);
      throw e;
    } finally { c.end().catch(() => {}); }
  }

  /** Tables, vues et vues matérialisées visibles (hors schémas système), avec taille et lignes estimées. */
  tables(app) {
    return this.with(app, async (c) => {
      const r = await c.query(`
        SELECT n.nspname AS schema, c.relname AS name,
          CASE c.relkind WHEN 'v' THEN 'vue' WHEN 'm' THEN 'vue matérialisée' ELSE 'table' END AS kind,
          GREATEST(c.reltuples, 0)::bigint AS estimate, pg_total_relation_size(c.oid) AS size
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r','p','v','m') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
          AND has_table_privilege(c.oid, 'SELECT')
        ORDER BY n.nspname = 'public' DESC, n.nspname, c.relname`);
      const info = await c.query("SELECT current_database() AS db, current_user AS user, pg_database_size(current_database()) AS size, split_part(version(), ' ', 2) AS version");
      return { ...info.rows[0], size: Number(info.rows[0].size), tables: r.rows.map((t) => ({ ...t, estimate: Number(t.estimate), size: Number(t.size) })) };
    });
  }

  async columns(c, schema, table) {
    const r = await c.query(`
      SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
        pg_get_expr(d.adbin, d.adrelid) AS "default", a.attidentity <> '' OR a.attgenerated <> '' AS generated,
        COALESCE(a.attnum = ANY(i.indkey), false) AS pk
      FROM pg_attribute a
      JOIN pg_class t ON t.oid = a.attrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      LEFT JOIN pg_index i ON i.indrelid = t.oid AND i.indisprimary
      WHERE n.nspname = $1 AND t.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`, [schema, table]);
    if (!r.rows.length) throw err(`Table introuvable : ${schema}.${table}`, 404);
    return r.rows.map((x) => ({ ...x, nullable: x.nullable === 't', generated: x.generated === 't', pk: x.pk === 't' }));
  }

  /** Lignes d'une table : { columns, rows: [[...]], total, offset }. Filtre texte sur toutes les colonnes. */
  rows(app, schema, table, { offset = 0, limit = 50, sort, desc, q } = {}) {
    return this.with(app, async (c) => {
      const columns = await this.columns(c, schema, table);
      const names = columns.map((x) => x.name);
      limit = Math.min(Math.max(1, Number(limit) || 50), PAGE_MAX);
      offset = Math.max(0, Number(offset) || 0);
      const from = `${qi(schema)}.${qi(table)}`;
      const params = [];
      let where = '';
      if (q) { params.push(`%${q}%`); where = `WHERE ${names.map((n) => `${qi(n)}::text ILIKE $1`).join(' OR ')}`; }
      const pk = columns.filter((x) => x.pk).map((x) => qi(x.name));
      const order = sort && names.includes(sort) ? `ORDER BY ${qi(sort)} ${desc ? 'DESC' : 'ASC'} NULLS LAST` : pk.length ? `ORDER BY ${pk.join(', ')}` : '';
      const r = await c.query({ text: `SELECT ${names.map(qi).join(', ')} FROM ${from} ${where} ${order} LIMIT ${limit} OFFSET ${offset}`, values: params, rowMode: 'array' });
      const total = await c.query(`SELECT count(*) AS n FROM ${from} ${where}`, params);
      return { schema, table, columns, rows: r.rows, total: Number(total.rows[0].n), offset, limit, editable: pk.length > 0 };
    });
  }

  /** Clé primaire → clause WHERE paramétrée (refusé sans clé primaire : on ne modifie pas « au hasard »). */
  whereKey(columns, key, start) {
    const pk = columns.filter((x) => x.pk);
    if (!pk.length) throw err('Table sans clé primaire : modifiez-la avec la console SQL');
    if (!key || pk.some((x) => !(x.name in key))) throw err('Clé primaire manquante');
    return { text: pk.map((x, i) => `${qi(x.name)} = $${start + i}`).join(' AND '), values: pk.map((x) => key[x.name]) };
  }

  /** values : { colonne: texte | null } ; PostgreSQL convertit le texte selon le type de la colonne. */
  setClause(columns, values) {
    const names = columns.map((x) => x.name);
    const keys = Object.keys(values || {});
    for (const k of keys) if (!names.includes(k)) throw err(`Colonne inconnue : ${k}`);
    return keys;
  }

  insert(app, schema, table, values) {
    return this.with(app, async (c) => {
      const columns = await this.columns(c, schema, table);
      const keys = this.setClause(columns, values);
      const text = keys.length
        ? `INSERT INTO ${qi(schema)}.${qi(table)} (${keys.map(qi).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`
        : `INSERT INTO ${qi(schema)}.${qi(table)} DEFAULT VALUES`;
      const r = await c.query(text, keys.map((k) => values[k]));
      return { ok: true, rowCount: r.rowCount };
    });
  }

  update(app, schema, table, key, values) {
    return this.with(app, async (c) => {
      const columns = await this.columns(c, schema, table);
      const keys = this.setClause(columns, values);
      if (!keys.length) return { ok: true, rowCount: 0 };
      const w = this.whereKey(columns, key, keys.length + 1);
      const r = await c.query(`UPDATE ${qi(schema)}.${qi(table)} SET ${keys.map((k, i) => `${qi(k)} = $${i + 1}`).join(', ')} WHERE ${w.text}`, [...keys.map((k) => values[k]), ...w.values]);
      if (r.rowCount !== 1) throw err(r.rowCount ? 'Plusieurs lignes correspondent : rien n’a été modifié' : 'Ligne introuvable (supprimée entre-temps ?)', 409);
      return { ok: true, rowCount: r.rowCount };
    });
  }

  remove(app, schema, table, key) {
    return this.with(app, async (c) => {
      const columns = await this.columns(c, schema, table);
      const w = this.whereKey(columns, key, 1);
      await c.query('BEGIN');
      const r = await c.query(`DELETE FROM ${qi(schema)}.${qi(table)} WHERE ${w.text}`, w.values);
      if (r.rowCount !== 1) { await c.query('ROLLBACK'); throw err(r.rowCount ? 'Plusieurs lignes correspondent : rien n’a été supprimé' : 'Ligne introuvable', 409); }
      await c.query('COMMIT');
      return { ok: true, rowCount: 1 };
    });
  }

  /**
   * Console SQL. Plusieurs requêtes séparées par « ; » possibles : le résultat de chacune est renvoyé.
   * `readOnly` : transaction en lecture seule (aucune modification possible).
   */
  query(app, sql, { readOnly = false } = {}) {
    sql = String(sql || '').trim();
    if (!sql) throw err('Requête vide');
    return this.with(app, async (c) => {
      const t = Date.now();
      if (readOnly) await c.query('BEGIN READ ONLY');
      let res;
      try {
        res = await c.query({ text: sql, rowMode: 'array' });
        if (readOnly) await c.query('ROLLBACK');
      } catch (e) {
        if (readOnly) await c.query('ROLLBACK').catch(() => {});
        throw e;
      }
      const results = (Array.isArray(res) ? res : [res]).map((r) => ({
        command: r.command, rowCount: r.rowCount,
        columns: (r.fields || []).map((f) => f.name),
        rows: (r.rows || []).slice(0, RESULT_MAX), truncated: (r.rows || []).length > RESULT_MAX,
      }));
      return { ms: Date.now() - t, results };
    });
  }
}

module.exports = { DbExplorer };
