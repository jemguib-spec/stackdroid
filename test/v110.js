'use strict';
// StackDroid 1.10 : robustesse du démon (liste des apps abîmée, lancement impossible, redémarrage
// raté, accents coupés, sous-dossier du projet, page sans token, gros fichiers, sauvegarde complète).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-v110-'));
const PORT = 18690; const TOKEN = 'v110';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait(fn, ms = 10000, what = 'condition') {
  const t = Date.now(); let last;
  while (Date.now() - t < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(100); }
  throw new Error(`Délai dépassé : ${what} (${last instanceof Error ? last.message : JSON.stringify(last)})`);
}
function call(method, p, body, headers = { Authorization: `Bearer ${TOKEN}` }) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { ...headers, ...(data ? { 'Content-Length': data.length } : {}) } }, (res) => {
      let d = ''; res.setEncoding('utf8'); res.on('data', (c) => { d += c; }); res.on('end', () => { let j = d; try { j = JSON.parse(d); } catch (_) { /* texte */ } resolve({ status: res.statusCode, body: j }); });
    });
    r.on('error', reject); r.setTimeout(20000, () => r.destroy(new Error('pas de réponse')));
    r.end(data);
  });
}
async function api(method, p, body) { const r = await call(method, p, body); if (r.status >= 400) throw Object.assign(new Error(r.body.error || r.status), { status: r.status }); return r.body; }

let child = null;
async function daemon(home) {
  fs.mkdirSync(home, { recursive: true });
  if (!fs.existsSync(path.join(home, 'config.json'))) fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, DROIDNODE_HOME: home, DROIDNODE_STATS_MS: '500' }, stdio: 'ignore' });
  await wait(() => call('GET', '/api/info').then((r) => r.status === 200), 15000, 'démon prêt');
}
async function halt() { if (!child) return; const c = child; child = null; await new Promise((r) => { c.once('exit', r); c.kill('SIGTERM'); setTimeout(() => c.kill('SIGKILL'), 12000).unref(); }); }
const project = (name, files) => { const d = path.join(tmp, 'projets', name); for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t); } return d; };
const logs = async (n) => (await api('GET', `/api/apps/${n}/logs?lines=400`)).logs;

