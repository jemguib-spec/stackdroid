'use strict';
// Dépôts imparfaits : StackDroid doit quand même installer et lancer l'app.
// - projet rangé dans un sous-dossier (package.json dans web/)
// - serveur qui écoute sur « localhost » (peut n'ouvrir que ::1) : joignable sur 127.0.0.1
// - pas de script start : npm run preview, sinon site construit servi par StackDroid
// - Vite qui ignore PORT : il écoute quand même sur le port donné
// - build qui réussit mais ne rend pas la main, ou laisse un processus qui garde sa sortie ouverte
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-robust-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
process.env.DROIDNODE_VERIFY_MS = '500';
process.env.DROIDNODE_EXEC_IDLE_MS = '1500';
fs.mkdirSync(process.env.DROIDNODE_HOME);
const { Manager } = require('../src/manager');

const get = (port, p = '/') => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p }, (r) => {
  let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res({ status: r.statusCode, body: b }));
}).on('error', rej));
const wait = async (fn, ms = 10000) => { const t = Date.now(); for (;;) { try { return await fn(); } catch (e) { if (Date.now() - t > ms) throw e; await new Promise((r) => setTimeout(r, 200)); } } };
const write = (dir, files) => { for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); } };

(async () => {
  const m = new Manager();
  try {
    // 1. sous-dossier + écoute sur « localhost »
    const a = path.join(tmp, 'a');
    write(a, {
      'README.md': '# app\n',
      'web/package.json': JSON.stringify({ name: 'web', scripts: { start: 'node server.js' } }),
      'web/server.js': "require('http').createServer((q, r) => r.end('sous-dossier')).listen(process.env.PORT, 'localhost', () => console.log('prêt'));\n",
    });
    await m.add({ name: 'sub', dir: a, port: 18601, start: true });
    assert.strictEqual(m.apps.sub.root, 'web');
    assert.strictEqual((await wait(() => get(18601))).body, 'sous-dossier');
    await m.stop('sub');
    console.log('✔ projet dans un sous-dossier, serveur sur « localhost » joignable en 127.0.0.1');

    // 2. pas de start, mais un preview
    const b = path.join(tmp, 'b');
    write(b, {
      'package.json': JSON.stringify({ name: 'b', scripts: { preview: 'node p.js' } }),
      'p.js': "require('http').createServer((q, r) => r.end('preview')).listen(process.env.PORT);\n",
    });
    await m.add({ name: 'prev', dir: b, port: 18602, start: true });
    assert.strictEqual(m.apps.prev.script, 'npm run preview');
    assert.strictEqual((await wait(() => get(18602))).body, 'preview');
    await m.stop('prev');
    console.log('✔ pas de script start : npm run preview');

    // 3. site construit sans serveur : servi par StackDroid (y compris les routes d'une app monopage)
    const c = path.join(tmp, 'c');
    write(c, {
      'package.json': JSON.stringify({ name: 'c', scripts: { build: "node -e \"require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.html','<title>Site</title>construit')\"" } }),
    });
    await m.add({ name: 'site', dir: c, port: 18603, start: true });
    assert.match((await wait(() => get(18603))).body, /construit/);
    assert.match((await get(18603, '/admin/42')).body, /construit/, 'route monopage');
    assert.strictEqual((await get(18603, '/absent.js')).status, 404);
    await m.stop('site');
    console.log('✔ site construit sans script start : servi depuis dist/');

    // 4. « vite » qui ignore PORT (faux binaire node_modules/vite/bin/vite.js écoutant sur 5173)
    const d = path.join(tmp, 'd');
    write(d, {
      'package.json': JSON.stringify({ name: 'd', scripts: { start: 'node node_modules/vite/bin/vite.js preview' } }),
      'node_modules/vite/bin/vite.js': "require('http').createServer((q, r) => r.end('vite')).listen(4173, 'localhost');\n",
    });
    await m.add({ name: 'vite', dir: d, port: 18604, start: true, install: false });
    assert.strictEqual((await wait(() => get(18604))).body, 'vite');
    await m.stop('vite');
    console.log('✔ Vite écoute sur le PORT donné par StackDroid');

    // 5. build qui réussit puis ne rend jamais la main (vite 8 + plugin qui garde un handle ouvert) :
    //    l'installation se termine, l'app démarre seule, la fiche ne reste pas « installation… »
    const e = path.join(tmp, 'e');
    write(e, {
      'package.json': JSON.stringify({ name: 'e', scripts: { build: 'node build.js', start: 'node serve.js' } }),
      'build.js': "require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.html','hecate');console.log('✓ built in 470ms');setInterval(()=>{},1000);\n",
      'serve.js': "require('http').createServer((q, r) => r.end(require('fs').readFileSync('dist/index.html'))).listen(process.env.PORT);\n",
    });
    const t0 = Date.now();
    await m.add({ name: 'hang', dir: e, port: 18605, start: true });
    assert.ok(Date.now() - t0 < 15000, 'installation terminée sans attendre indéfiniment');
    assert.strictEqual(m.runtime('hang').busy, null, 'plus « installation… »');
    assert.ok(!m.apps.hang.installError);
    assert.strictEqual((await wait(() => get(18605))).body, 'hecate');
    assert.match(m.readLogs('hang'), /ne rendait pas la main/);
    await m.stop('hang');
    console.log('✔ build réussi qui ne rend pas la main : installation terminée, app démarrée seule');

    // 6. build qui laisse un processus en arrière-plan gardant sa sortie ouverte : pas d'attente
    const f = path.join(tmp, 'f');
    write(f, {
      'package.json': JSON.stringify({ name: 'f', scripts: { build: 'node b.js', start: 'node s.js' } }),
      'b.js': "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'inherit', detached: false }).unref(); console.log('fini');\n",
      's.js': "require('http').createServer((q, r) => r.end('ok')).listen(process.env.PORT);\n",
    });
    const t1 = Date.now();
    await m.add({ name: 'linger', dir: f, port: 18606, start: true });
    assert.ok(Date.now() - t1 < 10000, `installation bloquée par le processus restant (${Date.now() - t1} ms)`);
    assert.strictEqual((await wait(() => get(18606))).body, 'ok');
    await m.stop('linger');
    console.log('✔ processus laissé par le build : arrêté, installation terminée');

    // 7. un build qui échoue reste un échec
    const g = path.join(tmp, 'g');
    write(g, { 'package.json': JSON.stringify({ name: 'g', scripts: { build: 'node -e "process.exit(2)"', start: 'node -e 1' } }) });
    await assert.rejects(m.add({ name: 'fail', dir: g, start: true }), /code 2/);
    assert.strictEqual(m.runtime('fail').busy, null);
    console.log('✔ build en échec : erreur claire, fiche libérée');
  } finally {
    for (const n of Object.keys(m.apps)) await m.stop(n).catch(() => {});
    try { execFileSync('rm', ['-rf', tmp]); } catch (_) { /* ignore */ }
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
