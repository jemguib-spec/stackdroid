'use strict';
// Synchronisation d'une app entre deux appareils : deux démons StackDroid reliés par un lien, une app à
// base SQLite et fichiers. Passage de l'un à l'autre, coupure, conflits, fusion, reprise après un arrêt brutal.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-sync-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log(`✔ ${m}`);
const until = async (what, fn, ms = 25000) => { const t = Date.now(); let last; for (;;) { try { const v = await fn(); if (v) return v; last = JSON.stringify(v); } catch (e) { last = e.message; } if (Date.now() - t > ms) throw new Error(`Délai dépassé : ${what} (${last})`); await sleep(120); } };
const PG = process.getuid() !== 0 && fs.existsSync('/usr/lib/postgresql');

function device(name, port) {
  const home = path.join(tmp, name); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ host: '127.0.0.1', port, token: `tok-${name}` }));
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ deviceName: name }));
  const d = {
    name, home, port, link: `http://127.0.0.1:${port}/#token=tok-${name}`,
    api: async (method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Authorization: `Bearer tok-${name}` }, body: body && JSON.stringify(body) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error); return j;
    },
    async up(env = {}) {
      const out = fs.openSync(path.join(tmp, `${name}.log`), 'a');
      d.p = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, DROIDNODE_HOME: home, DROIDNODE_SYNC_MS: '300', DROIDNODE_LINK_CHECK_MS: '1500', DROIDNODE_PG_PORT: String(port + 7), DROIDNODE_HOOKS_PORT: String(port + 8), ...env }, stdio: ['ignore', out, out] });
      await until(`${name} démarré`, () => d.api('GET', '/api/info'));
    },
    async down(sig = 'SIGTERM') { const p = d.p; await new Promise((r) => { p.once('exit', r); p.kill(sig); }); },
    app: (n = 'notes') => d.api('GET', `/api/apps/${n}`),
    sync: async (n = 'notes') => (await d.app(n)).sync,
    start: (n = 'notes') => d.api('POST', `/api/apps/${n}/start`),
    stop: (n = 'notes') => d.api('POST', `/api/apps/${n}/stop`),
    file: (f, n = 'notes') => path.join(home, 'apps', n, f),
  };
  return d;
}

// ports différents par appareil (même machine) : chaque démon garde le port réglé chez lui
const SERVER = `
const fs = require('fs'); const { DatabaseSync } = require('node:sqlite');
fs.mkdirSync('data', { recursive: true });
const db = new DatabaseSync('data/notes.db'); db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS n (t TEXT)');
require('http').createServer((q, r) => {
  const u = new URL(q.url, 'http://x'); const t = u.searchParams.get('t');
  if (u.pathname === '/add') db.prepare('INSERT INTO n VALUES (?)').run(t);
  if (u.pathname === '/file') fs.writeFileSync('data/' + u.searchParams.get('f'), t);
  r.end(JSON.stringify(db.prepare('SELECT t FROM n ORDER BY rowid').all().map((x) => x.t)));
}).listen(process.env.PORT);`;

