'use strict';
// Compilations sur un ordinateur : ajout d'un agent stackdroid-build (simulé), compilation lancée avec le
// token Git du compte (jamais renvoyé à l'interface), journal, fichier produit rapatrié sur le téléphone,
// annulation, branches surveillées, notification de fin de compilation.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawn } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-builds-'));
const HOME = path.join(tmp, 'home');
fs.mkdirSync(HOME);
const PORT = 18660; const TOKEN = 'builds';
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));
fs.writeFileSync(path.join(HOME, 'credentials.json'), JSON.stringify({ accounts: { 'git.example.com': { token: 'tok-git-secret', username: 'oauth2' } } }));
const SRC = path.join(__dirname, '..', 'src');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wait = async (fn, ms = 15000, what = '') => {
  const t = Date.now();
  for (;;) {
    try { const v = await fn(); if (v !== false && v !== undefined && v !== null) return v; throw new Error(`condition non remplie ${what}`); } catch (e) { if (Date.now() - t > ms) throw e; await sleep(150); }
  }
};
const ok = (m) => console.log(`✔ ${m}`);

// ---------- faux agent stackdroid-build ----------
const AGENT_TOKEN = 'agent-tok';
const agent = { builds: [], watches: [], requests: [] };
const srv = http.createServer((q, r) => {
  let body = ''; q.on('data', (c) => { body += c; });
  q.on('end', () => {
    const send = (s, j) => { r.writeHead(s, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(j)); };
    if (q.headers.authorization !== `Bearer ${AGENT_TOKEN}`) return send(401, { error: 'Token invalide' });
    const b = body ? JSON.parse(body) : {};
    agent.requests.push({ method: q.method, url: q.url, body: b });
    const u = new URL(q.url, 'http://x');
    let m;
    if (u.pathname === '/api/info') return send(200, { name: 'stackdroid-build', version: '0.1.0', hostname: 'pc-test', platform: 'linux', android: { ok: true, problems: [] }, ios: { ok: false, problems: ['iOS se compile seulement sur un Mac'] }, running: null, queued: 0 });
    if (u.pathname === '/api/builds' && q.method === 'GET') return send(200, { builds: agent.builds });
    if (u.pathname === '/api/builds' && q.method === 'POST') {
      const x = { id: `abc${agent.builds.length + 1}`, number: agent.builds.length + 1, repo: b.repo, ref: b.ref, target: b.target, variant: b.variant || 'release', format: b.format || 'apk', status: 'running', steps: [{ label: 'Récupération', status: 'running' }], artifacts: [], createdAt: new Date().toISOString(), trigger: b.trigger };
      agent.builds.unshift(x);
      return send(200, x);
    }
    if ((m = u.pathname.match(/^\/api\/builds\/(\w+)$/)) && q.method === 'GET') { const x = agent.builds.find((y) => y.id === m[1]); return x ? send(200, x) : send(404, { error: 'Compilation inconnue' }); }
    if ((m = u.pathname.match(/^\/api\/builds\/(\w+)$/)) && q.method === 'DELETE') { agent.builds = agent.builds.filter((y) => y.id !== m[1]); return send(200, { ok: true }); }
    if ((m = u.pathname.match(/^\/api\/builds\/(\w+)\/log$/))) return send(200, { text: 'bonjour\n'.slice(Number(u.searchParams.get('from')) || 0), next: 8, done: false });
    if ((m = u.pathname.match(/^\/api\/builds\/(\w+)\/cancel$/))) { const x = agent.builds.find((y) => y.id === m[1]); x.status = 'cancelled'; return send(200, x); }
    if ((m = u.pathname.match(/^\/api\/builds\/(\w+)\/artifacts\/(.+)$/))) { r.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive' }); return r.end('FAUX-APK'); }
    if (u.pathname === '/api/branches') return send(200, { branches: ['main', 'dev'] });
    if (u.pathname === '/api/analyze') {
      return send(200, { repo: b.repo, ref: b.ref, commit: 'c0ffee1234', subject: 'Menu', project: { kind: 'capacitor', label: 'Capacitor', name: 'factuvis', version: '2.4.0', details: [['Capacitor', '7.1.0']] },
        targets: { android: { supported: true, reason: null, ready: false, problems: [{ level: 'error', title: 'SDK Android introuvable', fix: 'Installez Android Studio' }] }, ios: { supported: true, reason: null, ready: false, problems: [{ level: 'error', title: 'iOS se compile seulement sur un Mac', hard: true }] } }, recommended: 'android' });
    }
    if ((m = u.pathname.match(/^\/api\/builds\/(\w+)\/context$/))) return send(200, { build: { id: m[1], target: 'android', steps: [{ label: 'Gradle', status: 'failed' }] }, log: 'Unsupported class file major version 65', files: [{ file: 'android/build.gradle', text: 'classpath "com.android.tools.build:gradle:8.1.0"' }] });
    if (u.pathname === '/api/watches' && q.method === 'GET') return send(200, { watches: agent.watches });
    if (u.pathname === '/api/watches' && q.method === 'POST') { const w = { id: 'aa11', ...b, token: b.token ? '••••••' : null, enabled: true, interval: b.interval || 5 }; agent.watches.push(w); return send(200, w); }
    if ((m = u.pathname.match(/^\/api\/watches\/(\w+)$/)) && q.method === 'DELETE') { agent.watches = agent.watches.filter((w) => w.id !== m[1]); return send(200, { ok: true }); }
    return send(404, { error: 'Route inconnue' });
  });
});

const mistral = http.createServer((q, r) => {
  let body = ''; q.on('data', (c) => { body += c; });
  q.on('end', () => {
    mistral.last = JSON.parse(body);
    r.writeHead(200, { 'Content-Type': 'application/json' });
    r.end(JSON.stringify({ model: 'mistral-large-2', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ summary: 'Java 21 trop récent pour Gradle 8.1', cause: 'Gradle 8.1 ne connaît pas Java 21.', steps: ['Lancer l’agent avec JAVA_HOME sur un JDK 17'], fixes: [{ file: 'android/gradle/wrapper/gradle-wrapper.properties', description: 'Gradle 8.14', search: 'gradle-8.1', replace: 'gradle-8.14.3' }], confidence: 'haute' }) } }] }));
  });
});

