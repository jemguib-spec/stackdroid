'use strict';
// Fichiers d'une app : liste, lecture, écriture (conflit, création de dossiers), renommage, suppression,
// recherche, protections (.., .git, liens qui sortent du dossier) et API HTTP avec redémarrage.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const files = require('../src/files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-files-'));
const dir = path.join(tmp, 'app');
fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'index.js'), 'aiguille\n');
fs.writeFileSync(path.join(dir, 'server.js'), "require('http').createServer((q,r)=>r.end('v1')).listen(process.env.PORT);\n");
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'f', scripts: { start: 'node server.js' } }));
fs.writeFileSync(path.join(dir, 'img.bin'), Buffer.from([1, 0, 2, 3]));
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'hors app');
fs.symlinkSync(tmp, path.join(dir, 'fuite'));

const rejects = (fn, status, re) => assert.throws(fn, (e) => e.status === status && (!re || re.test(e.message)));

(async () => {
  // --- module ---
  const root = files.read(dir, '');
  assert.strictEqual(root.type, 'dir');
  const names = root.entries.map((e) => e.name);
  assert.ok(!names.includes('.git'), '.git caché');
  assert.strictEqual(root.entries.find((e) => e.name === 'node_modules').heavy, true);
  assert.strictEqual(root.entries.find((e) => e.name === 'node_modules').type, 'dir');
  assert.ok(root.entries.findIndex((e) => e.type === 'file') > root.entries.findIndex((e) => e.name === 'node_modules'), 'dossiers d’abord');

  const f = files.read(dir, 'server.js');
  assert.strictEqual(f.type, 'file');
  assert.match(f.content, /v1/);
  assert.strictEqual(files.read(dir, 'img.bin').binary, true);

  rejects(() => files.read(dir, '../secret.txt'), 400, /invalide/);
  rejects(() => files.read(dir, '.git/HEAD'), 403);
  rejects(() => files.read(dir, 'fuite/secret.txt'), 403, /hors/);
  rejects(() => files.write(dir, 'fuite/nouveau.txt', { content: 'x' }), 403);
  rejects(() => files.read(dir, 'absent.js'), 404);
  rejects(() => files.remove(dir, ''), 400);
  console.log('✔ fichiers : liste (dossiers d’abord, .git caché), lecture, binaire, chemins hors du dossier refusés');

  const w = files.write(dir, 'lib/util/aide.js', { content: 'module.exports = 1;\n' });
  assert.strictEqual(w.created, true);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'lib/util/aide.js'), 'utf8'), 'module.exports = 1;\n');
  const w2 = files.write(dir, 'lib/util/aide.js', { content: 'module.exports = 2;\n', mtime: w.mtime });
  assert.strictEqual(w2.created, false);
  // modifié ailleurs entre-temps : conflit, puis écrasement forcé
  const later = new Date(Date.now() + 5000); fs.utimesSync(path.join(dir, 'lib/util/aide.js'), later, later);
  rejects(() => files.write(dir, 'lib/util/aide.js', { content: 'module.exports = 3;\n', mtime: w2.mtime }), 409);
  files.write(dir, 'lib/util/aide.js', { content: 'module.exports = 3;\n', mtime: w2.mtime, force: true });
  assert.match(fs.readFileSync(path.join(dir, 'lib/util/aide.js'), 'utf8'), /3/);
  files.write(dir, 'public', { dir: true });
  assert.ok(fs.statSync(path.join(dir, 'public')).isDirectory());
  console.log('✔ fichiers : écriture avec dossiers parents, conflit si modifié ailleurs, écrasement forcé, nouveau dossier');

  files.rename(dir, 'lib/util/aide.js', 'lib/aide.js');
  assert.ok(fs.existsSync(path.join(dir, 'lib/aide.js')) && !fs.existsSync(path.join(dir, 'lib/util/aide.js')));
  rejects(() => files.rename(dir, 'lib/aide.js', 'server.js'), 409);
  const s = files.search(dir, 'MODULE.exports');
  assert.deepStrictEqual(s.results.map((r) => `${r.path}:${r.line}`), ['lib/aide.js:1']);
  assert.strictEqual(files.search(dir, 'aiguille').results.length, 0, 'node_modules exclu');
  files.remove(dir, 'lib');
  assert.ok(!fs.existsSync(path.join(dir, 'lib')));
  console.log('✔ fichiers : renommage, recherche (node_modules exclu), suppression');

  // --- API HTTP ---
  const HOME = path.join(tmp, 'home'); fs.mkdirSync(HOME);
  const PORT = 18510; const TOKEN = 'files';
  fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));
  const d = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, DROIDNODE_HOME: HOME, NO_COLOR: '1' }, stdio: 'ignore' });
  const api = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  };
  const wait = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { try { const v = await fn(); if (v) return v; } catch (e) { if (Date.now() - t > ms) throw e; } if (Date.now() - t > ms) throw new Error('délai dépassé'); await new Promise((x) => setTimeout(x, 150)); } };
  try {
    await wait(() => api('GET', '/api/info'));
    await api('POST', '/api/apps', { name: 'f', dir, port: 18511, install: false, start: true });
    const body = () => fetch('http://127.0.0.1:18511/').then((r) => r.text());
    await wait(async () => (await body()) === 'v1');
    const ls = await api('GET', '/api/apps/f/files?path=');
    assert.ok(ls.entries.some((e) => e.name === 'server.js'));
    const cur = await api('GET', '/api/apps/f/files?path=server.js');
    const pid = (await api('GET', '/api/apps/f')).pid;
    await api('PUT', '/api/apps/f/files?path=server.js', { content: cur.content.replace('v1', 'v2'), mtime: cur.mtime, restart: true });
    await wait(async () => (await body()) === 'v2');
    assert.notStrictEqual((await api('GET', '/api/apps/f')).pid, pid);
    await assert.rejects(api('PUT', '/api/apps/f/files?path=server.js', { content: 'x', mtime: cur.mtime }), (e) => e.status === 409);
    await assert.rejects(api('GET', '/api/apps/f/files?path=..%2Fsecret.txt'), (e) => e.status === 400);
    const hits = await api('GET', '/api/apps/f/files/search?q=createServer');
    assert.strictEqual(hits.results[0].path, 'server.js');
    const logs = (await api('GET', '/api/apps/f/logs')).logs;
    assert.match(logs, /Fichier modifié : server\.js/);
    console.log('✔ fichiers : API HTTP, enregistrer et redémarrer, conflit 409, journal de l’app');
  } finally {
    await api('POST', '/api/shutdown').catch(() => {});
    await new Promise((r) => { d.once('exit', r); setTimeout(r, 5000); });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
