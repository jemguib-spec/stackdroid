'use strict';
// Nouveautés : modèles, consommation CPU/mémoire, contrôle de santé, secrets et .env, retour arrière
// automatique et manuel, événements et flux en direct (SSE), mot de passe des partages, webhooks,
// tunnel Internet (faux cloudflared), sauvegarde et restauration (avec PostgreSQL s'il est installé).
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const gitserver = require('./gitserver');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-feat-'));
const HOME = path.join(tmp, 'home');
fs.mkdirSync(HOME);
const PORT = 18490; const TOKEN = 'feat';
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));

// faux cloudflared : annonce une adresse publique et note la cible locale qu'on lui a donnée
const fake = path.join(tmp, 'cloudflared');
fs.writeFileSync(fake, `#!/bin/sh
echo "$@" > "${tmp}/cloudflared.args"
echo "2026-11-01T10:00:00Z INF |  https://essai-droidnode-$$.trycloudflare.com  |" >&2
exec sleep 600
`, { mode: 0o755 });

const env = {
  ...process.env, DROIDNODE_HOME: HOME, NO_COLOR: '1', DROIDNODE_CLOUDFLARED: fake,
  DROIDNODE_VERIFY_MS: '1500', DROIDNODE_HEALTH_GRACE_MS: '300', DROIDNODE_STATS_MS: '400', DROIDNODE_PG_PORT: '15499',
};
const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const dn = (...a) => execFileSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8' });
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wait = async (fn, ms = 10000, what = '') => {
  const t = Date.now();
  for (;;) {
    try { const v = await fn(); if (v !== false && v !== undefined && v !== null) return v; throw new Error(`condition non remplie ${what}`); } catch (e) { if (Date.now() - t > ms) throw e; await sleep(150); }
  }
};
async function api(method, p, body, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  return j;
}
const get = (port, p = '/', headers = {}) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, headers }, (r) => {
  let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res({ status: r.statusCode, body: b, headers: r.headers }));
}).on('error', rej));
const body = async (port, p) => { const r = await get(port, p); if (r.status !== 200) throw new Error(`HTTP ${r.status}`); return r.body; };

// dépôt : un serveur dont la version 2 plante au démarrage
const src = path.join(tmp, 'src'); fs.mkdirSync(src);
const srv = (v, crash) => `${crash ? "throw new Error('version cassée');\n" : ''}require('http').createServer((q,r)=>{ if(q.url==='/health'){r.end('ok');return;} r.end('${v}:'+(process.env.API_KEY||'')+':'+(process.env.FROM_DOTENV||'')); }).listen(process.env.PORT);\n`;
fs.writeFileSync(path.join(src, 'server.js'), srv('v1'));
fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: 'web', scripts: { start: 'node server.js' } }));
fs.writeFileSync(path.join(src, '.gitignore'), '.env\n');
sh(src, 'init', '-q', '-b', 'main'); sh(src, 'add', '.'); sh(src, 'commit', '-qm', 'v1');
const repoRoot = path.join(tmp, 'srv'); fs.mkdirSync(repoRoot);
sh(src, 'remote', 'add', 'origin', gitserver.publish(repoRoot, 'web', src));
const push = (v, crash, msg) => { fs.writeFileSync(path.join(src, 'server.js'), srv(v, crash)); sh(src, 'commit', '-qam', msg || v); sh(src, 'push', '-q', 'origin', 'main'); };

