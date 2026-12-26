'use strict';
// Sauvegarde complète : tout ce que contient StackDroid est copié puis restauré à l'identique sur un autre
// appareil (dossier différent), y compris ce que la sauvegarde légère laisse de côté. PostgreSQL est testé
// s'il est installé (et hors root).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const assert = require('assert');
const { spawn } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-full-'));
const PORT = 18740; const TOKEN = 'full'; const APP = 18741; const EXT = 18742;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait(fn, ms = 30000, what = 'condition') {
  const t = Date.now(); let last;
  while (Date.now() - t < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(100); }
  throw new Error(`Délai dépassé : ${what} (${last instanceof Error ? last.message : JSON.stringify(last)})`);
}
function call(method, p, body, file) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { Authorization: `Bearer ${TOKEN}` } }, (res) => {
      let d = ''; res.setEncoding('utf8'); res.on('data', (c) => { d += c; }); res.on('end', () => { let j = d; try { j = JSON.parse(d); } catch (_) { /* texte */ } if (res.statusCode >= 400) reject(new Error(j.error || res.statusCode)); else resolve(j); });
    });
    r.on('error', reject);
    if (file) fs.createReadStream(file).pipe(r); else r.end(data);
  });
}
const get = (port) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port }, (r) => { let d = ''; r.on('data', (c) => { d += c; }); r.on('end', () => res(d)); }).on('error', rej));
async function daemon(home) {
  fs.mkdirSync(home, { recursive: true });
  if (!fs.existsSync(path.join(home, 'config.json'))) fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));
  fs.mkdirSync(`${home}-perso`, { recursive: true });
  spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, DROIDNODE_HOME: home, DROIDNODE_USER_HOME: `${home}-perso`, DROIDNODE_PG_PORT: '55498' }, stdio: 'ignore' });
  await wait(() => call('GET', '/api/info'), 20000, 'démon prêt');
}
async function halt() {
  let pid; try { pid = (await call('GET', '/api/info')).pid; } catch (_) { return; }
  process.kill(pid, 'SIGTERM');
  await wait(() => { try { process.kill(pid, 0); return false; } catch (_) { return true; } }, 40000, 'démon arrêté');
}
async function job() { return wait(async () => { const { job: j } = await call('GET', '/api/backups'); if (!j || j.state === 'running') return false; return j; }, 90000, 'fin du travail'); }
/** Inventaire exact : type, droits, date, contenu, cible des liens ; « old » remplacé par « ~ » dans les liens. */
function tree(dir, home) {
  const out = {};
  const walk = (p, rel) => {
    const st = fs.lstatSync(p); const m = (st.mode & 0o777).toString(8);
    if (st.isSymbolicLink()) out[rel] = `lien ${fs.readlinkSync(p).replace(home, '~')}`;
    else if (st.isDirectory()) { out[rel] = `dossier ${m}`; for (const n of fs.readdirSync(p, { encoding: 'latin1' })) walk(Buffer.concat([Buffer.from(p), Buffer.from('/'), Buffer.from(n, 'latin1')]), `${rel}/${n}`); } else { if (!(st.mode & 0o400)) fs.chmodSync(p, 0o600); out[rel] = `${m} ${Math.floor(st.mtimeMs / 1000)} ${st.size} ${crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')}`; fs.chmodSync(p, st.mode & 0o7777); }
  };
  walk(Buffer.from(dir), ''); return out;
}
const put = (f, d, mode) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, d); if (mode) fs.chmodSync(f, mode); };

