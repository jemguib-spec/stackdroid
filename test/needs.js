'use strict';
// Réglages devinés à la création : .env.example / app.json, secrets générés, clés demandées avant le
// premier démarrage, base PostgreSQL branchée sous les noms attendus, images Docker connues.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawn } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-needs-'));
const HOME = path.join(tmp, 'home'); fs.mkdirSync(HOME);
const PORT = 18640; const TOKEN = 'nd';
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));
const SRC = path.join(__dirname, '..', 'src');
const needs = require(path.join(SRC, 'needs'));
const ok = (m) => console.log(`✔ ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = (method, p, body) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : null;
  const q = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } }, (r) => {
    let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => { const j = b ? JSON.parse(b) : {}; if (r.statusCode >= 400) reject(Object.assign(new Error(j.error || r.statusCode), { status: r.statusCode })); else resolve(j); });
  });
  q.on('error', reject); if (data) q.write(data); q.end();
});

function unit() {
  const dir = path.join(tmp, 'p1'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.env.example'), [
    '# Base de données', 'POSTGRES_URL=postgresql://user:pass@localhost:5432/app', 'DB_HOST=localhost', 'DB_PASSWORD=',
    'SESSION_SECRET=changeme', 'APP_KEY=', 'ENCRYPTION_KEY=0123456789abcdef0123456789abcdef',
    '# Clé de l’API OpenAI', 'OPENAI_API_KEY=sk-...', 'SMTP_HOST=your-smtp-host', 'REDIS_URL=redis://localhost:6379',
    'APP_NAME="Mon app"', 'PORT=3000', '# FEATURE_X=true', 'UPLOAD_DIR=./uploads # dossier'].join('\n'));
  fs.writeFileSync(path.join(dir, 'app.json'), JSON.stringify({ env: { STRIPE_SECRET_KEY: { description: 'Paiements', required: true }, COOKIE_SECRET: { generator: 'secret' } } }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { bullmq: '5' } }));
  const n = needs.forProject(dir);
  const by = Object.fromEntries(n.vars.map((v) => [v.key, v]));
  assert.strictEqual(by.POSTGRES_URL.kind, 'database'); assert.strictEqual(by.DB_HOST.kind, 'database'); assert.strictEqual(by.DB_PASSWORD.kind, 'database');
  assert.deepStrictEqual(n.database, { suggest: true, map: { POSTGRES_URL: '{url}', DB_HOST: '{host}', DB_PASSWORD: '{password}' } });
  assert.strictEqual(by.SESSION_SECRET.kind, 'generate'); assert.match(by.SESSION_SECRET.value, /^[a-f0-9]{64}$/);
  assert.match(by.APP_KEY.value, /^base64:/);
  assert.match(by.ENCRYPTION_KEY.value, /^[a-f0-9]{32}$/); assert.notStrictEqual(by.ENCRYPTION_KEY.value, '0123456789abcdef0123456789abcdef');
  assert.strictEqual(by.COOKIE_SECRET.kind, 'generate');
  assert.strictEqual(by.OPENAI_API_KEY.kind, 'ask'); assert.strictEqual(by.OPENAI_API_KEY.help, 'Clé de l’API OpenAI'); assert.ok(by.OPENAI_API_KEY.secret);
  assert.strictEqual(by.STRIPE_SECRET_KEY.kind, 'ask'); assert.ok(by.STRIPE_SECRET_KEY.required);
  assert.strictEqual(by.SMTP_HOST.kind, 'ask'); assert.ok(!by.SMTP_HOST.secret);
  assert.strictEqual(by.REDIS_URL.service, 'redis'); assert.deepStrictEqual(n.services, ['redis']);
  assert.strictEqual(by.APP_NAME.value, 'Mon app'); assert.strictEqual(by.UPLOAD_DIR.value, './uploads');
  assert.ok(!by.PORT && !by.FEATURE_X);
  assert.deepStrictEqual(needs.databaseEnv({ KC_DB_URL: 'jdbc:postgresql://{host}:{port}/{db}', U: '{user}' }, { host: '127.0.0.1', port: 5432, db: 'x', user: 'u' }), { KC_DB_URL: 'jdbc:postgresql://127.0.0.1:5432/x', U: 'u' });
  // base MySQL annoncée : pas de PostgreSQL, MariaDB proposée
  const d2 = path.join(tmp, 'p2'); fs.mkdirSync(d2);
  fs.writeFileSync(path.join(d2, '.env.example'), 'DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PASSWORD=\n');
  const n2 = needs.forProject(d2);
  assert.ok(!n2.database.suggest); assert.deepStrictEqual(n2.services, ['mysql']);
  ok('réglages lus dans .env.example et app.json : secrets générés, clés tierces demandées, base et Redis reconnus');

  const kc = needs.forImage('quay.io/keycloak/keycloak:26');
  assert.ok(kc.vars.some((v) => v.key === 'KC_BOOTSTRAP_ADMIN_PASSWORD' && v.kind === 'generate'));
  assert.strictEqual(kc.database.map.KC_DB_URL, 'jdbc:postgresql://{host}:{port}/{db}');
  const ej = needs.forImage('keyfactor/ejbca-ce', ['PATH=/bin', 'APPSERVER_PASSWORD=']);
  assert.ok(ej.database.suggest && ej.notes.length); assert.ok(ej.vars.some((v) => v.key === 'APPSERVER_PASSWORD'));
  assert.ok(needs.forImage('postgres:16').vars.some((v) => v.key === 'POSTGRES_PASSWORD'));
  assert.deepStrictEqual(needs.forImage('nginx:alpine').vars, []);
  ok('images connues : mots de passe générés, base PostgreSQL proposée (Keycloak, EJBCA…)');

  // docker-compose du dépôt : services d'appui et variables du service construit
  const d3 = path.join(tmp, 'p3'); fs.mkdirSync(d3);
  fs.writeFileSync(path.join(d3, 'compose.yaml'), 'services:\n  web:\n    build: .\n    environment:\n      - DATABASE_URL=postgres://u:p@db/app\n      - SECRET_KEY=${SECRET_KEY}\n      - SITE_NAME=${SITE_NAME:-Mon site}\n  db:\n    image: postgres:16\n  cache:\n    image: valkey/valkey:8\n');
  const n3 = needs.forProject(d3); const b3 = Object.fromEntries(n3.vars.map((v) => [v.key, v]));
  assert.ok(n3.database.suggest); assert.deepStrictEqual(n3.services, ['redis']);
  assert.strictEqual(b3.SECRET_KEY.kind, 'generate'); assert.strictEqual(b3.SITE_NAME.value, 'Mon site');
  // sans fichier d'exemple : variables lues dans le code (hors node_modules, tests, variables d'hébergeurs)
  const d4 = path.join(tmp, 'p4'); fs.mkdirSync(path.join(d4, 'src'), { recursive: true }); fs.mkdirSync(path.join(d4, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(d4, 'src', 'a.js'), "const s = process.env.JWT_SECRET; const k = process.env['OPENAI_API_KEY']; if (process.env.VERCEL) {} process.env.NODE_ENV;");
  fs.writeFileSync(path.join(d4, 'src', 'b.py'), "import os\nurl = os.getenv('WEBHOOK_URL')\n");
  fs.writeFileSync(path.join(d4, 'node_modules', 'x', 'i.js'), 'process.env.NOT_ME');
  const n4 = needs.forProject(d4);
  assert.deepStrictEqual(n4.vars.map((v) => v.key).sort(), ['JWT_SECRET', 'OPENAI_API_KEY', 'WEBHOOK_URL']);
  assert.ok(n4.scanned); assert.match(n4.vars.find((v) => v.key === 'WEBHOOK_URL').help, /src\/b\.py/);
  ok('docker-compose du dépôt et variables lues dans le code (process.env, os.getenv…)');
}

async function remote() {
  assert.deepStrictEqual(needs.rawUrl('https://github.com/moi/app.git', 'app.json'), { url: 'https://raw.githubusercontent.com/moi/app/HEAD/app.json', host: 'github.com' });
  assert.strictEqual(needs.rawUrl('git@gitlab.com:g/sous/app.git', '.env.example').url, 'https://gitlab.com/g/sous/app/-/raw/HEAD/.env.example');
  assert.strictEqual(needs.rawUrl('https://exemple.fr/app.git', 'x'), null);
  const seen = [];
  const fake = async (url, o) => {
    seen.push([url, o.headers.Authorization]);
    if (url.endsWith('/.env.example')) return { ok: true, text: async () => 'SESSION_SECRET=\nSTRIPE_SECRET_KEY=\n' };
    if (url.endsWith('/package.json')) return { ok: true, text: async () => '{"dependencies":{"pg":"8","ioredis":"5"}}' };
    return { ok: false, text: async () => '' };
  };
  const r = await needs.preview('https://github.com/moi/app', { token: 'ghp_x', tmpRoot: tmp, fetchImpl: fake });
  assert.deepStrictEqual(r.files.sort(), ['.env.example', 'package.json']);
  assert.ok(r.needs.database.suggest); assert.deepStrictEqual(r.needs.services, ['redis']);
  assert.ok(seen.every(([, a]) => a === 'token ghp_x'));
  assert.deepStrictEqual((await needs.preview('https://exemple.fr/x.git')).supported, false);
  ok('aperçu d’un dépôt GitHub/GitLab avant téléchargement (privé : jeton du compte Git)');
}

async function waitPorts(name, cond = (l) => l.length > 0) {
  for (let i = 0; i < 80; i++) { const v = await api('GET', `/api/apps/${name}`); if (v.status === 'running' && v.ports && cond(v.ports)) return v.ports; await sleep(200); }
  throw new Error(`ports de ${name} jamais vus`);
}

async function daemon() {
  const dir = path.join(tmp, 'web'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'server.js'), "require('http').createServer((q,r)=>r.end([process.env.SESSION_SECRET?'s':'-',process.env.API_TOKEN||'-',process.env.APP_NAME].join('|'))).listen(process.env.PORT);\n");
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'web', scripts: { start: 'node server.js' } }));
  fs.writeFileSync(path.join(dir, '.env.example'), 'SESSION_SECRET=\nAPI_TOKEN=\nAPP_NAME=demo\n');
  // fausse API Mistral : réglages lus dans le README
  const mistral = http.createServer((q, r) => { let x = ''; q.on('data', (c) => { x += c; }); q.on('end', () => {
    mistral.last = JSON.parse(x);
    r.writeHead(200, { 'Content-Type': 'application/json' });
    r.end(JSON.stringify({ model: 'mistral-test', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ vars: [
      { key: 'MAPBOX_TOKEN', description: 'Cartes', kind: 'ask', required: true, default: '' },
      { key: 'COOKIE_KEY', description: 'Cookies signés', kind: 'generate', required: false, default: '' },
      { key: 'PORT', description: 'port', kind: 'default', required: false, default: '3000' }], services: ['redis'], notes: 'Lancez une fois les migrations.' }) } }] }));
  }); });
  await new Promise((res) => mistral.listen(0, '127.0.0.1', res));
  const d = spawn(process.execPath, [path.join(SRC, 'server.js')], { env: { ...process.env, DROIDNODE_HOME: HOME, NO_COLOR: '1', MISTRAL_BASE_URL: `http://127.0.0.1:${mistral.address().port}` }, stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) { try { await api('GET', '/api/info'); break; } catch (_) { await sleep(150); } }
    const a = await api('POST', '/api/apps', { name: 'web', local: dir, port: 18641, start: true, review: true });
    assert.notStrictEqual(a.status, 'running'); // en attente des réglages
    assert.deepStrictEqual(a.needs.ask.map((v) => v.key), ['API_TOKEN']);
    assert.ok(a.secrets.SESSION_SECRET); assert.strictEqual(a.env.APP_NAME, 'demo');
    const r = await api('POST', '/api/apps/web/needs', { values: { API_TOKEN: 'tok' }, start: true });
    assert.ok(!r.needs);
    let body = '';
    for (let i = 0; i < 60 && body === ''; i++) { await sleep(200); body = await new Promise((res) => http.get('http://127.0.0.1:18641/', (x) => { let b = ''; x.on('data', (c) => { b += c; }); x.on('end', () => res(b)); }).on('error', () => res(''))); }
    assert.strictEqual(body, 's|tok|demo');
    const v = await api('GET', '/api/apps/web');
    assert.ok(v.secrets.API_TOKEN && !v.env.API_TOKEN, 'clé rangée dans les secrets');
    ok('création : secret généré, valeur d’exemple reprise, clé demandée avant le démarrage puis app lancée');

    // port non indiqué : port libre peu utilisé, donné par PORT
    const dir2 = path.join(tmp, 'auto'); fs.mkdirSync(dir2);
    fs.writeFileSync(path.join(dir2, 'server.js'), "require('http').createServer((q,r)=>r.end('ok')).listen(process.env.PORT || 3000);\n");
    fs.writeFileSync(path.join(dir2, 'package.json'), JSON.stringify({ name: 'auto', scripts: { start: 'node server.js' } }));
    const a2 = await api('POST', '/api/apps', { name: 'auto', local: dir2, start: true, review: true });
    assert.ok(a2.port >= 20000 && a2.port <= 29999, `port ${a2.port}`); assert.ok(a2.portAuto);
    const p2 = await waitPorts('auto'); assert.strictEqual(p2[0].port, a2.port);

    // port déjà pris par un autre programme : l'app Node est déplacée sans planter
    const blocker = http.createServer(() => {}); await new Promise((res) => blocker.listen(0, '127.0.0.1', res));
    const bp = blocker.address().port;
    await api('PATCH', '/api/apps/auto', { port: bp }); await api('POST', '/api/apps/auto/restart');
    const p3 = await waitPorts('auto', (l) => l.some((x) => x.requested === bp));
    const moved = p3.find((x) => x.requested === bp);
    assert.notStrictEqual(moved.port, bp); assert.ok(moved.port >= 20000 && moved.port <= 29999);
    assert.strictEqual((await api('POST', '/api/apps/auto/health')).ok !== undefined, true);
    blocker.close();
    ok('ports : port libre peu utilisé à la création ; port déjà pris → app déplacée sans planter');

    // aucun fichier d'exemple, mais le README en parle : l'assistant IA propose les réglages
    const dir3 = path.join(tmp, 'ia'); fs.mkdirSync(dir3);
    fs.writeFileSync(path.join(dir3, 'server.js'), "require('http').createServer((q,r)=>r.end('ia')).listen(process.env.PORT);\n");
    fs.writeFileSync(path.join(dir3, 'package.json'), JSON.stringify({ name: 'ia', scripts: { start: 'node server.js' } }));
    fs.writeFileSync(path.join(dir3, 'README.md'), '# Carte\n\nExportez `MAPBOX_TOKEN` (environment variables) avant de lancer.\n');
    const a3 = await api('POST', '/api/apps', { name: 'ia', local: dir3, start: true, review: true });
    assert.ok(a3.needs && a3.needs.readme); assert.notStrictEqual(a3.status, 'running');
    await api('PUT', '/api/ai', { provider: 'mistral', apiKey: 'abcdefghijABCDEFGHIJ0123456789ab' });
    const a4 = await api('POST', '/api/apps/ia/needs/ai');
    assert.deepStrictEqual(a4.needs.ask.map((v) => v.key), ['MAPBOX_TOKEN', 'COOKIE_KEY']);
    assert.ok(a4.needs.ask[0].required && a4.needs.ask[1].value.length >= 32);
    assert.deepStrictEqual(a4.needs.services, ['redis']); assert.match(a4.needs.ai.notes, /migrations/);
    assert.match(JSON.stringify(mistral.last.messages), /MAPBOX_TOKEN/);
    ok('README sans fichier d’exemple : réglages proposés par l’assistant IA');
  } finally { d.kill('SIGTERM'); mistral.close(); await sleep(300); }
}

(async () => { unit(); await remote(); await daemon(); console.log('needs OK'); })().catch((e) => { console.error('✖', e); process.exit(1); });
