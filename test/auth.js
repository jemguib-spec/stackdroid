'use strict';
// Vérifie la connexion Git par token : un serveur Git HTTP local exige une authentification Basic,
// StackDroid doit cloner (isomorphic-git, onAuth) sans jamais écrire le token dans l'URL ni dans .git/config.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-auth-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
const credentials = require('../src/credentials');
const git = require('../src/git');
const { Manager } = require('../src/manager');

const gitserver = require('./gitserver');
const TOKEN = 'ghp_secret123';
const repos = path.join(tmp, 'srv');
const work = path.join(tmp, 'work');
const gitc = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
fs.mkdirSync(work, { recursive: true }); fs.mkdirSync(repos);
fs.writeFileSync(path.join(work, 'index.js'), 'console.log(1)\n');
gitc(work, 'init', '-q', '-b', 'main'); gitc(work, 'add', '.'); gitc(work, 'commit', '-qm', 'init');
gitc(work, 'branch', 'dev');
const bare = gitserver.publish(repos, 'demo', work);

gitserver.start(repos, { user: 'alice', token: TOKEN }).then(async (server) => {
  const host = server.host;
  const url = server.url('demo');
  try {
    await assert.rejects(git.probe(url), /Accès refusé/);
    console.log('✔ sans token : accès refusé, sans blocage');

    const acc = await credentials.addAccount({ host, token: TOKEN, username: 'alice' });
    assert.ok(!JSON.stringify(credentials.publicAccounts()).includes(TOKEN), 'le token ne doit pas être exposé');
    assert.strictEqual(acc.token, 'ghp_…t123');
    assert.strictEqual((fs.statSync(credentials.FILE).mode & 0o777).toString(8), '600');

    const p = await git.probe(url);
    assert.deepStrictEqual(p.branches, ['dev', 'main']);
    assert.strictEqual(p.defaultBranch, 'main');
    console.log('✔ probe avec token :', p.branches.join(', '), '(défaut', p.defaultBranch + ')');

    const m = new Manager();
    const app = await m.add({ name: 'priv', repo: url, install: false });
    assert.ok(!fs.readFileSync(path.join(app.dir, '.git', 'config'), 'utf8').includes(TOKEN), 'token absent de .git/config');
    console.log('✔ clone privé OK, token absent de .git/config');

    fs.appendFileSync(path.join(work, 'index.js'), 'console.log(2)\n');
    gitc(work, 'commit', '-qam', 'v2');
    execFileSync('git', ['-C', work, 'push', '-q', bare, 'main']);
    const r = await m.update('priv');
    assert.ok(r.updated);
    console.log('✔ update (pull authentifié) OK');

    credentials.removeAccount(host);
    await assert.rejects(m.checkUpdates('priv'), /Accès refusé/);
    console.log('✔ après logout : refus propre');
    console.log('✔ tests d\'authentification OK');
  } catch (e) { console.error(e); process.exitCode = 1; } finally {
    server.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});
