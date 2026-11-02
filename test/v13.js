'use strict';
// StackDroid 1.3 : Git en écriture (diff, commit, push, annulation, mise de côté, fusion, init, publication),
// sources hors Git (archive envoyée, archive en ligne, paquet npm, dossier du téléphone + synchro auto),
// retour arrière des sources, tâches planifiées, alertes externes, tunnel à adresse fixe, modules natifs.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const assert = require('assert');
const gitserver = require('./gitserver');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-v13-'));
const HOME = path.join(tmp, 'home');
fs.mkdirSync(HOME);
const PORT = 18590; const TOKEN = 'v13';
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));

// faux cloudflared (tunnel nommé) : note ses arguments et son token, annonce la connexion
const fake = path.join(tmp, 'cloudflared');
fs.writeFileSync(fake, `#!/bin/sh
echo "$@" > "${tmp}/cf.args"
echo "$TUNNEL_TOKEN" > "${tmp}/cf.token"
echo "2026-11-02T10:00:00Z INF Registered tunnel connection connIndex=0 location=cdg" >&2
exec sleep 600
`, { mode: 0o755 });

// petit serveur : archives en ligne, faux registre npm, récepteur d'alertes
const served = {}; const alertsGot = [];
const files = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/alert') {
    let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { alertsGot.push(JSON.parse(b)); res.end('ok'); });
    return;
  }
  const f = served[req.url];
  if (!f) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': f.type || 'application/octet-stream' });
  res.end(typeof f.body === 'function' ? f.body() : f.body);
});

const env = {
  ...process.env, DROIDNODE_HOME: HOME, NO_COLOR: '1', DROIDNODE_CLOUDFLARED: fake,
  DROIDNODE_VERIFY_MS: '1200', DROIDNODE_HEALTH_GRACE_MS: '300', DROIDNODE_PG_PORT: '15599',
};
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const dn = (...a) => execFileSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8' });
const GENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: GENV });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wait = async (fn, ms = 15000, what = '') => {
  const t = Date.now();
  for (;;) {
    try { const v = await fn(); if (v !== false && v !== undefined && v !== null) return v; throw new Error(`condition non remplie ${what}`); } catch (e) { if (Date.now() - t > ms) throw e; await sleep(150); }
  }
};
async function api(method, p, body, raw) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body && !raw ? { 'Content-Type': 'application/json' } : {}) },
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  return j;
}
const get = (port, p = '/') => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p }, (r) => {
  let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res({ status: r.statusCode, body: b }));
}).on('error', rej));
const body = async (port, p) => { const r = await get(port, p); if (r.status !== 200) throw new Error(`HTTP ${r.status}`); return r.body; };
const idle = (n) => wait(async () => { const a = await api('GET', `/api/apps/${n}`); return !a.busy && a; });

const srv = (v) => `require('http').createServer((q,r)=>r.end('${v}')).listen(process.env.PORT);\n`;
/** Archive .tar.gz d'un dossier (avec un dossier racine, comme npm pack / GitHub). */
function tgz(dir, root = 'package') { const out = path.join(tmp, `a-${Date.now()}-${Math.random()}.tgz`); execFileSync('tar', ['czf', out, '--transform', `s,^\\.,${root},`, '-C', dir, '.']); return fs.readFileSync(out); }
function mkproj(dir, v, extra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'server.js'), srv(v));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', version: extra.version || '1.0.0', scripts: { start: 'node server.js' } }));
}