(async () => {
  const HOME = path.join(tmp, 'home');
  try {
    // ---------- tâches : prochaine exécution ----------
    const { next } = require('../src/scheduler');
    const from = new Date(2026, 11, 22, 10, 7, 30);
    assert.strictEqual(+next('*/15 * * * *', from), +new Date(2026, 11, 22, 10, 15));
    assert.strictEqual(+next('0 3 * * *', from), +new Date(2026, 11, 23, 3, 0));
    assert.strictEqual(+next('30 9 1 1 *', from), +new Date(2027, 0, 1, 9, 30));
    assert.strictEqual(+next('0 0 29 2 *', from), +new Date(2028, 1, 29));
    assert.strictEqual(+next('0 12 13 * 5', from), +new Date(2026, 11, 25, 12, 0), 'jour du mois OU jour de semaine');
    const t0 = Date.now(); assert.strictEqual(next('0 0 31 2 *', from), null); assert.ok(Date.now() - t0 < 200);
    console.log('✔ prochaine exécution des tâches : exacte et immédiate, même pour un planning rare');

    await daemon(HOME);

    // ---------- page ouverte sans token ----------
    for (let i = 0; i < 25; i++) assert.strictEqual((await call('GET', '/api/apps', undefined, {})).status, 401);
    assert.strictEqual((await call('GET', '/api/apps')).status, 200, 'le bon token marche tout de suite après');
    const via = { 'X-Forwarded-For': '203.0.113.9' };
    for (let i = 0; i < 10; i++) await call('GET', '/api/apps', undefined, { ...via, Authorization: 'Bearer faux' });
    assert.strictEqual((await call('GET', '/api/apps', undefined, { ...via, Authorization: `Bearer ${TOKEN}` })).status, 429, 'les essais de tokens restent bloqués');
    console.log('✔ page sans token : jamais bloquée ; essais de tokens toujours bloqués');

    // ---------- adresse invalide, gros fichier ----------
    const raw = await new Promise((res, rej) => { const s = require('net').connect(PORT, '127.0.0.1', () => s.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')); let d = ''; s.on('data', (c) => { d += c; }); s.on('end', () => res(d)); s.on('error', rej); s.setTimeout(5000, () => { s.destroy(); rej(new Error('sans réponse')); }); });
    assert.match(raw, /^HTTP\/1\.1 4\d\d/);
    const dir = project('accents', {
      'package.json': '{"name":"accents"}',
      // « é » coupé en deux écritures
      'app.js': "const b=Buffer.from('caf\\u00e9\\n');process.stdout.write(b.subarray(0,4));setTimeout(()=>process.stdout.write(b.subarray(4)),200);setInterval(()=>{},1000);",
    });
    await api('POST', '/api/apps', { name: 'accents', dir, script: 'node app.js', start: true });
    await wait(async () => /café/.test(await logs('accents')), 8000, 'accent entier dans les logs');
    assert.ok(!(await logs('accents')).includes('\ufffd'));
    console.log('✔ logs : un accent coupé entre deux paquets reste entier');
    const big = 'é'.repeat(900_000);
    const w = await call('PUT', '/api/apps/accents/files?path=gros.txt', { content: big });
    assert.strictEqual(w.status, 200, JSON.stringify(w.body)); assert.strictEqual(fs.readFileSync(path.join(dir, 'gros.txt'), 'utf8').length, big.length);
    assert.strictEqual((await call('PUT', '/api/apps/accents/files?path=x', { content: 'a'.repeat(13 * 1024 * 1024) })).status, 413);
    console.log('✔ fichier de 1,8 Mo enregistré ; requête démesurée refusée clairement (413)');

    // ---------- sous-dossier du projet ----------
    const sub = project('mono', { 'README.md': 'x', 'web/package.json': '{"name":"web"}', 'web/app.js': 'setInterval(()=>{},1000)' });
    await api('POST', '/api/apps', { name: 'mono', dir: sub, root: 'web', script: 'node app.js', start: false });
    assert.strictEqual((await api('GET', '/api/apps/mono')).root, 'web');
    const task = await api('POST', '/api/apps/mono/tasks', { name: 'Où', schedule: '@daily', command: 'pwd; ls app.js' });
    const run = await api('POST', `/api/apps/mono/tasks/${task.id}/run?wait=1`);
    assert.ok(run.ok, JSON.stringify(run)); assert.match(run.out, /mono\/web/);
    console.log('✔ tâche planifiée lancée dans le dossier du projet, pas à la racine du dépôt');

    // ---------- lancement impossible ----------
    fs.renameSync(path.join(sub, 'web'), path.join(sub, 'autre'));
    await assert.rejects(api('POST', '/api/apps/mono/start'), /Dossier du projet introuvable : web/);
    assert.strictEqual((await api('GET', '/api/apps/mono')).status, 'stopped');
    fs.renameSync(path.join(sub, 'autre'), path.join(sub, 'web'));
    // plantage, puis redémarrage impossible : « plantée », pas « redémarrage… » pour toujours
    await api('PATCH', '/api/apps/mono', { script: 'sleep 1; exit 1', autorestart: true });
    await api('POST', '/api/apps/mono/start');
    fs.renameSync(path.join(sub, 'web'), path.join(sub, 'autre'));
    await wait(async () => (await api('GET', '/api/apps/mono')).status === 'crashed', 8000, 'app signalée plantée');
    fs.renameSync(path.join(sub, 'autre'), path.join(sub, 'web'));
    console.log('✔ dossier manquant ou redémarrage raté : état juste et message clair');

    // ---------- sauvegarde complète ----------
    fs.mkdirSync(path.join(HOME, 'apps', 'copie'), { recursive: true });
    await api('POST', '/api/apps', { name: 'copie', template: (await api('GET', '/api/templates'))[0].id, start: false, install: false });
    await api('POST', '/api/apps/copie/tasks', { name: 'Nuit', schedule: '0 3 * * *', command: 'echo ok' });
    await api('PATCH', '/api/apps/copie', { power: { minBattery: 20 }, secrets: { CLE: 'abc' } });
    const bk = await api('POST', '/api/backups', { databases: false });
    await api('DELETE', '/api/apps/copie?files=1');
    await api('POST', `/api/backups/${bk.file}/restore`, {});
    const back = await wait(async () => { const a = await api('GET', '/api/apps/copie'); return !a.busy && a.tasks === 1 && a; }, 60000, 'app restaurée avec ses tâches');
    assert.strictEqual(back.power.minBattery, 20); assert.ok('CLE' in back.secrets);
    console.log('✔ restauration : tâches planifiées, batterie et secrets retrouvés');

    // ---------- liste des apps abîmée ----------
    const names = (await api('GET', '/api/apps')).map((a) => a.name);
    await halt();
    await daemon(HOME); await halt(); // copie saine faite au démarrage
    fs.writeFileSync(path.join(HOME, 'apps.json'), '{"accents": {"name": "acc'); // écriture coupée net
    await daemon(HOME);
    assert.deepStrictEqual((await api('GET', '/api/apps')).map((a) => a.name), names);
    assert.ok(fs.readdirSync(HOME).some((f) => f.startsWith('apps.json.abime-')), 'fichier abîmé gardé');
    console.log('✔ liste des apps abîmée : reprise de la dernière copie saine, rien de perdu');
    await halt();
    console.log('\nTous les tests 1.10 passent.');
  } catch (e) {
    console.error('✖', e.stack || e.message);
    try { console.error(fs.readFileSync(path.join(HOME, 'logs', '_daemon.log'), 'utf8').split('\n').slice(-30).join('\n')); } catch (_) { /* rien */ }
    process.exitCode = 1;
  } finally {
    await halt();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
