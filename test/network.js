'use strict';
// Partage réseau : une app écoutant seulement sur 127.0.0.1 doit devenir joignable via l'IP du réseau local.
// Vérifie aussi le journal du démon.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { isPrivate, addresses } = require('../src/network');

for (const ip of ['192.168.1.4', '10.0.0.2', '172.20.1.1', '::ffff:192.168.0.9', '100.101.1.1', '127.0.0.1']) assert.ok(isPrivate(ip), ip);
for (const ip of ['8.8.8.8', '172.32.0.1', '::ffff:1.1.1.1', '100.200.0.1']) assert.ok(!isPrivate(ip), ip);
console.log('✔ filtre réseau local');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-net-'));
const env = { ...process.env, DROIDNODE_HOME: path.join(tmp, 'home') };
fs.mkdirSync(env.DROIDNODE_HOME);
fs.writeFileSync(path.join(env.DROIDNODE_HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18190, token: 't' }));
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const dn = (...a) => execFileSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8' });
const get = (host, port) => new Promise((res, rej) => http.get({ host, port, path: '/' }, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res(b)); }).on('error', rej));
const api = (p) => JSON.parse(execFileSync('curl', ['-s', '-H', 'Authorization: Bearer t', `http://127.0.0.1:18190${p}`], { encoding: 'utf8' }));
const wait = async (fn, ms = 8000) => { const t = Date.now(); for (;;) { try { return await fn(); } catch (e) { if (Date.now() - t > ms) throw e; await new Promise((r) => setTimeout(r, 200)); } } };

const app = path.join(tmp, 'app'); fs.mkdirSync(app);
fs.writeFileSync(path.join(app, 'server.js'), "require('http').createServer((q,r)=>r.end('local-only')).listen(process.env.PORT,'127.0.0.1');\n");

(async () => {
  try {
    const lan = addresses()[0];
    assert.ok(lan, 'une adresse réseau est nécessaire pour ce test');
    dn('add', 'web', app, '--port', '18191', '--no-install', '--start');
    assert.strictEqual(await wait(() => get('127.0.0.1', 18191)), 'local-only');
    await assert.rejects(get(lan.ip, 18191)); // l'app n'écoute pas sur le réseau
    const priv = isPrivate(lan.ip);
    if (!priv) {
      // IP non privée (ex. conteneur) : la protection « réseau local » doit refuser, --public doit accepter
      dn('share', 'web', '--port', '18192');
      await assert.rejects(get(lan.ip, 18192));
      console.log('✔ connexion hors réseau local refusée');
      dn('unshare', 'web');
    }
    console.log(dn('share', 'web', '--port', '18192', ...(priv ? [] : ['--public'])));
    assert.strictEqual(await wait(() => get(lan.ip, 18192)), 'local-only');
    console.log(`✔ joignable via ${lan.ip}:18192`);
    const n = api('/api/network');
    assert.strictEqual(n.shares[0].total, 1);
    assert.ok(n.shares[0].bytesOut > 0);
    console.log(dn('net'));

    console.log(dn('share', 'meteo', '--to', `127.0.0.1:18191`, '--port', '18193', ...(priv ? [] : ['--public'])));
    assert.strictEqual(await wait(() => get(lan.ip, 18193)), 'local-only');
    console.log('✔ relais vers hôte:port');

    console.log(dn('unshare', 'web'));
    await assert.rejects(get(lan.ip, 18192));
    dn('stop', 'web');
    await assert.rejects(get(lan.ip, 18193)); // cible arrêtée : connexion fermée proprement
    // l'app peut finir de s'arrêter juste après : on réessaie jusqu'à voir le refus de connexion journalisé
    const refused = () => /cible 127\.0\.0\.1:18191 injoignable/.test(api('/api/daemon/logs?level=info').lines.join('\n'));
    for (let i = 0; i < 25 && !refused(); i++) { await get(lan.ip, 18193).catch(() => {}); await new Promise((r) => setTimeout(r, 200)); }

    const j = api('/api/daemon/logs?level=info').lines.join('\n');
    assert.match(j, /\[démon\] v.* démarré/);
    assert.match(j, /\[web\] Démarrage/);
    assert.match(j, /\[réseau\] web : en écoute sur 0\.0\.0\.0:18192/);
    assert.match(j, /cible 127\.0\.0\.1:18191 injoignable/);
    assert.ok(!/DEBUG/.test(j), 'filtre de niveau');
    assert.match(api('/api/daemon/logs').lines.join('\n'), /DEBUG \[api\] POST \/api\/network\/shares/);
    console.log(dn('daemon', 'logs', '-n', '6'));
    console.log('✔ tests réseau et journal OK');
  } catch (e) { console.error(e); process.exitCode = 1; } finally {
    try { dn('daemon', 'stop'); } catch (_) { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
