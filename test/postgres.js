'use strict';
// PostgreSQL intégré : une app qui dépend de « pg » reçoit sa base (DATABASE_URL) sans rien régler,
// ses données persistent d'un démarrage à l'autre, et une commande du terminal voit la même base.
// Ignoré si PostgreSQL n'est pas installé (ou si lancé en root : PostgreSQL le refuse).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

if (process.getuid && process.getuid() === 0) { console.log('↷ test PostgreSQL ignoré (root)'); process.exit(0); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-pg-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
process.env.DROIDNODE_PG_PORT = '55499';
const { postgres } = require('../src/postgres');
if (!postgres.available()) { console.log('↷ test PostgreSQL ignoré (PostgreSQL absent)'); process.exit(0); }
const { Manager } = require('../src/manager');

const dir = path.join(tmp, 'app');
fs.mkdirSync(dir);
const PG = JSON.stringify(require.resolve('pg'));
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pgapp', dependencies: { pg: '^8' }, scripts: { start: 'node server.js', compte: 'node compte.js' } }));
fs.writeFileSync(path.join(dir, 'server.js'), `
const pg = require(${PG});
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
(async () => {
  await pool.query('CREATE TABLE IF NOT EXISTS visites (n serial primary key, quand timestamptz default now())');
  require('http').createServer(async (q, r) => {
    await pool.query('INSERT INTO visites DEFAULT VALUES');
    const { rows } = await pool.query('SELECT count(*)::int AS n, current_user AS u, current_database() AS d FROM visites');
    r.end(JSON.stringify(rows[0]));
  }).listen(process.env.PORT);
})();
`);
fs.writeFileSync(path.join(dir, 'compte.js'), `
const pg = require(${PG});
const c = new pg.Client(); // variables PG* fournies par StackDroid
c.connect().then(() => c.query('SELECT count(*)::int AS n FROM visites')).then((r) => { console.log('visites=' + r.rows[0].n); return c.end(); });
`);
const get = (port) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: '/' }, (r) => {
  let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(JSON.parse(b)));
}).on('error', rej));
const wait = async (fn, ms = 30000) => { const t = Date.now(); for (;;) { try { return await fn(); } catch (e) { if (Date.now() - t > ms) throw e; await new Promise((r) => setTimeout(r, 300)); } } };

(async () => {
  const m = new Manager();
  try {
    await m.add({ name: 'PgApp', dir, port: 18601, install: false, start: true });
    const v = m.view('PgApp');
    assert.strictEqual(v.database.enabled, true);
    assert.strictEqual(v.database.db, 'pgapp');
    assert.strictEqual(v.database.user, 'pgapp_app');
    assert.match(v.database.url, /^postgresql:\/\/pgapp_app:.+@127\.0\.0\.1:55499\/pgapp$/);
    let r = await wait(() => get(18601));
    assert.deepStrictEqual([r.n, r.u, r.d], [1, 'pgapp_app', 'pgapp']);
    console.log('✔ base PostgreSQL créée et fournie à l\'app (rôle non superutilisateur)');

    await m.restart('PgApp');
    r = await wait(() => get(18601));
    assert.strictEqual(r.n, 2);
    console.log('✔ données conservées après redémarrage');

    const { id } = await m.runCommand('PgApp', 'npm run compte --silent');
    await wait(() => { if (!m.jobOutput('PgApp', id).done) throw new Error('en cours'); });
    assert.match(m.jobOutput('PgApp', id).out, /visites=2/);
    assert.strictEqual(m.view('PgApp').status, 'running'); // pas d'arrêt : vraie base multi-connexions
    console.log('✔ le terminal voit la même base, sans arrêter l\'app');

    const st = await postgres.status();
    assert(st.running && st.databases.some((d) => d.name === 'pgapp'));
    await m.remove('PgApp', true);
    assert(!(await postgres.status()).databases.some((d) => d.name === 'pgapp'));
    console.log('✔ suppression de l\'app avec ses fichiers : base supprimée');
  } finally {
    await m.shutdown();
  }
})().catch((e) => { console.error(e); try { console.error(fs.readFileSync(path.join(process.env.DROIDNODE_HOME, 'logs', '_postgres.log'), 'utf8').slice(-2000)); } catch (_) {} process.exit(1); });
