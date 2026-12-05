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

    // supprimer une app (avec ou sans ses fichiers) libère son nom : on peut en recréer une identique
    const { APPS_DIR, HOME } = require('../src/paths');
    await m.remove('b'); // sans effacer les fichiers : gardés dans ~/.droidnode/deleted
    assert.ok(!fs.existsSync(path.join(APPS_DIR, 'b')));
    const kept = fs.readdirSync(path.join(HOME, 'deleted')).filter((x) => x.startsWith('b-'));
    assert.strictEqual(kept.length, 1);
    assert.ok(fs.existsSync(path.join(HOME, 'deleted', kept[0], 'server.js')));
    await m.add({ name: 'b', repo: server.url('demo') });
    await m.remove('b', true);
    assert.ok(!fs.existsSync(path.join(APPS_DIR, 'b')));
    await m.add({ name: 'b', repo: server.url('demo') });
    assert.strictEqual(m.view('b').installError, undefined);
    console.log('✔ recréer une app du même nom après suppression (avec ou sans fichiers)');

    // un dossier orphelin (laissé par une ancienne version) ne bloque plus le nom : il est mis de côté
    fs.mkdirSync(path.join(APPS_DIR, 'orphan')); fs.writeFileSync(path.join(APPS_DIR, 'orphan', 'data.txt'), 'x');
    await m.add({ name: 'orphan', repo: server.url('demo') });
    assert.ok(fs.existsSync(path.join(APPS_DIR, 'orphan', 'server.js')));
    assert.ok(fs.readdirSync(path.join(HOME, 'deleted')).some((x) => x.startsWith('orphan-') && fs.existsSync(path.join(HOME, 'deleted', x, 'data.txt'))));
    console.log('✔ dossier orphelin mis de côté à la création');

    // suppression pendant l'installation : le ménage attend la fin, puis le nom est réutilisable
    const slow = m.add({ name: 'slow', repo: server.url('demo'), build: 'sleep 1' }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 300));
    await m.remove('slow', true);
    assert.ok(!m.apps.slow);
    await m.add({ name: 'slow', repo: server.url('demo') });
    assert.match((await slow).message, /supprimée pendant son installation/);
    assert.ok(fs.existsSync(path.join(APPS_DIR, 'slow', 'server.js')));
    assert.strictEqual(m.view('slow').installError, undefined);
    console.log('✔ supprimer pendant l\'installation puis recréer sous le même nom');
  } finally {
    await m.shutdown(); server.close();
  }
}).catch((e) => { console.error(e); process.exit(1); });
