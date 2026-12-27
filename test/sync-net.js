'use strict';
// Synchronisation « Wi-Fi seulement », plusieurs apps d'un coup, app qui n'est que sur l'autre appareil.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-syncnet-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log(`✔ ${m}`);
const until = async (what, fn, ms = 25000) => { const t = Date.now(); let last; for (;;) { try { const v = await fn(); if (v) return v; last = JSON.stringify(v); } catch (e) { last = e.message; } if (Date.now() - t > ms) throw new Error(`Délai dépassé : ${what} (${last})`); await sleep(100); } };

function device(name, port) {
  const home = path.join(tmp, name); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ host: '127.0.0.1', port, token: `tok-${name}` }));
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ deviceName: name }));
  const d = {
    name, home, link: `http://127.0.0.1:${port}/#token=tok-${name}`,
    api: async (method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Authorization: `Bearer tok-${name}` }, body: body && JSON.stringify(body) });
      const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error), { data: j }); return j;
    },
    net: (type) => fs.writeFileSync(path.join(home, 'net.json'), JSON.stringify({ type })),
    app: (n) => d.api('GET', `/api/apps/${n}`),
    state: async (n) => (await d.app(n)).sync.state,
    start: (n, body) => d.api('POST', `/api/apps/${n}/start`, body),
    read: (n, f = 'v') => { try { return fs.readFileSync(path.join(home, 'apps', n, f), 'utf8'); } catch (_) { return null; } },
    write: (n, v) => fs.writeFileSync(path.join(home, 'apps', n, 'v'), v),
    async add(n, v, port2) {
      const dir = path.join(home, 'apps', n); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: n, scripts: { start: 'node s.js' } }));
      fs.writeFileSync(path.join(dir, 's.js'), "require('http').createServer((q, r) => r.end('ok')).listen(process.env.PORT)"); fs.writeFileSync(path.join(dir, 'v'), v);
      await d.api('POST', '/api/apps', { name: n, dir, port: port2 });
    },
  };
  d.p = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, DROIDNODE_HOME: home, DROIDNODE_SYNC_MS: '300', DROIDNODE_LINK_CHECK_MS: '1500', DROIDNODE_PG_PORT: String(port + 7), DROIDNODE_HOOKS_PORT: String(port + 8) }, stdio: 'ignore' });
  return d;
}