(async () => {
  const A = path.join(tmp, 'tablette'); const B = path.join(tmp, 'telephone', 'plus', 'loin');
  try {
    // ---------- un StackDroid bien rempli ----------
    const site = path.join(A, 'apps', 'site');
    put(path.join(site, 'server.js'), `const fs=require('fs');const http=require('http');fs.appendFileSync('compteur.txt','x');setInterval(()=>fs.writeFileSync('vif.txt',String(Date.now())),5);http.createServer((q,r)=>r.end('site '+fs.readFileSync('build/page.txt'))).listen(${APP});`);
    put(path.join(site, 'build', 'page.txt'), 'construite'); put(path.join(site, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    put(path.join(site, 'node_modules', 'dep', 'index.js'), 'module.exports=1'); put(path.join(site, '.cache', 'c'), 'c'); put(path.join(site, 'local-non-suivi.txt'), 'à moi');
    const box = path.join(A, 'apps', 'boite');
    put(path.join(box, 'rootfs', 'usr', 'bin', 'outil'), '#!/bin/sh\n', 0o755); fs.linkSync(path.join(box, 'rootfs', 'usr', 'bin', 'outil'), path.join(box, 'rootfs', 'usr', 'bin', 'outil-dur'));
    fs.symlinkSync('usr/bin', path.join(box, 'rootfs', 'bin')); fs.symlinkSync(path.join(box, 'rootfs', 'usr'), path.join(box, 'rootfs', 'absolu')); fs.symlinkSync('/nulle/part', path.join(box, 'rootfs', 'casse'));
    put(path.join(box, 'rootfs', 'etc', 'secret'), 's'); fs.chmodSync(path.join(box, 'rootfs', 'etc', 'secret'), 0o200); put(path.join(box, 'rootfs', 'ferme', 'f'), 'f'); fs.chmodSync(path.join(box, 'rootfs', 'ferme'), 0o555);
    const big = crypto.randomBytes(40 * 1024 * 1024);
    put(path.join(box, 'volumes', 'data', 'gros.db'), big); put(path.join(box, 'volumes', 'data', 'dist', 'x'), 'x'); put(path.join(box, 'volumes', 'data', 'node_modules', 'y'), 'y'); fs.mkdirSync(path.join(box, 'volumes', 'data', 'vide'));
    put(path.join(box, 'volumes', 'data', `${'é'.repeat(70)}-${'long'.repeat(20)}`, 'ça marche.txt'), 'oui'); put(path.join(box, 'volumes', 'data', '0'), '');
    fs.writeFileSync(Buffer.concat([Buffer.from(path.join(box, 'volumes', 'data') + '/'), Buffer.from([0x6e, 0xe9, 0x65])]), 'nom latin1');
    const ext = path.join(tmp, 'dossier-du-telephone');
    put(path.join(ext, 'server.js'), `require('http').createServer((q,r)=>r.end('externe')).listen(${EXT});`);
    const base = { env: {}, autorestart: true, createdAt: new Date().toISOString(), root: '' };
    put(path.join(A, 'apps.json'), JSON.stringify({
      site: { ...base, name: 'site', dir: site, script: 'node server.js', port: APP, autostart: true, secrets: { CLE: 'secret' }, build: '', lang: 'node' },
      boite: { ...base, name: 'boite', dir: box, stack: 'pile', service: 'boite', container: { ref: 'exemple/boite', volumes: ['/data'], image: { ref: 'exemple/boite', volumes: ['/data'] } } },
      externe: { ...base, name: 'externe', dir: ext, script: 'node server.js', port: EXT, autostart: false, build: '', lang: 'node' },
    }));
    put(path.join(A, 'stacks.json'), JSON.stringify({ stacks: { pile: { name: 'pile', state: 'ready', order: ['boite'], variables: {}, compose: 'services:\n  boite:\n    image: exemple/boite\n' } } })); put(path.join(A, 'stacks', 'pile', 'conf', 'a.txt'), 'conf');
    put(path.join(A, 'settings.json'), JSON.stringify({ perso: 'réglage' })); put(path.join(A, 'toolchains', 'go', 'bin', 'go'), 'go', 0o755); put(path.join(A, 'uploads', 'x'), 'temporaire');
    put(path.join(A, 'tunnels.json'), JSON.stringify({ tunnels: { site: { app: 'site', enabled: true } } })); put(path.join(A, 'sync.json'), '{}');
    put(path.join(`${A}-perso`, '.ssh', 'id'), 'clé', 0o600);
    await daemon(A);
    await wait(() => get(APP).then((x) => x === 'site construite'), 20000, 'app démarrée');
    const pg = (await call('GET', '/api/postgres')).available && !(process.getuid && process.getuid() === 0);
    const sql = async (q) => { const { id } = await call('POST', '/api/apps/site/exec', { command: `psql -tAc "${q}"` }); const o = await wait(async () => { const x = await call('GET', `/api/apps/site/exec/${id}`); return x.done && x; }); assert.strictEqual(o.code, 0, o.out); return o.out.trim(); };
    if (pg) {
      await call('PATCH', '/api/apps/site', { database: { enabled: true } }); await call('POST', '/api/apps/site/restart');
      await sql('CREATE TABLE t(x int, s text); INSERT INTO t SELECT g, repeat(md5(g::text), 20) FROM generate_series(1, 20000) g');
    }

    // ---------- création, app en marche ----------
    await call('POST', '/api/backups', { full: true });
    await assert.rejects(call('POST', '/api/backups', { full: true }), /déjà en cours/);
    const made = await job(); assert.strictEqual(made.state, 'done', made.error);
    const bk = made.result;
    assert.deepStrictEqual(bk.warnings, []); assert.ok(bk.size > 40 << 20); assert.strictEqual(bk.databases, pg ? 1 : 0);
    await wait(() => get(APP), 20000, 'app relancée après sa copie');
    assert.deepStrictEqual(fs.readdirSync(path.join(A, 'backups')), [bk.file], 'aucun reste');
    const saved = path.join(tmp, 'copie.dnbackup'); fs.copyFileSync(bk.path, saved);
    console.log(`✔ sauvegarde complète d'apps en marche : ${bk.entries} éléments, relue en entier, apps relancées`);
    await halt();
    const ref = { box: tree(box, A), site: tree(site, A), ext: tree(ext, A), tools: tree(path.join(A, 'toolchains'), A), perso: tree(`${A}-perso`, A) };

    // ---------- fichiers refusés : rien ne change ----------
    fs.rmSync(ext, { recursive: true });
    await daemon(B);
    const cut = path.join(tmp, 'coupe'); fs.copyFileSync(saved, cut); fs.truncateSync(cut, fs.statSync(saved).size - 5000);
    const bad = await call('POST', '/api/backups/upload', undefined, cut); assert.ok(bad.full && bad.imported);
    await call('POST', `/api/backups/${bad.file}/restore`, { mode: 'replace' });
    const j1 = await job(); assert.strictEqual(j1.state, 'error'); assert.match(j1.error, /incomplet/);
    assert.ok(!fs.existsSync(path.join(B, '.restauration')) && !fs.existsSync(path.join(B, 'apps', 'site')));
    await call('DELETE', `/api/backups/${bad.file}`);
    // archive piégée : un lien vers l'extérieur, puis un fichier écrit « à travers » lui
    const { Writer } = require('../src/archive'); const { info } = { info: { droidnode: 'backup', format: 2, version: '9', createdAt: new Date().toISOString(), arch: process.arch, home: [A], size: 1, apps: {} } };
    const evil = async (steps) => {
      const f = path.join(tmp, 'piege'); const w = new Writer(f); await w.data('stackdroid.json', Buffer.from(JSON.stringify(info))); await steps(w);
      await w.data('fin.json', Buffer.from(JSON.stringify({ entries: w.entries, databases: [] }))); await w.end();
      const up = await call('POST', '/api/backups/upload', undefined, f); await call('POST', `/api/backups/${up.file}/restore`, { mode: 'replace' });
      const j = await job(); await call('DELETE', `/api/backups/${up.file}`); assert.strictEqual(j.state, 'error'); assert.match(j.error, /invalide/);
    };
    await evil(async (w) => { await w.head('droidnode/l', { type: '2', link: tmp }); await w.data('droidnode/l/pirate', Buffer.from('x')); });
    await evil(async (w) => { await w.data('droidnode/../../pirate', Buffer.from('x')); });
    await evil(async (w) => { await w.data('droidnode/apps/a', Buffer.from('x')); await w.data('ailleurs/a', Buffer.from('x')); });
    await assert.rejects(call('POST', '/api/backups/upload', undefined, path.join(__dirname, 'smoke.js')), /pas une sauvegarde/);
    assert.ok(!fs.existsSync(path.join(tmp, 'pirate')) && !fs.existsSync(path.join(tmp, 'telephone', 'pirate')));
    console.log('✔ fichier coupé, piégé ou d\'un autre format : refusé, rien ne change');

    // ---------- restauration sur un autre appareil, qui avait déjà une app ----------
    put(path.join(tmp, 'ancienne', 'server.js'), 'setInterval(()=>{},1e3)');
    await call('POST', '/api/apps', { name: 'ancienne', dir: path.join(tmp, 'ancienne'), script: 'node server.js', start: false });
    const up = await call('POST', '/api/backups/upload', undefined, saved);
    const pv = await call('GET', `/api/backups/${up.file}`);
    assert.ok(pv.full && pv.compatible && pv.apps.length === 3 && pv.apps.every((a) => !a.exists));
    const old = (await call('GET', '/api/info')).pid;
    await call('POST', `/api/backups/${up.file}/restore`, { mode: 'replace', clone: true });
    await wait(async () => (await call('GET', '/api/info')).pid !== old, 90000, 'redémarrage');
    const done = await wait(async () => { const r = await call('GET', '/api/backups'); return r.restored && !(r.job && r.job.state === 'running') && r; });
    assert.deepStrictEqual(done.restored.warnings, []); assert.ok(done.previous);
    assert.deepStrictEqual((await call('GET', '/api/apps')).map((a) => a.name).sort(), ['boite', 'externe', 'site']);
    await wait(() => get(APP).then((x) => x === 'site construite'), 20000, 'app restaurée en marche');
    assert.deepStrictEqual(tree(path.join(B, 'apps', 'boite'), B), ref.box, 'conteneur identique (système, volumes, droits, dates, liens)');
    const s2 = tree(path.join(B, 'apps', 'site'), B); for (const k of Object.keys(ref.site)) if (!/^\/(vif|compteur)|^$/.test(k)) assert.strictEqual(s2[k], ref.site[k], k);
    assert.deepStrictEqual(tree(ext, A), ref.ext, 'dossier du téléphone remis à sa place');
    assert.deepStrictEqual(tree(path.join(B, 'toolchains'), B), ref.tools); assert.deepStrictEqual(tree(`${B}-perso`, B), ref.perso);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(B, 'settings.json'))).perso, 'réglage'); assert.strictEqual(fs.readFileSync(path.join(B, 'stacks', 'pile', 'conf', 'a.txt'), 'utf8'), 'conf');
    const conf = JSON.parse(fs.readFileSync(path.join(B, 'apps.json'))); assert.strictEqual(conf.site.dir, path.join(B, 'apps', 'site')); assert.strictEqual(conf.site.secrets.CLE, 'secret');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(B, 'tunnels.json'))).tunnels.site.enabled, false, 'ancien appareil encore en service : tunnels éteints');
    assert.ok(!fs.existsSync(path.join(B, 'uploads', 'x')) && fs.existsSync(path.join(B, 'backups', up.file)));
    if (pg) { assert.strictEqual(await sql('SELECT count(*), sum(length(s)), current_user FROM t'), '20000|12800000|site_app'); await sql('INSERT INTO t VALUES (0)'); }
    console.log(`✔ restauration sur un autre appareil : tout est identique${pg ? ', base PostgreSQL comprise' : ' (PostgreSQL non testé)'}`);

    // ---------- ajouter seulement ce qui manque ----------
    await call('DELETE', '/api/apps/site?files=1'); await call('DELETE', '/api/stacks/pile?files=1').catch(() => {});
    await wait(async () => (await call('GET', '/api/apps')).every((a) => a.name === 'externe'), 20000, 'apps supprimées');
    fs.rmSync(path.join(B, 'stacks', 'pile'), { recursive: true, force: true }); fs.rmSync(path.join(B, 'apps', 'boite'), { recursive: true, force: true });
    await call('POST', `/api/backups/${up.file}/restore`, { mode: 'missing' });
    const j2 = await job(); assert.strictEqual(j2.state, 'done', j2.error); assert.deepStrictEqual(j2.result.warnings, []); assert.deepStrictEqual(j2.result.apps.sort(), ['boite', 'site']);
    await wait(() => get(APP).then((x) => x === 'site construite'), 20000, 'app ajoutée en marche');
    assert.deepStrictEqual(tree(path.join(B, 'apps', 'boite'), B), ref.box);
    assert.ok((await call('GET', '/api/stacks')).some((x) => x.name === 'pile')); assert.ok(fs.existsSync(path.join(B, 'stacks', 'pile', 'conf', 'a.txt')));
    if (pg) assert.strictEqual(await sql('SELECT count(*) FROM t'), '20000');
    await call('POST', `/api/backups/${up.file}/restore`, { mode: 'missing' }); assert.match((await job()).error, /déjà là/);
    console.log('✔ apps absentes ajoutées avec leurs données, sans toucher aux autres');

    // ---------- retour en arrière ----------
    const pid = (await call('GET', '/api/info')).pid;
    await call('POST', '/api/backups/previous'); await wait(async () => (await call('GET', '/api/info')).pid !== pid, 60000, 'redémarrage');
    const back = await wait(async () => { const r = await call('GET', '/api/backups'); return r.restored && r.restored.rollback && r; });
    assert.deepStrictEqual((await call('GET', '/api/apps')).map((a) => a.name), ['ancienne']); assert.ok(back.previous);
    await call('DELETE', '/api/backups/previous?files=1'); assert.ok(!fs.existsSync(path.join(B, '.avant-restauration')));
    console.log('✔ retour à l\'état d\'avant la restauration');

    // ---------- coupure au milieu de l'échange des dossiers ----------
    await halt();
    const C = path.join(tmp, 'coupure'); const W = path.join(C, '.restauration');
    put(path.join(W, 'old', 'droidnode', 'apps.json'), '{"vieux":1}'); put(path.join(C, 'reste.txt'), 'vieux'); put(path.join(W, 'old', 'droidnode', 'logs', 'a.log'), 'vrai'); put(path.join(C, 'logs', '_stdout.log'), 'recréé'); put(path.join(W, 'new', 'droidnode', 'logs', 'b.log'), 'neuf'); put(path.join(W, 'new', 'droidnode', 'apps.json'), '{}'); put(path.join(W, 'new', 'droidnode', 'neuf.txt'), 'neuf');
    put(path.join(W, 'new', 'droidnode', 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));
    put(path.join(W, 'etat.json'), JSON.stringify({ phase: 'out', warnings: [], databases: [], apps: 0 }));
    await daemon(C); await wait(async () => (await call('GET', '/api/backups')).restored);
    assert.ok(fs.existsSync(path.join(C, 'neuf.txt')) && !fs.existsSync(path.join(C, 'reste.txt')));
    assert.strictEqual(fs.readFileSync(path.join(C, '.avant-restauration', 'droidnode', 'apps.json'), 'utf8'), '{"vieux":1}'); assert.ok(fs.existsSync(path.join(C, '.avant-restauration', 'droidnode', 'reste.txt')));
    assert.ok(fs.existsSync(path.join(C, 'logs', 'b.log')) && fs.existsSync(path.join(C, '.avant-restauration', 'droidnode', 'logs', 'a.log')), 'journal recréé entre-temps : pas un obstacle');
    console.log('✔ coupure pendant l\'échange : reprise au démarrage suivant');
    await halt();

    // ---------- envoi en ligne au fil de l'eau ----------
    process.env.DROIDNODE_HOME = path.join(tmp, 'nuage'); const cloud = require('../src/cloud'); fs.mkdirSync(process.env.DROIDNODE_HOME);
    const store = {};
    const dav = http.createServer((q, r) => { const l = []; q.on('data', (d) => l.push(d)); q.on('end', () => {
      if (q.method === 'PUT') { store[q.url] = Buffer.concat(l); assert.strictEqual(Number(q.headers['content-length']), store[q.url].length); r.writeHead(201); r.end(); } else if (q.method === 'GET' && store[q.url]) r.end(store[q.url]); else { r.writeHead(q.method === 'GET' ? 404 : 201); r.end(); }
    }); }).listen(0, '127.0.0.1');
    await new Promise((r) => dav.once('listening', r)); const url = `http://127.0.0.1:${dav.address().port}`; const name = 'complete-x.dnbackup'; const dl = path.join(tmp, 'recu');
    const sum = (f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
    for (const c of [{ type: 'webdav', url: `${url}/dav`, passphrase: 'une phrase secrète' }, { type: 'webdav', url: `${url}/dav`, passphrase: '' }, { type: 's3', endpoint: url, bucket: 'seau', accessKey: 'a', secretKey: 'b', passphrase: 'une phrase secrète' }]) {
      cloud.update(c); const r = await cloud.put(name, saved); const sent = Object.values(store).pop();
      assert.strictEqual(r.size, sent.length); assert.strictEqual(sent.subarray(0, 6).toString() === 'SDENC2', !!c.passphrase);
      await cloud.getFile(name, dl); assert.strictEqual(sum(dl), sum(saved));
    }
    cloud.update({ passphrase: 'une autre phrase' }); await assert.rejects(cloud.getFile(name, dl), /Phrase secrète incorrecte/);
    dav.close();
    console.log('✔ envoi en ligne d\'une sauvegarde complète : chiffrée au fil de l\'eau, relue à l\'identique');
    assert.strictEqual(zlib.gunzipSync(fs.readFileSync(saved)).toString('latin1', 257, 262), 'ustar');
  } catch (e) {
    console.error('✖', e.stack || e.message); process.exitCode = 1;
    for (const h of [A, B]) try { console.error(fs.readFileSync(path.join(h, 'logs', '_daemon.log'), 'utf8').split('\n').slice(-25).join('\n')); } catch (_) { /* rien */ }
  } finally {
    await halt().catch(() => {});
    spawn('chmod', ['-R', 'u+rwX', tmp], { stdio: 'ignore' }).on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
  }
})();
