'use strict';
// Démarrage « comme sur un ordinateur », sans rien régler (cas de Factuvis-web) :
//  - app ESM qui écoute par défaut sur le port 80 (interdit sur Android) + un 2e port (administration)
//  - crée data/pglite alors que data/ (ignoré par Git) n'existe pas sur un clone neuf
//  - script build lancé automatiquement avant le premier démarrage
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-compat-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
process.env.DROIDNODE_COMPAT = '1'; // comportement Android
const { Manager } = require('../src/manager');

const dir = path.join(tmp, 'factuvis');
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
  name: 'fv', type: 'module', scripts: { build: 'node build.js', start: 'node server.js' },
}));
fs.writeFileSync(path.join(dir, 'build.js'), "import { mkdirSync, writeFileSync } from 'node:fs';\nmkdirSync('dist', { recursive: true }); writeFileSync('dist/index.html', 'construit');\n");
fs.writeFileSync(path.join(dir, 'server.js'), `
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
mkdirSync('data/pglite');                       // sans recursive, comme PGlite
const port = Number(process.env.PORT ?? 80);    // 80 par défaut, comme Factuvis-web
createServer((q, r) => r.end(readFileSync('dist/index.html'))).listen(port);
createServer((q, r) => r.end('admin')).listen(18788, '127.0.0.1');
`);
const get = (port) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: '/' }, (r) => {
  let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(b));
}).on('error', rej));
const wait = async (fn, ms = 10000) => { const t = Date.now(); for (;;) { try { return await fn(); } catch (e) { if (Date.now() - t > ms) throw e; await new Promise((r) => setTimeout(r, 200)); } } };

(async () => {
  const m = new Manager();
  try {
    // aucun port, aucun build indiqués ; autoPort: false : l'app garde son 80 par défaut (décalé en 8080)
    await m.add({ name: 'fv', dir, install: false, start: true, autoPort: false });
    assert.strictEqual(m.view('fv').build, 'npm run build');
    const ports = await wait(() => { const p = m.view('fv').ports; if (p.length < 2) throw new Error('ports : ' + JSON.stringify(p)); return p; });
    assert.deepStrictEqual(ports.map((p) => [p.requested, p.port]), [[80, 8080], [18788, 18788]]);
    assert.strictEqual(await get(8080), 'construit');
    assert.strictEqual(await get(18788), 'admin');
    assert(fs.existsSync(path.join(dir, 'data', 'pglite')));
    console.log('✔ port 80 → 8080 détecté, 2e port détecté, data/pglite créé, build automatique');
    await m.stop('fv');
    assert.deepStrictEqual(m.view('fv').ports, []);
    console.log('✔ ports oubliés à l\'arrêt');
  } finally {
    await m.shutdown();
  }
})().catch((e) => { console.error(e); console.error(m_logs()); process.exit(1); });
function m_logs() { try { return fs.readFileSync(path.join(process.env.DROIDNODE_HOME, 'logs', 'fv.log'), 'utf8'); } catch (_) { return ''; } }