(async () => {
  const aPort = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const mPort = await new Promise((r) => mistral.listen(0, '127.0.0.1', () => r(mistral.address().port)));
  const env = { ...process.env, DROIDNODE_HOME: HOME, NO_COLOR: '1', DROIDNODE_BUILDS_POLL_MS: '300', MISTRAL_BASE_URL: `http://127.0.0.1:${mPort}` };
  const out = fs.openSync(path.join(tmp, 'daemon.log'), 'a');
  const d = spawn(process.execPath, [path.join(SRC, 'server.js')], { env, stdio: ['ignore', out, out] });
  const api = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  };
  try {
    await wait(() => api('GET', '/api/info'), 15000, 'démon');

    // ajout : lien vérifié, mauvais token refusé, pas d'agent = refus
    await assert.rejects(api('POST', '/api/build-agents', { link: `http://127.0.0.1:${aPort}/#token=faux` }), /Token refusé/);
    await assert.rejects(api('POST', '/api/build-agents', { link: `http://127.0.0.1:${PORT}/#token=${TOKEN}` }), /pas un agent StackDroid Build/);
    const a = await api('POST', '/api/build-agents', { link: `http://127.0.0.1:${aPort}/#token=${AGENT_TOKEN}` });
    assert.strictEqual(a.name, 'pc-test'); assert.strictEqual(a.token, '••••••'); assert.ok(a.online && a.android.ok && !a.ios.ok);
    await assert.rejects(api('POST', '/api/build-agents', { link: `http://127.0.0.1:${aPort}/#token=${AGENT_TOKEN}` }), /déjà ajouté/);
    const list = await api('GET', '/api/build-agents');
    assert.strictEqual(list.agents.length, 1);
    assert.ok(!JSON.stringify(list).includes(AGENT_TOKEN));
    ok('ordinateur ajouté (lien vérifié, token masqué)');

    // branches : sans compte GitHub, demandées à l'agent
    assert.deepStrictEqual((await api('GET', `/api/builds/branches?repo=${encodeURIComponent('https://git.example.com/moi/app')}`)).branches, ['main', 'dev']);
    assert.strictEqual(agent.requests.find((x) => x.url === '/api/branches').body.token, 'tok-git-secret');

    // compilation : le token Git du compte part vers l'agent, pas vers l'interface
    const b = await api('POST', `/api/build-agents/${a.id}/builds`, { repo: 'https://git.example.com/moi/app', ref: 'dev', target: 'android', format: 'apk', token: 'injecté' });
    assert.strictEqual(b.number, 1); assert.strictEqual(b.agentName, 'pc-test');
    const sent = agent.requests.find((x) => x.method === 'POST' && x.url === '/api/builds').body;
    assert.strictEqual(sent.token, 'tok-git-secret'); assert.strictEqual(sent.ref, 'dev'); assert.strictEqual(sent.trigger, 'StackDroid');
    const all = await api('GET', '/api/builds');
    assert.strictEqual(all.builds[0].id, b.id); assert.strictEqual(all.builds[0].agent, a.id);
    assert.ok(!JSON.stringify(all).includes('tok-git-secret'));
    assert.strictEqual((await api('GET', `/api/build-agents/${a.id}/builds/${b.id}/log?from=3`)).text, 'jour\n');
    ok('compilation lancée avec le token Git du compte (jamais renvoyé), liste, journal');

    // fin de compilation → notification ; APK rapatrié sur le téléphone puis téléchargeable
    agent.builds[0].status = 'success'; agent.builds[0].finishedAt = new Date().toISOString(); agent.builds[0].artifacts = [{ name: 'app-release.apk', size: 8 }];
    const ev = await wait(async () => (await api('GET', '/api/events')).events.find((e) => e.type === 'build'), 8000, 'notification');
    assert.ok(ev.notify && /^Compilation n°1 réussie : https:\/\/git\.example\.com\/moi\/app dev \(Android\)$/.test(ev.message), ev.message);
    const f = await api('POST', `/api/build-agents/${a.id}/builds/${b.id}/fetch`, { name: 'app-release.apk' });
    assert.strictEqual(f.size, 8); assert.ok(f.path.startsWith(path.join(HOME, 'builds')));
    await assert.rejects(api('POST', `/api/build-agents/${a.id}/builds/${b.id}/fetch`, { name: '../config.json' }), /invalide/);
    const dl = await fetch(`http://127.0.0.1:${PORT}/api/builds/files/${encodeURIComponent(f.file)}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.strictEqual(dl.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.strictEqual(await dl.text(), 'FAUX-APK');
    assert.strictEqual((await fetch(`http://127.0.0.1:${PORT}/api/builds/files/..%2Fconfig.json`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 404);
    ok('fin de compilation notifiée, APK rapatrié et téléchargeable');

    // analyse : sur chaque ordinateur, meilleur ordinateur par cible, token Git transmis
    const an = await api('POST', '/api/builds/analyze', { repo: 'https://git.example.com/moi/app', ref: 'dev' });
    assert.strictEqual(an.project.label, 'Capacitor'); assert.ok(an.targets.ios.supported);
    assert.strictEqual(an.agents[0].name, 'pc-test'); assert.ok(an.agents[0].ios.problems[0].hard);
    assert.strictEqual(an.best.android, a.id); assert.strictEqual(an.recommended, 'android');
    assert.strictEqual(agent.requests.find((x) => x.url === '/api/analyze').body.token, 'tok-git-secret');
    await assert.rejects(api('POST', '/api/builds/analyze', {}), /Choisissez un dépôt/);

    // diagnostic par IA : contexte demandé à l'ordinateur, envoyé au fournisseur choisi
    await assert.rejects(api('POST', `/api/build-agents/${a.id}/builds/${b.id}/ai`), /Ajoutez d’abord une clé API/);
    await api('PUT', '/api/ai', { provider: 'mistral', apiKey: 'abcdefghijABCDEFGHIJ0123456789ab' });
    const ai = await api('POST', `/api/build-agents/${a.id}/builds/${b.id}/ai`);
    assert.strictEqual(ai.summary, 'Java 21 trop récent pour Gradle 8.1'); assert.strictEqual(ai.provider, 'mistral');
    assert.deepStrictEqual(ai.sent.files, ['android/build.gradle']);
    const sentUser = mistral.last.messages[1].content;
    assert.ok(/major version 65/.test(sentUser) && /gradle:8\.1\.0/.test(sentUser));
    assert.ok(/compilation d'une app mobile/.test(mistral.last.messages[0].content), 'prompt dédié aux compilations');
    ok('analyse du dépôt sur les ordinateurs, diagnostic IA d’une compilation');

    // annulation, suppression
    const b2 = await api('POST', `/api/build-agents/${a.id}/builds`, { repo: 'https://git.example.com/moi/app', ref: 'main', target: 'android' });
    assert.strictEqual((await api('POST', `/api/build-agents/${a.id}/builds/${b2.id}/cancel`)).status, 'cancelled');
    await api('DELETE', `/api/build-agents/${a.id}/builds/${b2.id}`);
    await assert.rejects(api('GET', `/api/build-agents/${a.id}/builds/${b2.id}`), /Compilation inconnue/);

    // branches surveillées
    await api('POST', `/api/build-agents/${a.id}/watches`, { repo: 'https://git.example.com/moi/app', ref: 'main', target: 'android' });
    assert.strictEqual(agent.requests.find((x) => x.method === 'POST' && x.url === '/api/watches').body.token, 'tok-git-secret');
    const w = await api('GET', '/api/build-watches');
    assert.strictEqual(w.watches.length, 1); assert.strictEqual(w.watches[0].agentName, 'pc-test');
    await api('DELETE', `/api/build-agents/${a.id}/watches/${w.watches[0].id}`);
    ok('annulation, suppression, branches surveillées');

    // ordinateur éteint : message clair, sans bloquer la liste
    srv.close(); srv.closeAllConnections && srv.closeAllConnections(); mistral.close();
    const off = await api('GET', '/api/build-agents');
    assert.ok(!off.agents[0].online && /injoignable/.test(off.agents[0].error), off.agents[0].error);
    assert.ok((await api('GET', '/api/builds')).errors.length === 1);
    await api('PATCH', `/api/build-agents/${a.id}`, { name: 'PC du bureau' });
    await api('DELETE', `/api/build-agents/${a.id}`);
    assert.strictEqual((await api('GET', '/api/build-agents')).agents.length, 0);
    ok('ordinateur hors ligne signalé, renommé, retiré');
  } finally {
    d.kill('SIGTERM');
    await new Promise((r) => { d.on('exit', r); setTimeout(r, 15000); });
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('builds OK');
  process.exit(0);
})().catch((e) => {
  console.error('✖', e.stack || e.message);
  try { console.error(fs.readFileSync(path.join(tmp, 'daemon.log'), 'utf8').slice(-4000)); } catch (_) { /* pas de démon */ }
  process.exit(1);
});