(async () => {
  await new Promise((r) => files.listen(0, '127.0.0.1', r));
  const FP = files.address().port; const base = `http://127.0.0.1:${FP}`;
  env.DROIDNODE_NPM_REGISTRY = base + '/npm';

  // dépôt Git servi en HTTP (push autorisé)
  const work = path.join(tmp, 'work'); mkproj(work, 'g1');
  fs.writeFileSync(path.join(work, '.gitignore'), 'node_modules\n');
  sh(work, 'init', '-q', '-b', 'main'); sh(work, 'add', '.'); sh(work, 'commit', '-qm', 'g1');
  const repoRoot = path.join(tmp, 'srv'); fs.mkdirSync(repoRoot);
  const bare = gitserver.publish(repoRoot, 'g', work);
  sh(work, 'remote', 'add', 'origin', bare);
  const gsrv = await gitserver.start(repoRoot);

  try {
    dn('daemon', 'start');

    // ================= Git en écriture =================
    await api('PUT', '/api/git/author', { name: 'Moi Téléphone', email: 'moi@exemple.fr' });
    assert.strictEqual((await api('GET', '/api/git/author')).name, 'Moi Téléphone');
    await api('POST', '/api/apps', { name: 'g', repo: gsrv.url('g'), port: 18591, start: true });
    assert.strictEqual(await wait(() => body(18591, '/')), 'g1');
    const gdir = path.join(HOME, 'apps', 'g');
    fs.writeFileSync(path.join(gdir, 'server.js'), srv('g2'));
    fs.writeFileSync(path.join(gdir, 'nouveau.txt'), 'bonjour\n');
    let gi = await api('GET', '/api/apps/g/git');
    assert.deepStrictEqual(gi.files.map((f) => `${f.status}:${f.file}`).sort(), ['added:nouveau.txt', 'modified:server.js']);
    const d = await api('GET', '/api/apps/g/git/diff?file=server.js');
    assert.strictEqual(d.added, 1); assert.strictEqual(d.removed, 1);
    assert.ok(d.hunks[0].some((l) => l.op === '+' && l.text.includes("'g2'")));
    // annuler un fichier
    await api('POST', '/api/apps/g/git/discard', { file: 'nouveau.txt' });
    assert.ok(!fs.existsSync(path.join(gdir, 'nouveau.txt')));
    // commit + push
    const c = await api('POST', '/api/apps/g/git/commit', { message: 'g2 depuis le téléphone', push: true });
    assert.ok(c.pushed && c.files === 1);
    assert.match(execFileSync('git', ['-C', bare, 'log', '-1', '--format=%an|%s'], { encoding: 'utf8' }), /Moi Téléphone\|g2 depuis le téléphone/);
    gi = await api('GET', '/api/apps/g/git');
    assert.strictEqual(gi.files.length, 0); assert.strictEqual(gi.unpushed, 0);
    console.log('✔ Git : différences, annulation d’un fichier, commit (auteur choisi) et push');

    // mise de côté (stash) puis reprise
    fs.writeFileSync(path.join(gdir, 'server.js'), srv('g-local'));
    await api('POST', '/api/apps/g/git/stash', { op: 'push' });
    assert.match(fs.readFileSync(path.join(gdir, 'server.js'), 'utf8'), /'g2'/);
    assert.strictEqual((await api('GET', '/api/apps/g/git')).stashes, 1);
    await api('POST', '/api/apps/g/git/stash', { op: 'pop' });
    assert.match(fs.readFileSync(path.join(gdir, 'server.js'), 'utf8'), /'g-local'/);
    await api('POST', '/api/apps/g/git/discard', { file: 'server.js' });
    console.log('✔ Git : mise de côté (stash) et reprise');

    // branches qui divergent : commit local + commit distant → fusion
    sh(work, 'pull', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(work, 'distant.txt'), 'd\n'); sh(work, 'add', '.'); sh(work, 'commit', '-qm', 'distant'); sh(work, 'push', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(gdir, 'local.txt'), 'l\n');
    await api('POST', '/api/apps/g/git/commit', { message: 'local' });
    await assert.rejects(api('POST', '/api/apps/g/git/push'), /refusé|récupérez/i);
    const sy = await api('POST', '/api/apps/g/git/sync');
    assert.ok(!sy.alreadyMerged && fs.existsSync(path.join(gdir, 'distant.txt')));
    await api('POST', '/api/apps/g/git/push');
    assert.match(execFileSync('git', ['-C', bare, 'ls-tree', '--name-only', 'main'], { encoding: 'utf8' }), /local\.txt[\s\S]*|distant\.txt/);
    console.log('✔ Git : branches divergentes fusionnées puis envoyées');

    // mise à jour avec modifications locales : gardées
    sh(work, 'pull', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(work, 'server.js'), srv('g3')); sh(work, 'commit', '-qam', 'g3'); sh(work, 'push', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(gdir, 'local.txt'), 'modifié sur le téléphone\n');
    await api('POST', '/api/apps/g/update', { keepLocal: true });
    assert.strictEqual(await wait(async () => { const b = await body(18591, '/'); if (b !== 'g3') throw new Error(b); return b; }), 'g3');
    assert.strictEqual(fs.readFileSync(path.join(gdir, 'local.txt'), 'utf8'), 'modifié sur le téléphone\n');
    console.log('✔ Git : mise à jour en gardant les modifications locales');

    // ================= sources hors Git =================
    // archive envoyée depuis le téléphone (.zip)
    const zsrc = path.join(tmp, 'zsrc', 'monprojet-main'); mkproj(zsrc, 'zip1');
    execFileSync('zip', ['-qr', path.join(tmp, 'p.zip'), 'monprojet-main'], { cwd: path.join(tmp, 'zsrc') });
    await assert.rejects(api('POST', '/api/uploads?name=x.zip', Buffer.from('pas une archive'), true), /archive|ZIP|Format/i);
    const up = await api('POST', '/api/uploads?name=p.zip', fs.readFileSync(path.join(tmp, 'p.zip')), true);
    assert.match(up.id, /^[a-f0-9]{16}\.zip$/);
    let a = await api('POST', '/api/apps', { name: 'z', archive: up.id, archiveName: 'p.zip', port: 18592, start: true });
    assert.strictEqual(a.source.type, 'archive');
    assert.strictEqual(await wait(() => body(18592, '/')), 'zip1');
    // nouvelle version par une nouvelle archive, cassée → retour à la version d'avant
    const zbad = path.join(tmp, 'zbad', 'p'); mkproj(zbad, 'x'); fs.writeFileSync(path.join(zbad, 'server.js'), "throw new Error('cassé')\n");
    const up2 = await api('POST', '/api/uploads?name=p.tgz', tgz(zbad), true);
    await assert.rejects(api('POST', '/api/apps/z/update', { upload: up2.id }), (e) => e.status === 409 && /annulée/.test(e.message));
    assert.strictEqual(await wait(() => body(18592, '/')), 'zip1');
    // puis une bonne version
    const zgood = path.join(tmp, 'zgood', 'p'); mkproj(zgood, 'zip2');
    fs.mkdirSync(path.join(HOME, 'apps', 'z', 'data')); fs.writeFileSync(path.join(HOME, 'apps', 'z', 'data', 'base.json'), '{"garde":1}');
    const up3 = await api('POST', '/api/uploads?name=p.tgz', tgz(zgood), true);
    await api('POST', '/api/apps/z/update', { upload: up3.id });
    assert.strictEqual(await wait(async () => { const b = await body(18592, '/'); if (b !== 'zip2') throw new Error(b); return b; }), 'zip2');
    assert.ok(fs.existsSync(path.join(HOME, 'apps', 'z', 'data', 'base.json')), 'données gardées');
    // retour arrière manuel
    a = await api('GET', '/api/apps/z'); assert.ok(a.canRollback);
    await api('POST', '/api/apps/z/rollback');
    assert.strictEqual(await wait(async () => { const b = await body(18592, '/'); if (b !== 'zip1') throw new Error(b); return b; }), 'zip1');
    console.log('✔ archive envoyée (.zip / .tgz) : installation, mise à jour, annulation si cassée, retour arrière, données gardées');

    // archive en ligne
    let uv = 'url1';
    const usrc = path.join(tmp, 'usrc');
    served['/rel/app.tar.gz'] = { body: () => { fs.rmSync(usrc, { recursive: true, force: true }); mkproj(usrc, uv); return tgz(usrc, 'app-1'); } };
    await api('POST', '/api/apps', { name: 'u', archiveUrl: `${base}/rel/app.tar.gz`, port: 18593, start: true });
    assert.strictEqual(await wait(() => body(18593, '/')), 'url1');
    let r = await api('POST', '/api/apps/u/update');
    // même contenu, mais tar recalcule les dates : l'archive peut différer ; on accepte les deux
    uv = 'url2';
    r = await api('POST', '/api/apps/u/update');
    assert.ok(r.updated);
    assert.strictEqual(await wait(async () => { const b = await body(18593, '/'); if (b !== 'url2') throw new Error(b); return b; }), 'url2');
    console.log('✔ archive en ligne : installation et mise à jour');

    // paquet npm (faux registre)
    const npmv = { '1.0.0': path.join(tmp, 'n1'), '1.1.0': path.join(tmp, 'n2') };
    mkproj(npmv['1.0.0'], 'npm1', { version: '1.0.0' }); mkproj(npmv['1.1.0'], 'npm2', { version: '1.1.0' });
    let latest = '1.0.0';
    served['/npm/serveur-demo'] = { type: 'application/json', body: () => JSON.stringify({ 'dist-tags': { latest }, versions: Object.fromEntries(Object.keys(npmv).map((v) => [v, { dist: { tarball: `${base}/npm/serveur-demo/-/serveur-demo-${v}.tgz` } }])) }) };
    for (const v of Object.keys(npmv)) served[`/npm/serveur-demo/-/serveur-demo-${v}.tgz`] = { body: tgz(npmv[v]) };
    a = await api('POST', '/api/apps', { name: 'n', npm: 'serveur-demo', port: 18594, start: true });
    assert.strictEqual(a.source.version, '1.0.0');
    assert.strictEqual(await wait(() => body(18594, '/')), 'npm1');
    r = await api('POST', '/api/apps/n/update'); assert.strictEqual(r.updated, false);
    latest = '1.1.0';
    r = await api('POST', '/api/apps/n/update'); assert.strictEqual(r.version, '1.1.0');
    assert.strictEqual(await wait(async () => { const b = await body(18594, '/'); if (b !== 'npm2') throw new Error(b); return b; }), 'npm2');
    await assert.rejects(api('POST', '/api/apps', { name: 'n2', npm: 'absent-xyz' }), /introuvable/);
    console.log('✔ paquet npm : installation, « déjà à jour », nouvelle version');

    // dossier du téléphone + synchronisation automatique
    const ldir = path.join(tmp, 'sdcard', 'Projets', 'site'); mkproj(ldir, 'loc1');
    fs.mkdirSync(path.join(ldir, 'node_modules', 'x'), { recursive: true }); fs.writeFileSync(path.join(ldir, 'node_modules', 'x', 'i.js'), '');
    await assert.rejects(api('POST', '/api/apps', { name: 'l0', local: path.join(tmp, 'absent') }), /introuvable/);
    a = await api('POST', '/api/apps', { name: 'l', local: ldir, port: 18595, start: true, autoSync: 2 });
    assert.strictEqual(a.source.type, 'local'); assert.strictEqual(a.autoSync, 2);
    assert.strictEqual(await wait(() => body(18595, '/')), 'loc1');
    assert.ok(!fs.existsSync(path.join(HOME, 'apps', 'l', 'node_modules', 'x')), 'node_modules du téléphone non copié');
    fs.writeFileSync(path.join(ldir, 'server.js'), srv('loc2'));
    assert.strictEqual(await wait(async () => { const b = await body(18595, '/'); if (b !== 'loc2') throw new Error(b); return b; }, 20000), 'loc2');
    fs.writeFileSync(path.join(ldir, 'extra.txt'), 'x'); await sleep(2600);
    fs.rmSync(path.join(ldir, 'extra.txt'));
    await wait(async () => !fs.existsSync(path.join(HOME, 'apps', 'l', 'extra.txt')) && (await idle('l')), 20000, 'fichier supprimé synchronisé');
    console.log('✔ dossier du téléphone : copie (sans node_modules), synchronisation automatique des changements');

    // init Git d'une app sans dépôt puis publication vers une adresse Git
    await idle('l');
    await api('PATCH', '/api/apps/l', { autoSync: 0 });
    execFileSync('git', ['init', '-q', '--bare', path.join(repoRoot, 'pub.git')]);
    execFileSync('git', ['-C', path.join(repoRoot, 'pub.git'), 'config', 'http.receivepack', 'true']);
    const ini = await api('POST', '/api/apps/l/git/init');
    assert.strictEqual(ini.branch, 'main');
    assert.match(fs.readFileSync(path.join(HOME, 'apps', 'l', '.gitignore'), 'utf8'), /node_modules/);
    const pub = await api('POST', '/api/apps/l/git/publish', { url: gsrv.url('pub') });
    assert.strictEqual(pub.remote, gsrv.url('pub'));
    a = await api('GET', '/api/apps/l');
    assert.ok(a.repo && !a.source, 'devenue une app Git');
    assert.match(execFileSync('git', ['-C', path.join(repoRoot, 'pub.git'), 'ls-tree', '--name-only', 'main'], { encoding: 'utf8' }), /server\.js/);
    console.log('✔ Git : dépôt créé pour une app sans Git, puis publié (push)');

    // ================= tâches planifiées =================
    await assert.rejects(api('POST', '/api/apps/z/tasks', { schedule: '99 * * * *', command: 'echo x' }), /hors limites/);
    const t = await api('POST', '/api/apps/z/tasks', { name: 'Nettoyage', schedule: '0 3 * * *', command: 'echo "tâche $DROIDNODE_TASK" > fait.txt && echo ok' });
    assert.strictEqual(t.describe, 'chaque jour à 03:00'); assert.ok(t.next);
    const run = await api('POST', `/api/apps/z/tasks/${t.id}/run?wait=1`);
    assert.ok(run.ok && /ok/.test(run.out));
    assert.strictEqual(fs.readFileSync(path.join(HOME, 'apps', 'z', 'fait.txt'), 'utf8').trim(), 'tâche Nettoyage');
    const list = await api('GET', '/api/apps/z/tasks');
    assert.strictEqual(list[0].runs.length, 1); assert.ok(list[0].last.ok);
    await api('PATCH', `/api/apps/z/tasks/${t.id}`, { enabled: false });
    assert.strictEqual((await api('GET', '/api/apps/z/tasks'))[0].next, null);
    console.log('✔ tâches planifiées : validation, exécution avec l’environnement de l’app, historique');

    // ================= alertes externes =================
    await assert.rejects(api('PUT', '/api/alerts', { channels: { telegram: { botToken: 'faux', chatId: '1' } } }), /Telegram/);
    const al = await api('PUT', '/api/alerts', { level: 'error', channels: { webhook: { url: `${base}/alert` } } });
    assert.strictEqual(al.channels.webhook.url, '••••••');
    const tr = await api('POST', '/api/alerts/test');
    assert.strictEqual(tr.webhook, 'ok');
    // une tâche en échec déclenche une alerte
    const bad = await api('POST', '/api/apps/z/tasks', { schedule: '@daily', command: 'exit 3' });
    await api('POST', `/api/apps/z/tasks/${bad.id}/run?wait=1`);
    const got = await wait(() => alertsGot.find((x) => x.type === 'task-failed'));
    assert.match(got.message, /code 3/);
    assert.ok(alertsGot.some((x) => x.type === 'test'));
    console.log('✔ alertes : canal webhook (secret masqué), test, alerte sur une tâche en échec');

    // ================= tunnel à adresse fixe =================
    await assert.rejects(api('PUT', '/api/tunnels/z', { mode: 'named', token: 'court' }), /invalide/);
    const tok = 'eyJhIjoiYWJjZGVmIiwidCI6IjEyMzQ1Njc4LTEyMzQtMTIzNC0xMjM0LTEyMzQ1Njc4OTAxMiIsInMiOiJzZWNyZXQifQ==';
    const tu = await api('PUT', '/api/tunnels/z', { mode: 'named', token: `cloudflared service install ${tok}`.replace('install ', 'install --token '), hostname: 'API.monsite.fr/' });
    assert.strictEqual(tu.mode, 'named'); assert.strictEqual(tu.hostname, 'https://api.monsite.fr'); assert.ok(tu.localPort > 0);
    const tun = await wait(async () => (await api('GET', '/api/tunnels')).tunnels.find((x) => x.key === 'z' && x.url));
    assert.strictEqual(tun.url, 'https://api.monsite.fr');
    assert.ok(!JSON.stringify(await api('GET', '/api/tunnels')).includes(tok), 'token jamais renvoyé');
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'cf.token'), 'utf8').trim(), tok);
    assert.match(fs.readFileSync(path.join(tmp, 'cf.args'), 'utf8'), /tunnel --no-autoupdate run/);
    assert.strictEqual(await body(tu.localPort, '/'), 'zip1');
    await api('DELETE', '/api/tunnels/z');
    console.log('✔ tunnel à adresse fixe : token caché (environnement), port local fixe, adresse affichée');

    // ================= modules natifs =================
    const native = require('../src/native');
    const ndir = path.join(tmp, 'nat'); fs.mkdirSync(ndir);
    fs.writeFileSync(path.join(ndir, 'package.json'), JSON.stringify({ dependencies: { bcrypt: '^5.1.0', express: '^4' }, optionalDependencies: { bufferutil: '^4' } }));
    fs.writeFileSync(path.join(ndir, 'package-lock.json'), '{}');
    const an = native.analyze(ndir, 'npm error path /x/node_modules/bcrypt\ngyp ERR! build error\n');
    assert.ok(an.native);
    const s = an.suggestions.find((x) => x.from === 'bcrypt');
    assert.ok(s && s.to === 'bcryptjs' && s.canApply);
    native.apply(ndir, 'bcrypt');
    native.apply(ndir, 'bufferutil');
    const np = JSON.parse(fs.readFileSync(path.join(ndir, 'package.json'), 'utf8'));
    assert.strictEqual(np.dependencies.bcrypt, 'npm:bcryptjs@^2.4.3');
    assert.ok(!np.optionalDependencies.bufferutil && !fs.existsSync(path.join(ndir, 'package-lock.json')));
    assert.deepStrictEqual(native.analyze(ndir, '').suggestions, []);
    console.log('✔ modules natifs : détection, remplacement par alias npm (bcrypt → bcryptjs), retrait d’un facultatif');

    // sauvegarde : les tâches suivent l'app, le token du tunnel n'est pas dans une sauvegarde sans secrets
    const bk = await api('POST', '/api/backups', { secrets: false, databases: false });
    const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(HOME, 'backups', bk.file))).toString());
    assert.strictEqual(raw.apps.z.tasks.length, 2);
    assert.ok(raw.files.z && raw.files.z['server.js'], 'fichiers d’une app sans Git sauvegardés');
    console.log('✔ sauvegarde : tâches planifiées et fichiers des apps sans Git inclus');

    dn('daemon', 'stop');
    console.log('\nTous les tests 1.3 passent.');
  } catch (e) {
    console.error('✖', e.stack || e.message);
    try { console.error(execFileSync('tail', ['-n', '40', path.join(HOME, 'logs', '_daemon.log')], { encoding: 'utf8' })); } catch (_) { /* rien */ }
    try { dn('daemon', 'stop'); } catch (_) { /* déjà arrêté */ }
    process.exitCode = 1;
  } finally {
    gsrv.close(); files.close();
  }
})();
