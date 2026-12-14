'use strict';
// Test de bout en bout : crée un dépôt Git local contenant un mini serveur,
// l'ajoute via la CLI, le démarre, le met à jour par un commit, puis nettoie.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const gitserver = require('./gitserver');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-test-'));
const env = { ...process.env, DROIDNODE_HOME: path.join(tmp, 'home'), NO_COLOR: '1' };
fs.mkdirSync(env.DROIDNODE_HOME);
fs.writeFileSync(path.join(env.DROIDNODE_HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18090, token: 'testtoken' }));
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const { execFile } = require('child_process');
// asynchrone : le serveur Git de test tourne dans ce même processus
const dn = (...a) => new Promise((resolve, reject) => execFile(process.execPath, [CLI, ...a], { env, encoding: 'utf8' },
  (err, out, errOut) => (err ? reject(new Error(`${a.join(' ')} : ${errOut || err.message}`)) : resolve(out))));
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const get = (port) => new Promise((res, rej) => http.get(`http://127.0.0.1:${port}/`, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(b)); }).on('error', rej));
// 30 s : sur une machine chargée (runner auto-hébergé), npm install + redémarrage peut dépasser 8 s
const wait = async (fn, ms = 30000) => { const t = Date.now(); for (;;) { try { return await fn(); } catch (e) { if (Date.now() - t > ms) throw e; await new Promise((r) => setTimeout(r, 200)); } } };

const src = path.join(tmp, 'src');
fs.mkdirSync(src);
const srv = (v) => `require('http').createServer((q,r)=>r.end('${v}')).listen(process.env.PORT);\n`;
fs.writeFileSync(path.join(src, 'server.js'), srv('v1'));
fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'demo', scripts: { start: 'node server.js' } }));
sh(src, 'init', '-q', '-b', 'main'); sh(src, 'add', '.'); sh(src, 'commit', '-qm', 'v1');
const repoRoot = path.join(tmp, 'srv'); fs.mkdirSync(repoRoot);
sh(src, 'remote', 'add', 'origin', gitserver.publish(repoRoot, 'demo', src));

(async () => {
  const server = await gitserver.start(repoRoot);
  try {
    console.log(await dn('add', 'demo', server.url('demo'), '--port', '18091', '--start'));
    assert.strictEqual(await wait(() => get(18091)), 'v1');
    console.log(await dn('ls'));

    fs.writeFileSync(path.join(src, 'server.js'), srv('v2'));
    sh(src, 'commit', '-qam', 'v2'); sh(src, 'push', '-q', 'origin', 'main');
    assert.match(await dn('check', 'demo'), /1 nouveau/);
    console.log(await dn('update', 'demo'));
    assert.strictEqual(await wait(async () => { const b = await get(18091); if (b !== 'v2') throw new Error(b); return b; }), 'v2');
    console.log(await dn('git', 'demo'));

    sh(src, 'checkout', '-qb', 'dev');
    fs.writeFileSync(path.join(src, 'server.js'), srv('dev'));
    sh(src, 'commit', '-qam', 'dev'); sh(src, 'push', '-q', 'origin', 'dev');
    console.log(await dn('checkout', 'demo', 'dev'));
    assert.strictEqual(await wait(async () => { const b = await get(18091); if (b !== 'dev') throw new Error(b); return b; }), 'dev');

    // crash -> redémarrage auto
    const pid = JSON.parse(execFileSync('curl', ['-s', '-H', 'Authorization: Bearer testtoken', 'http://127.0.0.1:18090/api/apps/demo'], { encoding: 'utf8' })).pid;
    process.kill(-pid, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(await wait(() => get(18091)), 'dev');

    // token en paramètre d'URL : refusé hors des flux en direct (EventSource), accepté pour eux
    const status = (p, h) => new Promise((res) => {
      const r = http.get({ host: '127.0.0.1', port: 18090, path: p, headers: h || {} }, (x) => { r.destroy(); res(x.statusCode); });
      r.on('error', () => res(-1));
    });
    assert.strictEqual(await status('/api/apps?token=testtoken'), 401);
    assert.strictEqual(await status('/api/apps', { Authorization: 'Bearer testtoken' }), 200);
    assert.strictEqual(await status('/api/stream?token=testtoken'), 200);
    console.log('✔ token en paramètre d\'URL : refusé hors flux, accepté pour les flux (EventSource)');

    console.log(await dn('stop', 'demo'));
    await assert.rejects(get(18091));
    console.log(await dn('logs', 'demo', '-n', '8'));
    console.log(await dn('rm', 'demo', '--files'));
    console.log('✔ tous les tests passent');
  } finally {
    server.close();
    try { await dn('daemon', 'stop'); } catch (_) { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
