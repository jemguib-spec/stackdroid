'use strict';
// Vérifie la connexion Git par token : un serveur Git HTTP local exige une authentification Basic,
// DroidNode doit cloner via GIT_ASKPASS sans jamais écrire le token dans l'URL ni dans .git/config.
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-auth-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
const credentials = require('../src/credentials');
const git = require('../src/git');
const { Manager } = require('../src/manager');

const TOKEN = 'ghp_secret123';
const repos = path.join(tmp, 'srv');
const bare = path.join(repos, 'demo.git');
const work = path.join(tmp, 'work');
const gitc = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(work, 'index.js'), 'console.log(1)\n');
gitc(work, 'init', '-q', '-b', 'main'); gitc(work, 'add', '.'); gitc(work, 'commit', '-qm', 'init');
gitc(work, 'branch', 'dev');
execFileSync('git', ['clone', '-q', '--bare', work, bare]);
execFileSync('git', ['-C', bare, 'config', 'http.receivepack', 'true']);
execFileSync('git', ['-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main']);

const backend = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim() + '/git-http-backend';
const server = http.createServer((req, res) => {
  const auth = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
  if (auth !== `alice:${TOKEN}`) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }); return res.end(); }
  const u = new URL(req.url, 'http://x');
  const cgi = spawn(backend, [], { env: { ...process.env, GIT_PROJECT_ROOT: repos, GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] || '' } });
  req.pipe(cgi.stdin);
  let buf = Buffer.alloc(0); let headDone = false;
  cgi.stdout.on('data', (d) => {
    if (headDone) return res.write(d);
    buf = Buffer.concat([buf, d]); const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
    let status = 200; const headers = {};
    for (const l of buf.slice(0, i).toString().split('\r\n')) { const [k, ...v] = l.split(': '); if (k === 'Status') status = parseInt(v[0], 10); else headers[k] = v.join(': '); }
    res.writeHead(status, headers); res.write(buf.slice(i + 4)); headDone = true;
  });
  cgi.on('close', () => res.end());
});

server.listen(0, '127.0.0.1', async () => {
  const host = `127.0.0.1:${server.address().port}`;
  const url = `http://${host}/demo.git`;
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
    await assert.rejects(m.checkUpdates('priv'), /Authentication|could not read|terminal prompts/i);
    console.log('✔ après logout : refus propre');
    console.log('✔ tests d\'authentification OK');
  } catch (e) { console.error(e); process.exitCode = 1; } finally {
    server.close(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});