(async () => {
  const T = device('Tablette', 18860); const P = device('Telephone', 18870);
  try {
    for (const d of [T, P]) await until(d.name, () => d.api('GET', '/api/info'));
    await T.add('un', '1', 18881); await T.add('deux', 'tablette', 18882); await P.add('deux', 'telephone', 18883); await P.add('trois', '3', 18884);
    const dev = await T.api('POST', '/api/devices', { link: P.link });
    await assert.rejects(T.api('POST', '/api/sync/pull', { key: 'app:trois', device: dev.id }), /que dans un sens/);
    await P.api('POST', '/api/devices', { link: T.link });

    // ---------- tout d'un coup ----------
    await Promise.all([T.api('POST', '/api/sync', { key: 'app:un', device: dev.id }), T.api('POST', '/api/sync', { key: 'app:deux', device: dev.id, from: 'peer' }), T.api('POST', '/api/sync/pull', { key: 'app:trois', device: dev.id })]);
    await until('tout à jour', async () => { for (const n of ['un', 'deux', 'trois']) for (const d of [T, P]) if (await d.state(n) !== 'ok') return false; return true; });
    assert.strictEqual(P.read('un'), '1'); assert.strictEqual(T.read('deux'), 'telephone'); assert.strictEqual(T.read('trois'), '3');
    const kept = (await T.app('deux')).sync.kept; assert.strictEqual(kept.length, 1);
    const listed = (await T.api('GET', '/api/devices')).devices[0].apps; assert.deepStrictEqual(listed.map((a) => a.sync).sort(), ['app:deux', 'app:trois', 'app:un']);
    ok('plusieurs apps d’un coup : envoyées, reçues, et données de l’autre gardées au choix (les nôtres mises de côté)');

    // ---------- celui qui répond passe sur le réseau mobile ----------
    await P.api('PATCH', '/api/apps/un', { port: 18885 });
    await assert.rejects(P.api('PUT', '/api/sync', { network: 'x' }), /invalide/);
    P.net('mobile'); await sleep(700); assert.strictEqual(await P.state('un'), 'ok'); // réglage d'origine : le mobile est permis
    assert.strictEqual((await P.api('PUT', '/api/sync', { network: 'wifi' })).paused, true);
    await until('pause des deux côtés', async () => await P.state('un') === 'paused' && await T.state('un') === 'paused');
    T.write('un', '2'); await sleep(1500); assert.strictEqual(P.read('un'), '1');
    await T.start('un'); // toujours à nous : rien à demander
    const e = await P.start('un').then(() => null, (x) => x); assert.ok(e); assert.strictEqual(e.data.code, 'METERED'); assert.strictEqual(e.data.stale, true); assert.strictEqual(e.data.peer, 'Tablette');
    assert.strictEqual((await P.app('un')).status, 'stopped'); assert.strictEqual((await T.app('un')).status, 'running');
    await P.start('un', { network: 'once' });
    await until('passée au téléphone', async () => (await P.app('un')).status === 'running' && (await T.app('un')).status === 'stopped'); assert.strictEqual(P.read('un'), '2');
    P.write('un', '3'); await until('de nouveau en pause', async () => await P.state('un') === 'paused'); await sleep(1200); assert.strictEqual(T.read('un'), '2');
    P.net('wifi'); await until('reprise en Wi-Fi', () => T.read('un') === '3', 8000);
    ok('Wi-Fi seulement : rien ne passe en mobile, sauf « cette fois » ; reprise immédiate au retour du Wi-Fi');

    // ---------- celui qui pilote passe sur le réseau mobile ----------
    await P.api('POST', '/api/apps/un/stop'); await until('ok', async () => await T.state('un') === 'ok');
    await T.api('PUT', '/api/sync', { network: 'wifi' }); T.net('mobile'); await until('pause', async () => await T.state('un') === 'paused');
    const e2 = await T.start('un').then(() => null, (x) => x); assert.ok(e2); assert.strictEqual(e2.data.code, 'METERED');
    await sleep(1500); const e3 = await P.start('trois').then(() => 'démarrée', (x) => x.data.code || x.message); assert.strictEqual(e3, 'démarrée'); // déjà à lui
    await T.start('un', { network: 'stale' }); await until('ouverte sur la dernière copie', async () => (await T.app('un')).status === 'running');
    T.net('none'); await until('plus en pause', async () => await T.state('un') !== 'paused');
    T.net('wifi'); await until('tout reprend', async () => await T.state('un') === 'ok' && await P.state('un') === 'ok'); assert.strictEqual((await P.app('un')).sync.holder, 'peer');
    ok('appareil qui envoie en mobile : même choix, et dernière copie ouverte si on le demande');
    console.log('\nSynchronisation et réseau : tous les tests passent.');
  } catch (e) {
    for (const d of [T, P]) { try { console.error(`--- ${d.name}\n${fs.readFileSync(path.join(d.home, 'logs', '_daemon.log'), 'utf8').slice(-3000)}`); console.error(JSON.stringify((await d.app('un')).sync)); } catch (_) { /* arrêté */ } }
    throw e;
  } finally {
    await Promise.all([T, P].map((d) => new Promise((r) => { if (d.p.exitCode !== null) return r(); d.p.once('exit', r); d.p.kill('SIGTERM'); setTimeout(() => d.p.kill('SIGKILL'), 8000).unref(); })));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((e) => { console.error('✖', e); process.exit(1); });