async function store() {
  process.env.DROIDNODE_HOME = path.join(tmp, 'unit');
  const { Unit, merge, hashOf, stableDump } = require('../src/sync-store');
  const L = require('../src/link'); assert.deepStrictEqual(L.parse(' stackdroid:endpointabc#token=a%2Bb '), { ticket: 'endpointabc', token: 'a+b' }); assert.strictEqual(L.parse('http://x/#token=a'), null); assert.strictEqual(L.parse('stackdroid:--addr#token=a'), null); assert.deepStrictEqual(L.parse('stackdroid:endpointabc#pair=c0de'), { ticket: 'endpointabc', pair: 'c0de' }); assert.strictEqual(L.parse('stackdroid:endpointabc#token=%zz'), null);
  const mk = (n, container) => {
    const dir = path.join(tmp, 'u', n); fs.mkdirSync(dir, { recursive: true });
    const app = { name: 'x', dir, ...(container ? { container: { volumes: ['/sdcard/Photos:/p'] } } : {}) };
    const u = new Unit('app:x', { manager: { apps: { x: app }, runtime: () => ({}), cwd: (a) => a.dir }, stacks: { stacks: {} } });
    u.dir = path.join(tmp, 'u', `${n}-sync`); return { u, dir };
  };
  const w = (d, f, c) => { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), c); };
  const send = async (a, b, opt) => { const m = await a.u.scan(); await b.u.scan(); const l = b.u.missing(m); if (l.length) await b.u.putChunks(await a.u.getChunks(l)); return { n: l.length, r: await b.u.commit(m, opt), m }; };
  const A = mk('a'); const B = mk('b');
  const big = crypto.randomBytes(5 * 1024 * 1024 + 123);
  w(A.dir, 'data/big.bin', big); w(A.dir, 'data/vide', ''); w(A.dir, 'x/y/z.txt', 'z'); w(A.dir, 'node_modules/m/i.js', '1'); w(A.dir, 'app.log', 'l'); w(A.dir, 'level/000012.log', 'journal');
  fs.mkdirSync(path.join(A.dir, 'pg_notify'), { mode: 0o700 }); fs.symlinkSync('z.txt', path.join(A.dir, 'x/y/lien')); fs.chmodSync(path.join(A.dir, 'x/y/z.txt'), 0o755);
  w(B.dir, 'vieux.txt', 'v'); w(B.dir, 'x', 'un fichier là où il faut un dossier'); w(B.dir, 'app.log', 'à moi');
  await sleep(120);
  await send(A, B, { keep: 'test' });
  assert.ok(fs.readFileSync(path.join(B.dir, 'data/big.bin')).equals(big)); assert.strictEqual(fs.readlinkSync(path.join(B.dir, 'x/y/lien')), 'z.txt');
  assert.strictEqual(fs.statSync(path.join(B.dir, 'x/y/z.txt')).mode & 0o777, 0o755); assert.ok(fs.statSync(path.join(B.dir, 'pg_notify')).isDirectory()); assert.strictEqual(fs.statSync(path.join(B.dir, 'data/vide')).size, 0);
  assert.ok(!fs.existsSync(path.join(B.dir, 'vieux.txt'))); assert.ok(!fs.existsSync(path.join(B.dir, 'node_modules'))); assert.strictEqual(fs.readFileSync(path.join(B.dir, 'app.log'), 'utf8'), 'à moi'); assert.ok(fs.existsSync(path.join(B.dir, 'level/000012.log')));
  assert.strictEqual((await A.u.scan()).hash, (await B.u.scan()).hash);
  ok('copie exacte : fichiers, droits, liens, dossiers vides ; logs et node_modules laissés à chaque appareil');

  const fd = fs.openSync(path.join(A.dir, 'data/big.bin'), 'r+'); fs.writeSync(fd, Buffer.from('changé'), 0, 7, 3 * 1024 * 1024); fs.closeSync(fd); await sleep(120);
  assert.strictEqual((await send(A, B)).n, 1); assert.ok(fs.readFileSync(path.join(B.dir, 'data/big.bin')).equals(fs.readFileSync(path.join(A.dir, 'data/big.bin'))));
  ok('gros fichier modifié : seul le morceau de 1 Mo qui a changé voyage');

  w(A.dir, 'data/n', '1'); await sleep(120); await assert.rejects(send(A, B, { expect: 'autre' }), /entre-temps/);
  const kept = B.u.kept(); assert.strictEqual(kept.length, 1);
  await B.u.restoreKept(kept[0].id); assert.strictEqual(fs.readFileSync(path.join(B.dir, 'vieux.txt'), 'utf8'), 'v'); assert.ok(!fs.existsSync(path.join(B.dir, 'data'))); assert.strictEqual(B.u.kept().length, 2);
  ok('données inattendues jamais écrasées ; copie mise de côté reprise telle quelle');

  // coupure au milieu de la mise en place
  const real = B.u.apply; const m = await A.u.scan(); await B.u.putChunks(await A.u.getChunks(B.u.missing(m)));
  const stage = path.join(B.u.dir, 'stage');
  B.u.apply = async (plan) => { const [p] = Object.keys(plan.put); fs.mkdirSync(path.dirname(B.u.abs(p)), { recursive: true }); try { fs.renameSync(path.join(stage, 'files', p), B.u.abs(p)); } catch (_) { /* dossier attendu */ } throw new Error('coupure'); };
  await assert.rejects(B.u.commit(m), /coupure/); B.u.apply = real;
  const again = new Unit('app:x', { manager: B.u.manager, stacks: B.u.stacks }); again.dir = B.u.dir;
  assert.strictEqual(await again.recover(), true); await sleep(120); assert.strictEqual((await again.scan()).hash, m.hash); assert.strictEqual(await again.recover(), false);
  ok('téléphone éteint pendant la mise en place : terminée au démarrage suivant');

  const evil = async (p, extra = {}) => { const x = { files: { [p]: { s: 0, m: 0o644, c: [] } }, links: {}, dirs: {}, pg: {}, ...extra }; x.hash = hashOf(x); return B.u.commit(x); };
  for (const p of ['x/../../dehors', 'autre/f', 'x', 'x/.git/config', '__proto__/f']) await assert.rejects(evil(p), /invalide|composition|inattendu/, p);
  await assert.rejects(evil('x/l/f', { links: { 'x/l': '/tmp' } }), /invalide/);
  ok('inventaire piégé (../, lien vers l’extérieur, .git) refusé');

  const f = (c) => ({ s: 1, m: 420, c: [c] }); const inv = (files) => ({ files, links: {}, dirs: {}, pg: {}, latest: 0 });
  const base = inv({ 'x/1': f('a'), 'x/2': f('b'), 'x/s.db': f('d') });
  const mg = merge(base, inv({ 'x/1': f('A'), 'x/2': f('b'), 'x/s.db': f('d') }), inv({ 'x/1': f('a'), 'x/3': f('c'), 'x/s.db': f('d') }));
  assert.deepStrictEqual(Object.keys(mg.files).sort(), ['x/1', 'x/3', 'x/s.db']); assert.deepStrictEqual(mg.files['x/1'].c, ['A']);
  assert.strictEqual(merge(base, inv({ ...base.files, 'x/1': f('A') }), inv({ ...base.files, 'x/1': f('B') })), null);
  assert.strictEqual(merge(base, inv({ ...base.files, 'x/s.db': f('D') }), inv({ ...base.files, 'x/2': f('B') })), null);
  assert.strictEqual(stableDump(Buffer.from('--\n\\restrict abc\n-- Dumped from database version 1\nX\n\\unrestrict abc\n')).toString(), '--\nX\n');
  ok('fusion : fichiers différents réunis, même fichier ou base de données refusés');

  const C = mk('c', true); w(C.dir, 'volumes/data/a', '1'); w(C.dir, 'rootfs/etc/x', '1'); await sleep(120);
  assert.deepStrictEqual(Object.keys((await C.u.scan()).files), ['x/data/a']); assert.deepStrictEqual(C.u.outside(), ['/sdcard/Photos']);
  ok('conteneur : ses volumes seulement, dossiers du téléphone signalés');
}

