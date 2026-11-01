'use strict';
// Dans l'app Android, si le port de l'interface est déjà pris par un autre programme
// (ancienne version Termux, autre build…), le démon prend le suivant et l'écrit dans ui.json.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-port-'));
const PORT = 18390;
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: 'tok' }));
const get = (port, token) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: '/api/info', headers: { Authorization: 'Bearer ' + token } },
  (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res({ status: r.statusCode, body: b })); }).on('error', rej));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const intruder = http.createServer((q, r) => { r.statusCode = 401; r.end(); }).listen(PORT);
  const dn = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')],
    { env: { ...process.env, DROIDNODE_HOME: home, DROIDNODE_ANDROID: '1' }, stdio: 'ignore' });
  try {
    let ui = null;
    for (let i = 0; i < 50 && !ui; i++) { await sleep(100); try { ui = JSON.parse(fs.readFileSync(path.join(home, 'ui.json'), 'utf8')); } catch (_) {} }
    assert(ui, 'ui.json non écrit');
    assert.strictEqual(ui.port, PORT + 1);
    assert.strictEqual((await get(PORT, 'tok')).status, 401, 'le port occupé appartient à un autre programme');
    const r = await get(ui.port, 'tok');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(JSON.parse(r.body).port, PORT + 1);
    console.log('✔ port occupé : le démon prend le suivant et l\'indique dans ui.json');
  } finally {
    dn.kill(); intruder.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
