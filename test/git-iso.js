'use strict';
// Teste le moteur Git 100 % JavaScript (isomorphic-git) utilisé par l'app Android autonome.
// Un petit serveur HTTP local sert un dépôt via « git http-backend » (protocole smart HTTP).
// Ignoré si isomorphic-git n'est pas installé.
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

try { require.resolve('isomorphic-git'); } catch (_) { console.log('(isomorphic-git absent : test ignoré)'); process.exit(0); }
process.env.DROIDNODE_GIT = 'iso';
const git = require('../src/git');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-iso-'));
const gEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: gEnv });
const backend = path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');

const src = path.join(tmp, 'src');
fs.mkdirSync(src);
fs.writeFileSync(path.join(src, 'a.txt'), 'v1');
sh(src, 'init', '-q', '-b', 'main'); sh(src, 'add', '.'); sh(src, 'commit', '-qm', 'v1');
sh(tmp, 'clone', '-q', '--bare', src, 'repo.git');
const bare = path.join(tmp, 'repo.git');
const push = () => sh(src, 'push', '-q', bare, '--all');

// serveur CGI minimal pour git-http-backend
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = spawn(backend, [], { env: { ...process.env, GIT_PROJECT_ROOT: tmp, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: u.pathname,
    QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] || '' } });
  req.pipe(p.stdin);
  let buf = Buffer.alloc(0); let headDone = false;
  p.stdout.on('data', (d) => {
    if (headDone) return res.write(d);
    buf = Buffer.concat([buf, d]);
    const i = buf.indexOf('\r\n\r\n');
    if (i < 0) return undefined;
    headDone = true;
    let status = 200;
    for (const l of buf.slice(0, i).toString().split('\r\n')) {
      const [k, ...v] = l.split(':');
      if (k.toLowerCase() === 'status') status = parseInt(v.join(':'), 10); else res.setHeader(k, v.join(':').trim());
    }
    res.writeHead(status);
    return res.write(buf.slice(i + 4));
  });
  p.on('close', () => res.end());
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/repo.git`;
  const dir = path.join(tmp, 'clone');
  try {
    assert.strictEqual(await git.engine(), 'iso');
    await git.clone(url, dir);
    assert.ok(await git.isRepo(dir));
    assert.strictEqual(await git.currentBranch(dir), 'main');
    assert.strictEqual(await git.remoteUrl(dir), url);
    const v1 = await git.head(dir);

    fs.writeFileSync(path.join(src, 'a.txt'), 'v2');
    fs.writeFileSync(path.join(src, 'package.json'), '{}');
    sh(src, 'add', '.'); sh(src, 'commit', '-qm', 'v2'); push();
    await git.fetch(dir);
    assert.deepStrictEqual(await git.aheadBehind(dir), { ahead: 0, behind: 1 });
    await git.pull(dir);
    const v2 = await git.head(dir);
    assert.notStrictEqual(v1, v2);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'v2');
    assert.deepStrictEqual((await git.changedFiles(dir, v1, v2)).sort(), ['a.txt', 'package.json']);
    assert.strictEqual((await git.log(dir, 5))[0].subject, 'v2');
    assert.deepStrictEqual(await git.status(dir), []);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local');
    assert.deepStrictEqual(await git.status(dir), [' M a.txt']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'v2');

    sh(src, 'checkout', '-qb', 'dev'); fs.writeFileSync(path.join(src, 'a.txt'), 'dev'); sh(src, 'commit', '-qam', 'dev'); push();
    await git.fetch(dir);
    assert.deepStrictEqual(await git.branches(dir), ['dev', 'main']);
    await git.checkout(dir, 'dev');
    assert.strictEqual(await git.currentBranch(dir), 'dev');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'dev');
    console.log('✔ moteur Git JavaScript (clone, fetch, pull, diff, log, status, branches, checkout)');
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
