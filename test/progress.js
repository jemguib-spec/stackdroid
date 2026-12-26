'use strict';
// Avancement en pourcentage : téléchargement et extraction d'une image, étapes d'un Dockerfile, clone Git,
// paquets npm, stack. Il ne recule jamais, et n'atteint pas 100 avant la fin.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-progress-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
process.env.DROIDNODE_CONTAINER_ARCH = 'arm64';
const containers = require('../src/containers');
const dockerfile = require('../src/dockerfile');
const { Manager } = require('../src/manager');
const { Stacks } = require('../src/stacks');
const gitserver = require('./gitserver');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const ok = (m) => console.log(`✔ ${m}`);
const sha = (b) => `sha256:${crypto.createHash('sha256').update(b).digest('hex')}`;
const grows = (list, what) => { assert.ok(list.length > 3, `${what} : ${list.length} mesures`); list.forEach((v, i) => assert.ok(v >= 0 && v <= 1 && (!i || v >= list[i - 1]), `${what} : ${v} après ${list[i - 1]}`)); };

/** Registre d'images qui envoie ses couches en plusieurs morceaux. */
function registry() {
  const src = path.join(tmp, 'layer'); fs.mkdirSync(src);
  const layers = [3, 1].map((mb, i) => {
    fs.writeFileSync(path.join(src, `f${i}`), crypto.randomBytes(mb * 1024 * 1024));
    return execFileSync('tar', ['-czf', '-', '-C', src, `f${i}`], { maxBuffer: 1 << 26 });
  });
  const config = Buffer.from(JSON.stringify({ architecture: 'arm64', os: 'linux', config: { Cmd: ['x'] } }));
  const blobs = Object.fromEntries([config, ...layers].map((b) => [sha(b), b]));
  const type = 'application/vnd.oci.image.manifest.v1+json';
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: type, config: { digest: sha(config), size: config.length }, layers: layers.map((b) => ({ mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha(b), size: b.length })) }));
  const srv = http.createServer(async (req, res) => {
    if (req.url.includes('/manifests/')) { res.writeHead(200, { 'Content-Type': type, 'Docker-Content-Digest': sha(manifest) }); return res.end(manifest); }
    const b = blobs[req.url.split('/blobs/')[1]]; if (!b) { res.writeHead(404); return res.end(); }
    for (let i = 0; i < b.length; i += 512 * 1024) { res.write(b.subarray(i, i + 512 * 1024)); await sleep(10); }
    return res.end();
  });
  return new Promise((r) => { srv.listen(0, '127.0.0.1', () => r({ srv, ref: `127.0.0.1:${srv.address().port}/test/app`, sizes: layers.map((b) => b.length) })); });
}