(async () => {
  const gsrv = await gitserver.start(repoRoot);
  try {
    // ---------- modèles ----------
    dn('daemon', 'start');
    const templates = await api('GET', '/api/templates');
    assert.ok(templates.length >= 6, 'modèles');
    assert.deepStrictEqual(templates.slice(0, 2).map((t) => t.id), ['node-http', 'express-api']);
    const t = await api('POST', '/api/apps', { name: 'hello', template: 'node-http', port: 18491, start: true });
    assert.strictEqual(t.healthPath, '/health');
    assert.match(await wait(() => body(18491, '/')), /Ça marche/);
    assert.ok(fs.existsSync(path.join(HOME, 'apps', 'hello', '.gitignore')), '.gitignore du modèle');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(HOME, 'apps', 'hello', 'package.json'), 'utf8')).name, 'hello');
    console.log('✔ app créée depuis un modèle (sans dépôt Git)');

    // ---------- consommation ----------
    const st = await wait(async () => { const a = await api('GET', '/api/apps/hello'); return a.stats && a.stats.history.length >= 2 && a.stats; });
    assert.ok(st.rssMb > 5 && st.rssMb < 2000, `mémoire plausible (${st.rssMb} Mo)`);
    assert.ok(st.cpu >= 0 && st.procs >= 1);
    const info = await api('GET', '/api/info');
    assert.ok(info.system.cpus >= 1 && info.hooksPort > 0 && info.cloudflared === true);
    console.log(`✔ consommation relevée : ${st.cpu} % CPU, ${st.rssMb} Mo, ${st.procs} processus`);

    // ---------- événements + flux en direct ----------
    const { last } = await api('GET', '/api/events');
    const { key: SKEY } = await api('GET', '/api/stream-key');
    const sse = [];
    const req = http.get({ host: '127.0.0.1', port: PORT, path: `/api/stream?key=${SKEY}` }, (r) => { r.on('data', (c) => sse.push(c.toString())); });
    const logSse = [];
    const req2 = http.get({ host: '127.0.0.1', port: PORT, path: `/api/apps/hello/logs/stream?key=${SKEY}&lines=5` }, (r) => { r.on('data', (c) => logSse.push(c.toString())); });
    await sleep(300);

    // ---------- contrôle de santé : l'app ne répond plus → redémarrée ----------
    await api('PATCH', '/api/apps/hello', { healthPath: '/absent-mais-200', healthInterval: 5 });
    const h1 = await api('POST', '/api/apps/hello/health');
    assert.ok(h1.ok, 'réponse < 500 = en bonne santé');
    const pid1 = (await api('GET', '/api/apps/hello')).pid;
    // on fige le serveur (SIGSTOP) : le processus existe mais ne répond plus
    process.kill(-pid1, 'SIGSTOP'); // tout le groupe : sh → npm → node
    const ev = await wait(async () => (await api('GET', `/api/events?after=${last}`)).events.find((e) => e.type === 'health' && e.notify), 60000, 'santé');
    assert.match(ev.message, /ne répond plus/);
    try { process.kill(-pid1, 'SIGCONT'); } catch (_) { /* déjà tué par le redémarrage */ }
    await wait(async () => { const a = await api('GET', '/api/apps/hello'); return a.status === 'running' && a.pid !== pid1; });
    assert.match(await wait(() => body(18491, '/')), /Ça marche/);
    console.log('✔ contrôle de santé : app figée détectée, notifiée et redémarrée');
    assert.ok(sse.join('').includes('event: change'), 'flux : changements');
    assert.ok(sse.join('').includes('"type":"health"'), 'flux : événements');
    assert.ok(logSse.join('').includes('event: init') && logSse.join('').includes('Démarrage'), 'logs en direct');
    req.destroy(); req2.destroy();
    console.log('✔ flux en direct : états, événements et logs');

    // ---------- secrets et .env ----------
    await api('POST', '/api/apps', { name: 'web', repo: gsrv.url('web'), port: 18492, start: true, autoUpdate: 0 });
    fs.writeFileSync(path.join(HOME, 'apps', 'web', '.env'), 'FROM_DOTENV="depuis .env"\nAPI_KEY=ecrasee\n');
    let a = await api('PATCH', '/api/apps/web', { secrets: { API_KEY: 's3cr3t' } });
    assert.deepStrictEqual(a.secrets, { API_KEY: '••••••' });
    assert.deepStrictEqual(a.dotenv, ['FROM_DOTENV', 'API_KEY']);
    assert.ok(!JSON.stringify(await api('GET', '/api/apps')).includes('s3cr3t'), 'secret jamais renvoyé');
    await api('POST', '/api/apps/web/restart');
    assert.strictEqual(await wait(() => body(18492, '/')), 'v1:s3cr3t:depuis .env');
    a = await api('PATCH', '/api/apps/web', { secrets: { API_KEY: '••••••', AUTRE: 'x' } });
    assert.deepStrictEqual(Object.keys(a.secrets).sort(), ['API_KEY', 'AUTRE']);
    a = await api('PATCH', '/api/apps/web', { secrets: { AUTRE: null } });
    assert.deepStrictEqual(Object.keys(a.secrets), ['API_KEY']);
    console.log('✔ secrets masqués, .env du projet lu, secret prioritaire');

    // ---------- retour arrière automatique ----------
    push('v2', true, 'v2 cassée');
    const evBefore = (await api('GET', '/api/events')).last;
    await assert.rejects(api('POST', '/api/apps/web/update'), (e) => e.status === 409 && /annulée.*retour/.test(e.message));
    assert.strictEqual(await wait(() => body(18492, '/')), 'v1:s3cr3t:depuis .env');
    a = await api('GET', '/api/apps/web');
    assert.strictEqual(a.status, 'running');
    assert.ok(a.lastUpdate.rolledBack && a.badCommit, 'commit fautif noté');
    const evs = (await api('GET', `/api/events?after=${evBefore}`)).events;
    assert.ok(evs.some((e) => e.type === 'rollback' && e.notify), 'notification de retour arrière');
    assert.ok(fs.readFileSync(path.join(HOME, 'apps', 'web', 'server.js'), 'utf8').includes("'v1:'"), 'fichiers revenus en v1');
    console.log('✔ mise à jour cassée : retour automatique à la version d’avant');

    // ---------- webhook (serveur non GitHub : adresse + secret) ----------
    const wh = await api('POST', '/api/apps/web/webhook');
    assert.ok(wh.enabled && wh.secret && /^https:\/\/essai-droidnode-\d+\.trycloudflare\.com\/hooks\/update\/web$/.test(wh.url), JSON.stringify(wh));
    assert.ok(!wh.github);
    const hp = info.hooksPort;
    const post = (p, data, headers) => new Promise((res, rej) => {
      const rq = http.request({ host: '127.0.0.1', port: hp, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res({ status: r.statusCode, body: b })); });
      rq.on('error', rej); rq.end(data);
    });
    assert.strictEqual((await post('/hooks/update/web', '{}', { 'X-Gitlab-Token': 'mauvais' })).status, 401);
    assert.strictEqual((await post('/hooks/update/web', '{}', {})).status, 401);
    // le commit fautif est toujours le dernier : la mise à jour (automatique) l'ignore
    const r0 = await post('/hooks/update/web', JSON.stringify({ ref: 'refs/heads/main' }), { 'X-Gitlab-Token': wh.secret, 'X-Gitlab-Event': 'Push Hook' });
    assert.strictEqual(r0.status, 202);
    await wait(async () => /ignorée : [0-9a-f]{7} a déjà échoué/.test((await api('GET', '/api/apps/web/logs?lines=60')).logs), 8000, 'commit fautif ignoré').catch(async () => {
      const l = await api('GET', '/api/apps/web/logs?lines=40'); throw new Error(`commit fautif non ignoré :\n${l.logs}`);
    });
    // nouveau commit correct + signature GitHub : mise à jour instantanée
    push('v3', false, 'v3 réparée');
    const payload = JSON.stringify({ ref: 'refs/heads/main' });
    const sig = 'sha256=' + crypto.createHmac('sha256', wh.secret).update(payload).digest('hex');
    assert.strictEqual((await post('/hooks/update/web', JSON.stringify({ ref: 'refs/heads/autre' }), { 'X-Hub-Signature-256': 'sha256=' + crypto.createHmac('sha256', wh.secret).update(JSON.stringify({ ref: 'refs/heads/autre' })).digest('hex') })).status, 202);
    assert.strictEqual((await post('/hooks/update/web', payload, { 'X-Hub-Signature-256': sig, 'X-GitHub-Event': 'push' })).status, 202);
    assert.strictEqual(await wait(async () => { const b = await body(18492, '/'); if (!b.startsWith('v3')) throw new Error(b); return b; }, 20000), 'v3:s3cr3t:depuis .env');
    a = await wait(async () => { const x = await api('GET', '/api/apps/web'); return !x.busy && x; });
    assert.ok(a.lastUpdate.ok && !a.badCommit && a.canRollback, 'mise à jour notée');
    console.log('✔ webhook : signature vérifiée, autre branche ignorée, commit fautif ignoré, mise à jour instantanée');

    // ---------- retour arrière manuel (et retour à la version récente) ----------
    let rb = await api('POST', '/api/apps/web/rollback');
    assert.strictEqual(rb.subject, 'v1');
    assert.strictEqual(await wait(async () => { const b = await body(18492, '/'); if (!b.startsWith('v1')) throw new Error(b); return b; }), 'v1:s3cr3t:depuis .env');
    rb = await api('POST', '/api/apps/web/rollback');
    assert.strictEqual(rb.subject, 'v3 réparée');
    assert.match(await wait(async () => { const b = await body(18492, '/'); if (!b.startsWith('v3')) throw new Error(b); return b; }), /^v3/);
    console.log('✔ retour arrière manuel, puis retour à la version récente');

    // ---------- tunnel Internet (faux cloudflared) avec mot de passe ----------
    const tu = await wait(async () => { const x = (await api('PUT', '/api/tunnels/web', { password: 'secret!' })); return x; });
    const tun = await wait(async () => (await api('GET', '/api/tunnels')).tunnels.find((x) => x.key === 'web' && x.url));
    assert.ok(tu.protected && /trycloudflare\.com$/.test(tun.url));
    const relayPort = Number(fs.readFileSync(path.join(tmp, 'cloudflared.args'), 'utf8').match(/127\.0\.0\.1:(\d+)/)[1]);
    assert.strictEqual((await get(relayPort, '/')).status, 401);
    const basic = (pw) => ({ Authorization: 'Basic ' + Buffer.from(`moi:${pw}`).toString('base64') });
    assert.strictEqual((await get(relayPort, '/', basic('faux'))).status, 401);
    const ok = await get(relayPort, '/', basic('secret!'));
    assert.strictEqual(ok.status, 200); assert.match(ok.body, /^v3/);
    assert.ok((await api('GET', '/api/apps/web')).webhook.enabled);
    await api('DELETE', '/api/tunnels/web');
    console.log('✔ tunnel Internet : adresse publique détectée, mot de passe exigé');

    // ---------- mot de passe d'un partage Wi-Fi ----------
    const share = await api('POST', '/api/network/shares', { app: 'web', port: 18493, password: 'wifi-pass', lanOnly: false });
    assert.ok(share.protected && !('auth' in share));
    const net = await api('GET', '/api/network');
    assert.ok(!JSON.stringify(net).includes('"hash"'), 'empreinte jamais renvoyée');
    const den = await get(18493, '/');
    assert.strictEqual(den.status, 401); assert.match(den.headers['www-authenticate'], /Basic/);
    assert.strictEqual((await get(18493, '/', basic('nope'))).status, 401);
    assert.match((await get(18493, '/', basic('wifi-pass'))).body, /^v3/);
    await api('PATCH', `/api/network/shares/${share.id}`, { password: '' });
    assert.match((await get(18493, '/')).body, /^v3/);
    console.log('✔ partage Wi-Fi protégé par mot de passe (puis retiré)');

    // ---------- sauvegarde et restauration ----------
    const pg = (await api('GET', '/api/postgres')).available && !(process.getuid && process.getuid() === 0);
    if (pg) {
      await api('PATCH', '/api/apps/hello', { database: { enabled: true } });
      await api('POST', '/api/apps/hello/restart');
      const { id } = await api('POST', '/api/apps/hello/exec', { command: 'psql -qc "CREATE TABLE t(x int); INSERT INTO t VALUES (42)"' });
      const out = await wait(async () => { const o = await api('GET', `/api/apps/hello/exec/${id}`); return o.done && o; }, 30000);
      assert.strictEqual(out.code, 0, out.out);
    }
    fs.appendFileSync(path.join(HOME, 'apps', 'hello', 'server.js'), '// modifié à la main\n');
    const bk = await api('POST', '/api/backups', {});
    assert.ok(bk.file.endsWith('.dnbackup') && bk.size > 100, JSON.stringify(bk));
    const dl = await fetch(`http://127.0.0.1:${PORT}/api/backups/${bk.file}/download`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const file = Buffer.from(await dl.arrayBuffer());
    assert.strictEqual(file[0], 0x1f, 'gzip');
    const pv = await api('GET', `/api/backups/${bk.file}`);
    assert.deepStrictEqual(pv.apps.map((x) => x.name).sort(), ['hello', 'web']);
    assert.ok(pv.apps.find((x) => x.name === 'hello').files);
    if (pg) assert.ok(pv.apps.find((x) => x.name === 'hello').database);
    await api('DELETE', '/api/apps/hello?files=1');
    await api('DELETE', '/api/apps/web?files=1');
    // renvoi du fichier (comme depuis le navigateur ou le téléphone) puis restauration
    const up = await fetch(`http://127.0.0.1:${PORT}/api/backups/upload`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/octet-stream' }, body: file });
    const imported = await up.json();
    assert.ok(imported.imported, JSON.stringify(imported));
    await assert.rejects(fetch(`http://127.0.0.1:${PORT}/api/backups/upload`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: 'pas une sauvegarde' }).then(async (r) => { if (!r.ok) throw new Error((await r.json()).error); }), /pas une sauvegarde/);
    const rep = await api('POST', `/api/backups/${imported.file}/restore`, {});
    assert.deepStrictEqual(rep.apps.sort(), ['hello', 'web']);
    const restored = await wait(async () => { const l = await api('GET', '/api/apps'); return l.length === 2 && l.every((x) => !x.busy && x.dir) && l; }, 30000);
    assert.ok(restored.find((x) => x.name === 'web').secrets.API_KEY, 'secret restauré');
    assert.ok(fs.readFileSync(path.join(HOME, 'apps', 'hello', 'server.js'), 'utf8').includes('modifié à la main'), 'fichiers de l’app sans Git restaurés');
    if (pg) {
      await wait(async () => (await api('GET', '/api/apps/hello')).database.enabled, 20000);
      const { id } = await api('POST', '/api/apps/hello/exec', { command: 'psql -tAc "SELECT x FROM t"' });
      const out = await wait(async () => { const o = await api('GET', `/api/apps/hello/exec/${id}`); return o.done && o; }, 30000);
      assert.strictEqual(out.out.trim(), '42', out.out);
      console.log('✔ sauvegarde + restauration : apps, fichiers, secrets et base PostgreSQL');
    } else {
      console.log('✔ sauvegarde + restauration : apps, fichiers et secrets (PostgreSQL absent : bases non testées)');
    }
    const shares = (await api('GET', '/api/network')).shares;
    assert.ok(shares.some((x) => x.port === 18493), 'partage restauré');

    console.log('✔ nouveautés OK');
  } finally {
    gsrv.close();
    try { dn('daemon', 'stop'); } catch (_) { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

})().catch((e) => { console.error(e); process.exitCode = 1; });
