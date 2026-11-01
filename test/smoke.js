'use strict';
// Test de bout en bout : crée un dépôt Git local contenant un mini serveur,
// l'ajoute via la CLI, le démarre, le met à jour par un commit, puis nettoie.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-test-'));
const env = { ...process.env, DROIDNODE_HOME: path.join(tmp, 'home'), NO_COLOR: '1' };
fs.mkdirSync(env.DROIDNODE_HOME);
fs.writeFileSync(path.join(env.DROIDNODE_HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18090, token: 'testtoken' }));
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const dn = (...a) => execFileSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8' });
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const get = (port) => new Promise((res, rej) => http.get(`http://127.0.0.1:${port}/`, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(b)); }).on('error', rej));
const apiCall = (method, p, body) => new Promise((res, rej) => {
  const data = body ? JSON.stringify(body) : null;
  const req = http.request({ host: '127.0.0.1', port: 18090, path: p, method, headers: { Authorization: 'Bearer testtoken', ...(data ? { 'Content-Type': 'application/json' } : {}) } }, (r) => {
    let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => { const j = JSON.parse(b || '{}'); r.statusCode >= 400 ? rej(new Error(j.error)) : res(j); });
  });
  req.on('error', rej); if (data) req.write(data); req.end();
});
const wait = async (fn, ms = 8000) => { const t = Date.now(); for (;;) { try { return await fn(); } catch (e) { if (Date.now() - t > ms) throw e; await new Promise((r) => setTimeout(r, 200)); } } };

const src = path.join(tmp, 'src');
fs.mkdirSync(src);
const srv = (v) => `require('http').createServer((q,r)=>r.end('${v}')).listen(process.env.PORT);\n`;
fs.writeFileSync(path.join(src, 'server.js'), srv('v1'));
fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'demo', scripts: { start: 'node server.js', hello: 'echo hello-from-npm' } }));
sh(src, 'init', '-q', '-b', 'main'); sh(src, 'add', '.'); sh(src, 'commit', '-qm', 'v1');

// le script de l'interface doit être du JavaScript valide
{
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  new Function(html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'))); // lève une SyntaxError sinon
}

(async () => {
  try {
    console.log(dn('add', 'demo', 'file://' + src, '--port', '18091', '--start'));
    assert.strictEqual(await wait(() => get(18091)), 'v1');
    console.log(dn('ls'));

    // API de l'interface : scripts npm, réseau, système, config, Git global
    assert.deepStrictEqual(Object.keys((await apiCall('GET', '/api/apps/demo/scripts')).scripts), ['start', 'hello']);
    await apiCall('POST', '/api/apps/demo/run', { script: 'hello' });
    assert.match(dn('logs', 'demo', '-n', '20'), /hello-from-npm/);
    await assert.rejects(apiCall('POST', '/api/apps/demo/run', { script: 'nope; rm -rf /' }), /inconnu/);
    const net = await apiCall('GET', '/api/network');
    assert.ok(net.interfaces.some((i) => i.kind === 'loopback'));
    assert.ok(net.ports.list.some((p) => p.port === 18091 && p.app === 'demo') || !net.ports.available);
    const probe = await apiCall('POST', '/api/network/probe', { host: '127.0.0.1', port: 18091 });
    assert.strictEqual(probe.tcp.ok, true);
    const sysInfo = await apiCall('GET', '/api/system');
    assert.ok(sysInfo.memory.total > 0 && sysInfo.versions.node);
    const conf = await apiCall('GET', '/api/config');
    assert.strictEqual(conf.listening.port, 18090);
    await assert.rejects(apiCall('PATCH', '/api/config', { host: '8.8.8.8' }), /invalide/);
    assert.ok(Array.isArray((await apiCall('GET', '/api/git')).credentials));
    console.log('✔ API interface (npm run, réseau, système, config, git)');

    fs.writeFileSync(path.join(src, 'server.js'), srv('v2'));
    sh(src, 'commit', '-qam', 'v2');
    assert.match(dn('check', 'demo'), /1 nouveau/);
    console.log(dn('update', 'demo'));
    assert.strictEqual(await wait(async () => { const b = await get(18091); if (b !== 'v2') throw new Error(b); return b; }), 'v2');
    console.log(dn('git', 'demo'));

    sh(src, 'checkout', '-qb', 'dev');
    fs.writeFileSync(path.join(src, 'server.js'), srv('dev'));
    sh(src, 'commit', '-qam', 'dev');
    console.log(dn('checkout', 'demo', 'dev'));
    assert.strictEqual(await wait(async () => { const b = await get(18091); if (b !== 'dev') throw new Error(b); return b; }), 'dev');

    // crash -> redémarrage auto
    const pid = JSON.parse(execFileSync('curl', ['-s', '-H', 'Authorization: Bearer testtoken', 'http://127.0.0.1:18090/api/apps/demo'], { encoding: 'utf8' })).pid;
    process.kill(-pid, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(await wait(() => get(18091)), 'dev');

    console.log(dn('stop', 'demo'));
    await assert.rejects(get(18091));
    console.log(dn('logs', 'demo', '-n', '8'));
    console.log(dn('rm', 'demo', '--files'));
    console.log('✔ tous les tests passent');
  } finally {
    try { dn('daemon', 'stop'); } catch (_) { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
