'use strict';
// Explorateur de base : tables, lignes (tri, filtre, pages), ajout / modification / suppression par clé
// primaire, console SQL (lecture seule, plusieurs requêtes, erreurs), droits du rôle de l'app.
// Ignoré si PostgreSQL n'est pas installé (ou si lancé en root : PostgreSQL le refuse).
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

if (process.getuid && process.getuid() === 0) { console.log('↷ test explorateur de base ignoré (root)'); process.exit(0); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-dbx-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
process.env.DROIDNODE_PG_PORT = '55519';
const { postgres } = require('../src/postgres');
if (!postgres.available()) { console.log('↷ test explorateur de base ignoré (PostgreSQL absent)'); process.exit(0); }
const { Manager } = require('../src/manager');
const { DbExplorer } = require('../src/dbexplorer');

const dir = path.join(tmp, 'app');
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dbx', dependencies: { pg: '^8' }, scripts: { start: 'node -e "setInterval(()=>{},1e3)"' } }));
const rejects = (p, status, re) => assert.rejects(p, (e) => e.status === status && (!re || re.test(e.message)));

(async () => {
  const m = new Manager();
  const dbx = new DbExplorer({ url: (app) => postgres.url(app), ensure: (app) => m.prepareDatabase(app) });
  try {
    await m.add({ name: 'Dbx', dir, install: false });
    const app = m.get('Dbx'); app.database = { enabled: true };

    const empty = await dbx.tables(app);
    assert.strictEqual(empty.db, 'dbx');
    assert.strictEqual(empty.user, 'dbx_app');
    assert.deepStrictEqual(empty.tables, []);

    // console SQL : plusieurs requêtes, résultat de chacune
    const r = await dbx.query(app, `
      CREATE TABLE clients (id serial PRIMARY KEY, nom text NOT NULL, ville text, inscrit date DEFAULT '2026-01-01', infos jsonb);
      INSERT INTO clients (nom, ville, infos) SELECT 'client ' || i, CASE WHEN i % 2 = 0 THEN 'Paris' ELSE 'Lyon' END, '{"vip":true}' FROM generate_series(1, 120) i;
      CREATE TABLE journal (msg text);
      SELECT ville, count(*) AS n FROM clients GROUP BY ville ORDER BY ville;`);
    assert.deepStrictEqual(r.results.map((x) => x.command), ['CREATE', 'INSERT', 'CREATE', 'SELECT']);
    assert.strictEqual(r.results[1].rowCount, 120);
    assert.deepStrictEqual(r.results[3].columns, ['ville', 'n']);
    assert.deepStrictEqual(r.results[3].rows, [['Lyon', '60'], ['Paris', '60']]);
    await rejects(dbx.query(app, 'SELECT * FROM absente'), 400, /absente/);
    await rejects(dbx.query(app, 'DELETE FROM clients', { readOnly: true }), 400, /read-only|lecture seule/);
    assert.strictEqual((await dbx.query(app, 'SELECT count(*) FROM clients')).results[0].rows[0][0], '120');
    // rôle de l'app, pas superutilisateur
    await rejects(dbx.query(app, 'CREATE ROLE pirate SUPERUSER'), 400);
    console.log('✔ explorateur : console SQL (plusieurs requêtes, lecture seule, erreurs, rôle de l’app)');

    const t = await dbx.tables(app);
    assert.deepStrictEqual(t.tables.map((x) => x.name), ['clients', 'journal']);
    const p1 = await dbx.rows(app, 'public', 'clients', { limit: 50 });
    assert.strictEqual(p1.total, 120);
    assert.strictEqual(p1.rows.length, 50);
    assert.strictEqual(p1.editable, true);
    assert.deepStrictEqual(p1.columns.map((c) => c.name), ['id', 'nom', 'ville', 'inscrit', 'infos']);
    assert.strictEqual(p1.columns[0].pk, true);
    assert.deepStrictEqual(p1.rows[0], ['1', 'client 1', 'Lyon', '2026-01-01', '{"vip": true}']);
    const p3 = await dbx.rows(app, 'public', 'clients', { offset: 100, limit: 50 });
    assert.strictEqual(p3.rows.length, 20);
    const sorted = await dbx.rows(app, 'public', 'clients', { sort: 'id', desc: true, limit: 1 });
    assert.strictEqual(sorted.rows[0][0], '120');
    const f = await dbx.rows(app, 'public', 'clients', { q: 'client 11' });
    assert.deepStrictEqual(f.rows.map((x) => x[0]), ['11', '110', '111', '112', '113', '114', '115', '116', '117', '118', '119']);
    // injection par le nom de colonne de tri : ignorée
    assert.strictEqual((await dbx.rows(app, 'public', 'clients', { sort: 'id; DROP TABLE clients', limit: 1 })).rows.length, 1);
    await rejects(dbx.rows(app, 'public', 'absente'), 404);
    console.log('✔ explorateur : tables, lignes paginées, tri, filtre sur toutes les colonnes');

    await dbx.insert(app, 'public', 'clients', { nom: 'Ada', ville: null });
    const ada = await dbx.rows(app, 'public', 'clients', { q: 'Ada' });
    assert.deepStrictEqual(ada.rows[0].slice(1, 4), ['Ada', null, '2026-01-01']);
    const id = ada.rows[0][0];
    await dbx.update(app, 'public', 'clients', { id }, { ville: 'Nantes', infos: '{"vip":false}' });
    assert.deepStrictEqual((await dbx.rows(app, 'public', 'clients', { q: 'Ada' })).rows[0].slice(2), ['Nantes', '2026-01-01', '{"vip": false}']);
    await rejects(dbx.update(app, 'public', 'clients', { id: '99999' }, { ville: 'x' }), 409);
    await rejects(dbx.update(app, 'public', 'clients', { id }, { inscrit: 'pas une date' }), 400, /date/);
    await rejects(dbx.update(app, 'public', 'clients', { id }, { inconnue: 'x' }), 400, /inconnue/);
    await rejects(dbx.update(app, 'public', 'journal', { msg: 'x' }, { msg: 'y' }), 400, /clé primaire/);
    await dbx.remove(app, 'public', 'clients', { id });
    assert.strictEqual((await dbx.rows(app, 'public', 'clients', { q: 'Ada' })).total, 0);
    assert.strictEqual((await dbx.rows(app, 'public', 'journal')).editable, false);
    console.log('✔ explorateur : ajout, modification, suppression par clé primaire, erreurs de type et de clé');

    app.database.enabled = false;
    await rejects(dbx.tables(app), 400, /pas activée/);
  } finally {
    await m.shutdown();
    await postgres.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch(async (e) => { console.error(e); try { await postgres.stop(); } catch (_) {} process.exit(1); });
