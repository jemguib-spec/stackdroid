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
}

async function daemon() {
  const dir = path.join(tmp, 'web'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'server.js'), "require('http').createServer((q,r)=>r.end([process.env.SESSION_SECRET?'s':'-',process.env.API_TOKEN||'-',process.env.APP_NAME].join('|'))).listen(process.env.PORT);\n");
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'web', scripts: { start: 'node server.js' } }));
  fs.writeFileSync(path.join(dir, '.env.example'), 'SESSION_SECRET=\nAPI_TOKEN=\nAPP_NAME=demo\n');
  const d = spawn(process.execPath, [path.join(SRC, 'server.js')], { env: { ...process.env, DROIDNODE_HOME: HOME, NO_COLOR: '1' }, stdio: 'ignore' });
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
  } finally { d.kill('SIGTERM'); await sleep(300); }
}

(async () => { unit(); await daemon(); console.log('needs OK'); })().catch((e) => { console.error('✖', e); process.exit(1); });