(async () => {
  const reg = await registry(); const repos = path.join(tmp, 'srv'); fs.mkdirSync(repos); const git = await gitserver.start(repos);
  try {
    // --- image ---
    const info = await containers.inspect(reg.ref);
    const pull = []; await containers.pullLayers(info, { onProgress: (f) => pull.push(f) });
    grows(pull, 'téléchargement'); assert.strictEqual(pull.at(-1), 1);
    const first = reg.sizes[0] / (reg.sizes[0] + reg.sizes[1]);
    assert.ok(pull.some((f) => Math.abs(f - first) < 0.01), 'première couche : comptée à sa taille, pas pour la moitié');
    const cached = []; await containers.pullLayers(info, { onProgress: (f) => cached.push(f) }); assert.strictEqual(cached.at(-1), 1);
    const extract = []; await containers.buildRootfs(info, path.join(tmp, 'rootfs'), { onProgress: (f) => extract.push(f) });
    assert.strictEqual(extract.at(-1), 1); assert.strictEqual(fs.statSync(path.join(tmp, 'rootfs/f0')).size, 3 * 1024 * 1024);
    ok('image : octets reçus puis extraits, couches déjà présentes comprises');

    // --- Dockerfile ---
    const ctx = path.join(tmp, 'ctx'); fs.mkdirSync(ctx); fs.writeFileSync(path.join(ctx, 'a'), 'a');
    fs.writeFileSync(path.join(ctx, 'Dockerfile'), `FROM ${reg.ref} AS b\nENV A=1\nCOPY a /a\nFROM b\nCOPY a /b\nCOPY --from=b /a /c\nCMD ["x"]\n`);
    const build = []; await dockerfile.build({ context: ctx, dockerfile: path.join(ctx, 'Dockerfile'), dest: path.join(tmp, 'built'), work: path.join(tmp, 'work'), onProgress: (f) => build.push(f) });
    grows(build, 'construction'); assert.strictEqual(build[0], 0); assert.ok(build.at(-1) > 0.95);
    ok('Dockerfile : étapes pondérées, image de base mesurée en octets');

    // --- app : clone, paquets, plafond ---
    const m = new Manager(); const seen = [];
    const rt = m.runtime('demo'); const record = (n) => { const t = setInterval(() => { const p = m.apps[n] && m.view(n).progress; if (p != null && p !== seen.at(-1)) seen.push(p); }, 5); return () => clearInterval(t); };
    m.progress('demo', 0, 50)(1); assert.strictEqual(rt.progress, null, 'rien en cours : rien à annoncer');
    await m.withBusy('demo', 'essai', async () => {
      const p = m.progress('demo', 20, 60); p(0.5); assert.strictEqual(rt.progress, 40); p(0.1); assert.strictEqual(rt.progress, 40, 'ne recule pas');
      p(NaN); p(9); assert.strictEqual(rt.progress, 60); m.progress('demo', 0, 100)(1); assert.strictEqual(rt.progress, 99, '100 seulement une fois fini');
    });
    assert.strictEqual(rt.progress, null); delete m.rt.demo;

    const work = path.join(tmp, 'app'); fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'package.json'), '{"name":"x","scripts":{"start":"node s.js"}}'); fs.writeFileSync(path.join(work, 's.js'), '');
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(work, `f${i}.txt`), crypto.randomBytes(200));
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: work });
    g('init', '-q', '-b', 'main'); g('add', '.'); g('commit', '-qm', 'init'); gitserver.publish(repos, 'app', work);
    const stop = record('app'); const v = await m.add({ name: 'app', repo: git.url('app'), build: 'sleep 0.3' }); stop();
    assert.strictEqual(v.progress, null); assert.deepStrictEqual(seen, [...seen].sort((a, b) => a - b)); assert.ok(seen.includes(75), `build annoncé à 75 % (${seen})`); assert.ok(seen.some((p) => p > 0 && p < 25), `clone suivi (${seen})`);
    ok(`app depuis Git : clone, dépendances, build (${seen.join(', ')} %)`);

    const npm = path.join(tmp, 'npm'); fs.mkdirSync(npm);
    const put = (n) => { fs.mkdirSync(path.join(npm, 'node_modules', n), { recursive: true }); fs.writeFileSync(path.join(npm, 'node_modules', n, 'package.json'), '{}'); };
    const got = []; m.watchNpm(npm, (f) => got.push(f))(); // sans fichier de verrouillage : muet
    fs.writeFileSync(path.join(npm, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/a': {}, 'node_modules/b': {}, 'node_modules/c': { optional: true }, 'node_modules/d': { link: true } } }));
    put('a'); const done = m.watchNpm(npm, (f) => got.push(f)); await sleep(1100); put('b'); await sleep(1000); done();
    assert.deepStrictEqual(got.slice(0, 2), [0.5, 1]); ok('npm : paquets du package-lock.json déjà installés');

    // --- stack : services finis, plus la part de celui en cours ---
    const s = new Stacks(m); s.busy.x = 'création de b'; s.at.x = { i: 1, n: 4, app: 'x-b' };
    assert.strictEqual(s.progress('x'), 25); m.runtime('x-b').busy = 'image'; m.runtime('x-b').progress = 40; assert.strictEqual(s.progress('x'), 35);
    delete s.busy.x; assert.strictEqual(s.progress('x'), null); ok('stack : avancement d\'ensemble');
    await m.shutdown();
  } finally { reg.srv.close(); git.close(); }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nAvancement : tous les tests passent.');
  process.exit(0);
})().catch((e) => { console.error('✖', e.stack || e.message); process.exit(1); });