async function daemons() {
  const T = device('Tablette', 18760); const P = device('Telephone', 18770);
  const notes = async (d, q = '/') => { const a = await d.app(); return (await fetch(`http://127.0.0.1:${a.port}${q}`)).json(); };
  const synced = (what = 'à jour') => until(what, async () => { const s = await T.sync(); return s && s.state === 'ok' && (await P.sync()).state === 'ok'; });
  const has = (d, list) => until(`${d.name} a ${list}`, async () => { assert.deepStrictEqual(await notes(d), list); return true; });
  const down = (d) => until(`arrêtée sur ${d.name}`, async () => (await d.app()).status === 'stopped');
  const alone = async (d, other) => { assert.strictEqual((await d.app()).status, 'running'); assert.strictEqual((await other.app()).status, 'stopped'); };
  try {
    await T.up(); await P.up();
    const src = path.join(tmp, 'src'); fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'package.json'), '{"name":"notes","scripts":{"start":"node s.js"}}'); fs.writeFileSync(path.join(src, 's.js'), SERVER);
    await T.api('POST', '/api/apps', { name: 'notes', dir: src, port: 18781, autostart: true, secrets: { CLE: 'x' }, start: true });
    T.file = (f) => path.join(src, f);
    await until('app prête', () => notes(T, '/add?t=un'));
    await assert.rejects(T.api('POST', '/api/sync', { key: 'app:notes', link: T.link }), /cet appareil-ci/);
    if ((await P.api('GET', '/api/link')).available) {
      P.link = (await P.api('POST', '/api/link')).link; assert.match(P.link, /^stackdroid:endpoint[a-z2-7]+#token=tok-Telephone$/);
      await assert.rejects(T.api('POST', '/api/devices', { link: P.link.replace('tok-Telephone', 'faux') }), /Token refusé/);
      const dev = await T.api('POST', '/api/devices', { link: P.link }); assert.ok(dev.online, dev.error); assert.ok(dev.direct); assert.strictEqual(dev.name, 'Telephone');
      ok('liaison directe chiffrée (iroh) : un lien collé suffit, le token reste vérifié');
      await T.api('DELETE', `/api/devices/${dev.id}`);
      const qr = (await P.api('POST', '/api/link/pair')).link; assert.match(qr, /^stackdroid:endpoint[a-z2-7]+#pair=[a-f0-9]{32}$/); assert.ok(!qr.includes('tok-'));
      await assert.rejects(T.api('POST', '/api/devices', { link: qr.slice(0, -4) + 'zzzz' }), /expiré ou déjà utilisé/); assert.strictEqual((await P.api('GET', '/api/link/pair')).state, 'waiting');
      await assert.rejects(P.api('POST', '/api/devices', { link: qr }), /cet appareil-ci/);
      const viaQr = await T.api('POST', '/api/devices', { link: qr }); assert.strictEqual(viaQr.name, 'Telephone'); assert.ok(viaQr.online, viaQr.error);
      await until('relié dans l’autre sens', async () => (await P.api('GET', '/api/link/pair')).state === 'done');
      const back = (await P.api('GET', '/api/devices')).devices; assert.strictEqual(back.length, 1); assert.strictEqual(back[0].name, 'Tablette'); assert.ok(back[0].online && back[0].linkState.up);
      await assert.rejects(T.api('POST', '/api/devices', { link: qr }), /expiré ou déjà utilisé/); assert.strictEqual((await T.api('GET', '/api/devices')).devices.length, 1);
      ok('QR code : un scan relie les deux appareils dans les deux sens ; code à usage unique, sans le token');
      await P.down(); await until('coupure vue', async () => { const d = (await T.api('GET', '/api/devices')).devices[0]; return d.linkState && !d.linkState.up; });
      await P.up(); // personne ne touche à rien : l'appareil qui revient refait la liaison
      await until('liaison revenue', async () => (await T.api('GET', '/api/sync')).links.every((l) => l.up) && (await P.api('GET', '/api/sync')).links.every((l) => l.up), 40000);
      ok('appareil redémarré : la liaison revient toute seule, des deux côtés');
    } else console.log('↷ liaison directe ignorée (dumbpipe absent)');
    const stranger = (body) => fetch(`http://127.0.0.1:${P.port}/api/pair`, { method: 'POST', body }).then(async (r) => [r.status, (await r.json()).token]);
    assert.deepStrictEqual(await stranger('{"code":""}'), [410, undefined]); assert.deepStrictEqual(await stranger('{'), [400, undefined]); assert.deepStrictEqual(await stranger('null'), [410, undefined]);
    await T.api('POST', '/api/sync', { key: 'app:notes', link: P.link });
    await until('copie installée', async () => (await P.app()).port === 18781); await P.api('PATCH', '/api/apps/notes', { port: 18782 });
    await synced(); assert.deepStrictEqual(Object.keys((await P.app()).secrets), ['CLE']); await alone(T, P);
    assert.strictEqual((await P.sync()).peer, 'Tablette'); assert.strictEqual((await T.sync()).peer, 'Telephone');
    ok('app installée et copiée sur l’autre appareil avec un seul lien, sans arrêter l’app');

    await notes(T, '/add?t=deux'); await notes(T, '/file?f=photo.txt&t=jpg');
    await until('photo reçue', () => fs.existsSync(P.file('data/photo.txt'))); await alone(T, P);
    ok('modification : l’appareil au repos se met à jour tout seul');

    await P.start(); await has(P, ['un', 'deux']); await alone(P, T);
    await notes(P, '/add?t=trois'); await T.start(); await has(T, ['un', 'deux', 'trois']); await alone(T, P);
    assert.strictEqual((await T.sync()).holder, 'me'); assert.strictEqual((await P.sync()).holder, 'peer');
    ok('ouvrir d’un côté ferme l’autre et reprend les toutes dernières données, dans les deux sens');

    // ---------- hors ligne ----------
    // éteinte alors que l'app y est ouverte : ce que l'autre savait d'elle ne doit pas l'empêcher de la reprendre
    await synced(); await until('vue ouverte là-bas', async () => (await P.sync()).peerRunning); await T.down(); await P.start(); await has(P, ['un', 'deux', 'trois']); await notes(P, '/add?t=quatre');
    await T.up(); await down(T); await synced(); await sleep(800); await alone(P, T);
    await T.start(); await has(T, ['un', 'deux', 'trois', 'quatre']); assert.strictEqual((await T.sync()).conflict, null);
    ok('utilisée pendant que l’autre était éteint : rattrapée au retour, le démarrage automatique ne la reprend pas');

    // ---------- conflit ----------
    await synced(); await P.down('SIGKILL'); await notes(T, '/add?t=tablette');
    await until('injoignable', async () => (await T.sync()).state === 'offline');
    await T.stop(); await T.down(); await P.up(); await P.start(); await notes(P, '/add?t=telephone').catch(() => until('app', () => notes(P, '/add?t=telephone')));
    await T.up(); await until('conflit signalé', async () => (await T.sync()).conflict && (await P.sync()).conflict);
    assert.ok((await P.api('GET', '/api/events')).events.some((e) => e.type === 'sync-conflict' && e.notify));
    await assert.rejects(T.start(), /deux appareils/);
    await P.api('POST', '/api/sync/app:notes/resolve', { keep: 'me' });
    await until('résolu', async () => !(await T.sync()).conflict && (await T.sync()).state === 'ok' && !(await P.sync()).conflict);
    await T.start(); await has(T, ['un', 'deux', 'trois', 'quatre', 'telephone']);
    const kept = (await T.sync()).kept; assert.ok(kept.length); 
    await T.api('POST', '/api/sync/app:notes/restore', { id: kept[0].id }); await has(T, ['un', 'deux', 'trois', 'quatre', 'tablette']);
    await synced(); await P.start(); await has(P, ['un', 'deux', 'trois', 'quatre', 'tablette']);
    ok('base modifiée des deux côtés : on demande, l’autre version est gardée et peut être reprise');

    // ---------- fusion ----------
    await P.stop(); await synced(); await sleep(800); await T.down();
    fs.writeFileSync(T.file('data/a.txt'), 'de la tablette'); fs.writeFileSync(P.file('data/b.txt'), 'du téléphone'); await T.up();
    await until('fusion', () => fs.existsSync(T.file('data/b.txt')) && fs.existsSync(P.file('data/a.txt'))); await synced(); assert.strictEqual((await T.sync()).conflict, null);
    ok('fichiers différents modifiés de chaque côté : réunis');

    // ---------- app qui écrit sans arrêt ----------
    await T.start(); let on = true; const spam = (async () => { while (on) { await notes(T, '/add?t=x').catch(() => {}); await sleep(15); } })();
    await sleep(2500); on = false; await spam; const all = await notes(T); await P.start(); await has(P, all);
    ok(`app qui écrit sans arrêt : ${all.length} lignes, aucune perdue au passage`);

    if (PG) {
      const pg = JSON.stringify(require.resolve('pg')); const d2 = path.join(tmp, 'src2'); fs.mkdirSync(d2);
      fs.writeFileSync(path.join(d2, 'package.json'), '{"name":"pgapp","scripts":{"start":"node s.js"}}');
      fs.writeFileSync(path.join(d2, 's.js'), `const pg=require(${pg});const c=new pg.Pool({connectionString:process.env.DATABASE_URL});(async()=>{await c.query('CREATE TABLE IF NOT EXISTS v (n serial primary key, t text)');require('http').createServer(async(q,r)=>{if(q.url!=='/')await c.query('INSERT INTO v(t) VALUES($1)',[q.url]);r.end(JSON.stringify((await c.query('SELECT t FROM v ORDER BY n')).rows.map(x=>x.t)))}).listen(process.env.PORT)})()`);
      await T.api('POST', '/api/apps', { name: 'pgapp', dir: d2, port: 18783 }); await T.api('PATCH', '/api/apps/pgapp', { database: true }); await T.start('pgapp');
      const get = async (port, u) => (await fetch(`http://127.0.0.1:${port}${u}`)).json();
      await until('pg', () => get(18783, '/a')); await T.api('POST', '/api/sync', { key: 'app:pgapp', link: P.link });
      await until('installée', async () => (await P.app('pgapp')).port); await P.api('PATCH', '/api/apps/pgapp', { port: 18784 });
      await until('pg synchronisée', async () => (await T.sync('pgapp')).state === 'ok', 60000);
      await get(18783, '/b'); await P.start('pgapp'); await until('pg passée', async () => { assert.deepStrictEqual(await get(18784, '/'), ['/a', '/b']); return true; });
      await get(18784, '/c'); await T.start('pgapp'); await until('pg revenue', async () => { assert.deepStrictEqual(await get(18783, '/'), ['/a', '/b', '/c']); return true; });
      assert.strictEqual((await T.sync('pgapp')).conflict, null);
      ok('base PostgreSQL : transmise dans les deux sens');
    } else console.log('↷ PostgreSQL ignoré (root ou absent)');

    await P.api('DELETE', '/api/sync/app%3Anotes'); await until('arrêtée des deux côtés', async () => !(await T.sync()));
    // (même machine : T récupère comme « orphelin » le processus de P, d'où le « restarting » possible)
    await T.start(); assert.ok(['running', 'restarting'].includes((await P.app()).status)); assert.strictEqual(await P.sync(), null);
    ok('synchronisation arrêtée d’un côté : chaque appareil garde sa copie, indépendante');

    // ---------- app demandée avant la fin de la première copie ----------
    const busy = path.join(tmp, 'src3'); fs.mkdirSync(busy);
    fs.writeFileSync(path.join(busy, 'package.json'), '{"name":"ecrit","scripts":{"start":"node s.js"}}');
    fs.writeFileSync(path.join(busy, 's.js'), "setInterval(() => require('fs').appendFileSync('journal', 'x'), 20); require('http').createServer((q, r) => r.end('ok')).listen(process.env.PORT);");
    await T.api('POST', '/api/apps', { name: 'ecrit', dir: busy, port: 18787, start: true }); await until('écrit', () => fs.existsSync(path.join(busy, 'journal')));
    await T.api('POST', '/api/sync', { key: 'app:ecrit', link: P.link }); await until('installée', async () => (await P.app('ecrit')).port === 18787); await P.api('PATCH', '/api/apps/ecrit', { port: 18788 });
    await T.down(); await assert.rejects(P.start('ecrit'), /pas encore toutes arrivées/);
    await P.down(); await P.up({ DROIDNODE_SYNC_OPEN_MS: '1' }); await T.up(); await T.start('ecrit'); await until('contact', async () => (await P.sync('ecrit')).peerRunning);
    const wait = await P.start('ecrit'); assert.ok(wait.pending); assert.match(wait.message, /toute seule/); const size = fs.statSync(path.join(busy, 'journal')).size;
    await until('ouverte ici toute seule', async () => (await P.app('ecrit')).status === 'running' && (await T.app('ecrit')).status === 'stopped' && !(await P.sync('ecrit')).opening);
    assert.ok(fs.statSync(P.file('journal', 'ecrit')).size >= size);
    ok('ouverte avant la fin de la première copie : fermée là-bas, données complètes, démarrée ici toute seule');

    // ---------- avancement d'une grosse première copie, vu des deux côtés ----------
    const heavy = path.join(tmp, 'src3'); fs.mkdirSync(heavy); fs.writeFileSync(path.join(heavy, 'package.json'), '{"name":"lourde","scripts":{"start":"node s.js"}}'); fs.writeFileSync(path.join(heavy, 's.js'), '');
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(heavy, `f${i}`), crypto.randomBytes(40 * 1024 * 1024));
    await T.api('POST', '/api/apps', { name: 'lourde', dir: heavy }); await T.api('POST', '/api/sync', { key: 'app:lourde', link: P.link });
    const seen = { T: [], P: [] };
    await until('copiée', async () => {
      for (const [k, d] of [['T', T], ['P', P]]) { const s = await d.sync('lourde').catch(() => null); if (s && s.pct != null && s.pct !== seen[k].at(-1)?.pct) seen[k].push(s); }
      return (await T.sync('lourde')).state === 'ok' && (await P.sync('lourde')).state === 'ok';
    }, 90000);
    for (const [k, l] of Object.entries(seen)) { const p = l.map((s) => s.pct); assert.ok(p.length >= 2, `${k} : ${p}`); assert.deepStrictEqual(p, [...p].sort((a, b) => a - b)); assert.ok(p.at(-1) <= 99); }
    assert.ok(seen.T.some((s) => /^\d+ %, .* sur 252 Mo|^\d+ %, .* sur 251,\d Mo/.test(s.progress)), seen.T.map((s) => s.progress).join(' | '));
    assert.strictEqual((await P.sync('lourde')).pct, null);
    ok(`première copie : pourcentage sur les deux appareils (ici ${seen.T.map((s) => s.pct).slice(0, 6).join(', ')}… %, là-bas ${seen.P.map((s) => s.pct).slice(0, 6).join(', ')}… %)`);
  } catch (e) {
    for (const d of [T, P]) { try { console.error(`--- ${d.name}\n${fs.readFileSync(path.join(d.home, 'logs', '_daemon.log'), 'utf8').slice(-3500)}`); console.error(JSON.stringify(await d.sync())); } catch (_) { /* arrêté */ } }
    throw e;
  } finally { for (const d of [T, P]) if (d.p && d.p.exitCode === null && !d.p.signalCode) await d.down(); }
}

(async () => {
  await store();
  await daemons();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nSynchronisation : tous les tests passent.');
  process.exit(0);
})().catch((e) => { console.error('✖', e.stack || e.message); process.exit(1); });
