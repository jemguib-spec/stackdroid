'use strict';
// Une installation qui échoue (ici : build en erreur) ne doit pas faire disparaître l'app :
// elle reste listée avec l'erreur et ses logs, refuse de démarrer, et « reinstall » la répare.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-fail-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
const { Manager } = require('../src/manager');
const gitserver = require('./gitserver');

const work = path.join(tmp, 'work'); const repos = path.join(tmp, 'srv');
fs.mkdirSync(work, { recursive: true }); fs.mkdirSync(repos);
const gitc = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: work, encoding: 'utf8' });
fs.writeFileSync(path.join(work, 'server.js'), 'setInterval(() => {}, 1000)\n');
fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'x', scripts: { start: 'node server.js' } }));
gitc('init', '-q', '-b', 'main'); gitc('add', '.'); gitc('commit', '-qm', 'init');
gitserver.publish(repos, 'demo', work);

gitserver.start(repos).then(async (server) => {
  const m = new Manager();
  try {
    await assert.rejects(m.add({ name: 'Factuvis-web', repo: server.url('demo'), build: 'node -e "process.exit(3)"' }));
    const a = m.view('Factuvis-web');
    assert.match(a.installError, /a échoué/);
    assert.match(m.readLogs('Factuvis-web'), /ÉCHEC de l'installation/);
    await assert.rejects(m.start('Factuvis-web'), /a échoué/); // Démarrer réessaie l'installation
    console.log('✔ échec d\'installation : l\'app reste visible avec ses logs');

    m.update_config('Factuvis-web', { build: '' });
    await m.start('Factuvis-web'); // installe d'abord, puis démarre
    assert.strictEqual(m.view('Factuvis-web').installError, undefined);
    assert.strictEqual(m.view('Factuvis-web').status, 'running');
    assert.match(m.readLogs('Factuvis-web'), /installation avant le démarrage/);
    console.log('✔ Démarrer installe les dépendances manquantes avant de lancer');
    await m.stop('Factuvis-web');
    await m.reinstall('Factuvis-web');
    console.log('✔ réessayer l\'installation');

    // un nouvel ajout sous le même nom remplace une app en échec
    await assert.rejects(m.add({ name: 'b', repo: server.url('demo'), build: 'false' }));
    await m.add({ name: 'b', repo: server.url('demo') });
    assert.strictEqual(m.view('b').installError, undefined);
    console.log('✔ ré-ajout sous le même nom après un échec');
  } finally {
    await m.shutdown(); server.close();
  }
}).catch((e) => { console.error(e); process.exit(1); });
