'use strict';
// Conteneurs : références d'image, registre (jeton, index multi-architecture), couches (gzip,
// suppressions « .wh. », dossiers opaques, liens), confinement au rootfs, puis — si proot est
// installé — lancement réel d'un conteneur supervisé (logs, volumes, terminal, recréation).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-ct-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
process.env.DROIDNODE_CONTAINER_ARCH = 'arm64'; // l'index de test publie arm64 et amd64
const containers = require('../src/containers');

// ---------- petit créateur d'archives tar (ustar + en-têtes pax pour les noms longs) ----------
function header(name, { type = '0', size = 0, mode = 0o644, link = '' } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(mode.toString(8).padStart(7, '0') + '\0', 100, 'latin1');
  h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write(link, 157, 100, 'utf8');
  h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return h;
}
const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
function tar(entries) {
  const out = [];
  for (const e of entries) {
    const data = Buffer.from(e.data || '');
    let name = e.name;
    if (Buffer.byteLength(name) > 99) {
      const rec = (s) => { let len = s.length + 3; for (;;) { const r = `${len} ${s}\n`; if (Buffer.byteLength(r) === len) return r; len = Buffer.byteLength(r); } };
      const pax = Buffer.from(rec(`path=${name}`));
      out.push(header('PaxHeader', { type: 'x', size: pax.length }), pax, pad(pax.length));
      name = name.slice(0, 99);
    }
    out.push(header(name, { type: e.type || '0', size: e.type && e.type !== '0' ? 0 : data.length, mode: e.mode || (e.type === '5' ? 0o755 : 0o644), link: e.link || '' }));
    if (!e.type || e.type === '0') out.push(data, pad(data.length));
  }
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}
const sha = (b) => 'sha256:' + crypto.createHash('sha256').update(b).digest('hex');

// ---------- faux registre ----------
function registry(image) {
  const blobs = new Map(); let tokens = 0;
  const put = (buf) => { const d = sha(buf); blobs.set(d, buf); return d; };
  const layers = image.layers.map((entries) => { const gz = zlib.gzipSync(tar(entries)); return { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: put(gz), size: gz.length }; });
  const config = Buffer.from(JSON.stringify({ architecture: 'arm64', os: 'linux', config: image.config, rootfs: { type: 'layers', diff_ids: [] } }));
  const cfgDigest = put(config);
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: cfgDigest, size: config.length }, layers }));
  const manDigest = put(manifest);
  const amd = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { digest: cfgDigest, size: 1 }, layers: [] }));
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [
    { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: put(amd), size: amd.length, platform: { os: 'linux', architecture: 'amd64' } },
    { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: manDigest, size: manifest.length, platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
  ] }));
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/token') { tokens++; assert.strictEqual(url.searchParams.get('scope'), 'repository:test/app:pull'); res.end(JSON.stringify({ token: 'tok' })); return; }
    if (req.headers.authorization !== 'Bearer tok') {
      res.writeHead(401, { 'WWW-Authenticate': `Bearer realm="http://127.0.0.1:${srv.address().port}/token",service="test",scope="repository:test/app:pull"` });
      res.end(); return;
    }
    let m = url.pathname.match(/^\/v2\/test\/app\/manifests\/(.+)$/);
    if (m) {
      const buf = m[1] === 'latest' ? index : blobs.get(m[1]);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': JSON.parse(buf).mediaType, 'Docker-Content-Digest': sha(buf) }); res.end(buf); return;
    }
    m = url.pathname.match(/^\/v2\/test\/app\/blobs\/(.+)$/);
    if (m && blobs.has(m[1])) { res.end(blobs.get(m[1])); return; }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, tokens: () => tokens })));
}

/** Fichiers nécessaires à /bin/sh de cette machine (pour lancer un vrai conteneur avec proot). */
function hostShell() {
  try {
    const sh = fs.realpathSync('/bin/sh');
    const libs = execFileSync('ldd', [sh], { encoding: 'utf8' }).match(/\/[^\s)]+/g) || [];
    const files = [sh, ...libs].map((f) => fs.realpathSync(f));
    const entries = []; const dirs = new Set();
    const keep = new Map([[sh, '/bin/sh'], ...libs.map((l) => [fs.realpathSync(l), l])]);
    for (const f of files) {
      const dest = keep.get(f) || f;
      const parts = dest.split('/').filter(Boolean);
      for (let i = 1; i < parts.length; i++) { const d = parts.slice(0, i).join('/'); if (!dirs.has(d)) { dirs.add(d); entries.push({ name: d + '/', type: '5' }); } }
      entries.push({ name: parts.join('/'), data: fs.readFileSync(f), mode: 0o755 });
    }
    return entries;
  } catch (_) { return null; }
}

(async () => {
  // --- références ---
  const r = containers.parseRef;
  assert.deepStrictEqual([r('nginx').registry, r('nginx').repo, r('nginx').tag], ['docker.io', 'library/nginx', 'latest']);
  assert.strictEqual(r('keyfactor/ejbca-ce').name, 'keyfactor/ejbca-ce:latest');
  assert.strictEqual(r('docker pull redis:7-alpine').name, 'redis:7-alpine');
  assert.strictEqual(r('https://hub.docker.com/r/louislam/uptime-kuma').name, 'louislam/uptime-kuma:latest');
  assert.deepStrictEqual([r('ghcr.io/Moi/App:1.0').registry, r('ghcr.io/Moi/App:1.0').repo, r('ghcr.io/Moi/App:1.0').tag], ['ghcr.io', 'moi/app', '1.0']);
  assert.strictEqual(r('localhost:5000/x/y').registry, 'localhost:5000');
  assert.throws(() => r(''), /Indiquez une image/);
  assert.throws(() => r('nginx@sha256:xyz'), /Empreinte/);
  for (const [cmd, yes] of [[['bash'], true], [['/bin/sh', '-l'], true], [['/usr/bin/bash'], true], [['bash', '-c', 'x'], false], [['nginx'], false]]) {
    assert.strictEqual(containers.interactive({ container: { image: { cmd } } }), yes, cmd.join(' '));
  }
  assert.deepStrictEqual(containers.splitArgs(`sh -c "echo 'a b' \\"c\\"" ''`), ['sh', '-c', `echo 'a b' "c"`, '']);

  // --- Dockerfile : lecture, variables, .dockerignore ---
  const dfm = require('../src/dockerfile');
  const df = dfm.parse('ARG V=1\nFROM alpine:${V} AS b\n# commentaire\nRUN a \\\n  # au milieu\n  && b\nCOPY --from=b --chmod=644 x /y\nRUN <<-EOT\n\techo hi\n\tEOT\nCMD ["x", "y"]\n');
  assert.strictEqual(df.args.length, 1);
  assert.deepStrictEqual([df.stages[0].from, df.stages[0].name], ['alpine:${V}', 'b']);
  assert.deepStrictEqual(df.stages[0].steps.map((x) => x.cmd), ['RUN', 'COPY', 'RUN', 'CMD']);
  assert.strictEqual(df.stages[0].steps[0].args, 'a   && b');
  assert.deepStrictEqual(df.stages[0].steps[1].flags, { from: 'b', chmod: '644' });
  assert.strictEqual(df.stages[0].steps[2].heredocs[0].body, 'echo hi\n');
  assert.deepStrictEqual(df.stages[0].steps[3].json, ['x', 'y']);
  assert.strictEqual(dfm.expand('${A:-def}/${B:+alt}/$C/\\$D', { B: 'x', C: 'c' }), 'def/alt/c/$D');
  assert.deepStrictEqual(dfm.pairs('A=1 B="deux mots" C=$A', { A: 'z' }), [['A', '1'], ['B', 'deux mots'], ['C', 'z']]);
  assert.deepStrictEqual(dfm.pairs('PATH /x:$PATH', { PATH: '/bin' }), [['PATH', '/x:/bin']]);
  assert.throws(() => dfm.parse('RUN x'), /avant le premier FROM/);
  assert.deepStrictEqual(dfm.detect(['a/node_modules/x/Dockerfile', 'api/Dockerfile', 'Dockerfile.dev', 'Dockerfile', 'docker-compose.yml', 'app.dockerfile']).dockerfiles, ['Dockerfile', 'app.dockerfile', 'Dockerfile.dev', 'api/Dockerfile']);

  // --- image de test ---
  const shell = hostShell();
  const reg = await registry({
    config: {
      Env: ['PATH=/usr/bin:/bin', 'GREETING=image'], Cmd: ['/bin/sh', '-c', 'echo "hello $GREETING in $(pwd)"; echo persisted > /data/file.txt; read v < /data/seed.txt; echo "vol: $v"'],
      WorkingDir: '/srv', ExposedPorts: { '8080/tcp': {}, '80/tcp': {}, '53/udp': {} }, Volumes: { '/data': {} },
      Labels: { 'org.opencontainers.image.title': 'Test' },
    },
    layers: [
      [
        ...(shell || []),
        { name: 'etc/', type: '5' }, { name: 'etc/passwd', data: 'root:x:0:0::/root:/bin/sh\napp:x:1000:1000::/home/app:/bin/sh\n' },
        { name: 'etc/group', data: 'root:x:0:\napp:x:1000:\n' },
        { name: 'srv/', type: '5' }, { name: 'srv/keep.txt', data: 'keep' }, { name: 'srv/removed.txt', data: 'bye' },
        { name: 'opq/', type: '5' }, { name: 'opq/old.txt', data: 'old' },
        { name: 'data/', type: '5' }, { name: 'data/seed.txt', data: 'from-image' },
        { name: 'ro/', type: '5', mode: 0o555 }, { name: 'ro/f', data: 'x', mode: 0o444 },
        { name: 'evil', type: '2', link: '/' }, // lien vers la racine : doit rester dans le rootfs
        { name: 'up', type: '2', link: '../../../../../../..' },
        { name: 'srv/hard', type: '1', link: 'srv/keep.txt' },
        { name: 'srv/link', type: '2', link: 'keep.txt' },
        { name: `deep/${'d'.repeat(120)}/file.txt`, data: 'long' },
      ],
      [
        { name: 'srv/.wh.removed.txt' },
        { name: 'opq/.wh..wh..opq' }, { name: 'opq/new.txt', data: 'new' },
        { name: 'evil/escape-ct.txt', data: 'nope' },
        { name: 'up/escape2-ct.txt', data: 'nope' },
        { name: '../escape3.txt', data: 'nope' },
      ],
    ],
  });
  const ref = `127.0.0.1:${reg.port}/test/app`;
  try {
    const info = await containers.inspect(ref);
    assert.strictEqual(info.platform, 'linux/arm64');
    assert.deepStrictEqual(info.platforms, ['linux/amd64', 'linux/arm64/v8']);
    assert.strictEqual(info.layers.length, 2);
    assert.deepStrictEqual(info.config.volumes, ['/data']);
    assert.ok(reg.tokens() >= 1, 'jeton demandé au serveur d\'authentification');

    // variante absente : message clair
    process.env.DROIDNODE_CONTAINER_ARCH = 'riscv64';
    await assert.rejects(containers.inspect(ref), /n'existe pas pour ce téléphone \(linux\/riscv64\).*linux\/arm64/);
    process.env.DROIDNODE_CONTAINER_ARCH = 'arm64';

    // --- extraction ---
    await containers.pullLayers(info);
    const root = path.join(tmp, 'rootfs');
    await containers.buildRootfs(info, root);
    const rd = (p) => fs.readFileSync(path.join(root, p), 'utf8');
    assert.strictEqual(rd('srv/keep.txt'), 'keep');
    assert.ok(!fs.existsSync(path.join(root, 'srv/removed.txt')), '.wh. supprime le fichier');
    assert.ok(!fs.existsSync(path.join(root, 'opq/old.txt')), 'dossier opaque vidé');
    assert.strictEqual(rd('opq/new.txt'), 'new');
    assert.strictEqual(rd('srv/hard'), 'keep');
    assert.strictEqual(fs.readlinkSync(path.join(root, 'srv/link')), 'keep.txt');
    assert.strictEqual(rd(`deep/${'d'.repeat(120)}/file.txt`), 'long');
    assert.strictEqual(rd('escape-ct.txt'), 'nope', 'lien /: écrit à la racine DU CONTENEUR');
    assert.strictEqual(rd('escape2-ct.txt'), 'nope', '../.. bloqué à la racine du conteneur');
    assert.ok(!fs.existsSync('/escape-ct.txt') && !fs.existsSync('/escape2-ct.txt') && !fs.existsSync(path.join(tmp, 'escape3.txt')), 'rien hors du rootfs');
    assert.ok(fs.existsSync(path.join(root, 'tmp')));
    containers.rmrf(root); // dossiers en lecture seule compris
    assert.ok(!fs.existsSync(root));

    // --- volumes, ports, utilisateur ---
    const app = { name: 'ct', dir: path.join(tmp, 'ct'), container: { image: containers.imageConf(info), volumes: ['/extra', `${path.join(tmp, 'shared')}:/mnt/shared`] } };
    await containers.buildRootfs(info, containers.rootfsOf(app));
    containers.seedVolumes(app, containers.rootfsOf(app));
    assert.strictEqual(fs.readFileSync(path.join(app.dir, 'volumes/data/seed.txt'), 'utf8'), 'from-image', 'volume neuf rempli depuis l\'image');
    assert.deepStrictEqual(containers.volumes(app).map((v) => v.guest), ['/extra', '/mnt/shared', '/data']);
    assert.strictEqual(containers.resolveUser(app, 'app'), '1000:1000');
    assert.strictEqual(containers.resolveUser(app, '1000:root'), '1000:0');
    process.env.DROIDNODE_CONTAINER_REMAP = '1';
    assert.deepStrictEqual(containers.ports(app), [{ requested: 8080, port: 8080 }, { requested: 80, port: 2080 }]);
    app.container.mainPort = 80;
    assert.deepStrictEqual(containers.ports(app).map((x) => x.requested), [80, 8080], 'port principal en premier');
    delete app.container.mainPort;
    delete process.env.DROIDNODE_CONTAINER_REMAP;

    // --- lancement réel, supervisé par StackDroid (si proot est installé) ---
    if (!containers.available() || !shell) { console.log('proot absent : lancement non testé'); return; }
    const { Manager } = require('../src/manager');
    const m = new Manager();
    const v = await m.add({ name: 'demo', image: ref, env: { GREETING: 'droidnode' }, autorestart: false, start: true });
    assert.strictEqual(v.container.ready, true);
    assert.strictEqual(v.container.image.platform, 'linux/arm64');
    const logs = async (re) => { for (let i = 0; i < 50; i++) { const l = m.readLogs('demo'); if (re.test(l)) return l; await new Promise((ok) => setTimeout(ok, 100)); } throw new Error(m.readLogs('demo')); };
    await logs(/hello droidnode in \/srv/);
    await logs(/vol: from-image/);
    assert.strictEqual(fs.readFileSync(path.join(m.apps.demo.dir, 'volumes/data/file.txt'), 'utf8'), 'persisted\n');
    // terminal : la commande tourne dans le conteneur
    const { id } = await m.runCommand('demo', 'echo "in=$HOSTNAME"; read k < /srv/keep.txt; echo "$k"; echo /*');
    for (let i = 0; i < 50 && !m.job('demo', id).done; i++) await new Promise((ok) => setTimeout(ok, 100));
    const out = m.jobOutput('demo', id).out;
    assert.match(out, /in=demo/); assert.match(out, /keep/); assert.match(out, /srv/);
    // recréation : le système de fichiers repart de zéro, les volumes restent
    fs.writeFileSync(path.join(m.apps.demo.dir, 'rootfs/srv/tmp.txt'), 'x');
    await m.recreateContainer('demo');
    assert.ok(!fs.existsSync(path.join(m.apps.demo.dir, 'rootfs/srv/tmp.txt')));
    assert.ok(fs.existsSync(path.join(m.apps.demo.dir, 'volumes/data/file.txt')));
    // réglages : commande remplacée
    m.update_config('demo', { container: { cmd: 'echo custom-cmd', volumes: '/data\n/cache' } });
    await m.start('demo');
    await logs(/custom-cmd/);
    assert.deepStrictEqual(m.view('demo').container.mounts.map((x) => x.guest), ['/data', '/cache']);
    // image « système » (commande = shell interactif) : reste allumée au lieu de redémarrer en boucle
    process.env.DROIDNODE_FAKE_CGROUP = '1';
    await m.stop('demo');
    m.update_config('demo', { container: { cmd: '/bin/sh -l' } });
    assert.strictEqual(containers.interactive(m.apps.demo), true);
    await m.start('demo');
    await logs(/Image système/);
    await new Promise((r) => setTimeout(r, 1500));
    assert.strictEqual(m.runtime('demo').status, 'running', 'toujours en marche');
    assert.strictEqual(m.runtime('demo').restarts, 0);
    assert.strictEqual(m.view('demo').container.interactive, true);
    // cgroups fournis (Java, EJBCA les lisent au démarrage)
    const j2 = (await m.runCommand('demo', 'read a < /sys/fs/cgroup/memory.max; read b < /sys/fs/cgroup/memory/memory.limit_in_bytes; echo "cg=$a/$b"')).id;
    for (let i = 0; i < 50 && !m.job('demo', j2).done; i++) await new Promise((ok) => setTimeout(ok, 100));
    assert.match(m.jobOutput('demo', j2).out, new RegExp(`cg=${os.totalmem()}/${os.totalmem()}`));
    await m.stop('demo');
    assert.strictEqual(m.runtime('demo').status, 'stopped');
    m.update_config('demo', { container: { cmd: 'echo custom-cmd' } });
    assert.strictEqual(containers.interactive(m.apps.demo), false);
    delete process.env.DROIDNODE_FAKE_CGROUP;
    // sauvegarde : seulement les volumes (l'image se retélécharge)
    const { Backup } = require('../src/backup');
    const bk = await new Backup({ manager: m, network: { shares: [] }, tunnels: { conf: {} }, version: 't' }).build({ databases: false });
    assert.ok(Object.keys(bk.files.demo).includes('data/file.txt'), Object.keys(bk.files.demo).join(','));
    assert.ok(!Object.keys(bk.files.demo).some((k) => k.startsWith('rootfs') || k.startsWith('bin')), 'rootfs non sauvegardé');
    assert.strictEqual(bk.apps.demo.container.ref, ref.replace(/$/, ':latest'));
    // mise à jour : même empreinte → rien à faire
    assert.deepStrictEqual(await m.updateContainer('demo'), { updated: false });
    // supprimé sans ses données : le nom est libre, les volumes restent et sont repris par un conteneur du même nom
    await m.remove('demo');
    assert.deepStrictEqual(fs.readdirSync(path.join(process.env.DROIDNODE_HOME, 'apps/demo')), ['volumes']);
    await m.add({ name: 'demo', image: ref, autorestart: false });
    assert.strictEqual(fs.readFileSync(path.join(m.apps.demo.dir, 'volumes/data/file.txt'), 'utf8'), 'persisted\n');
    await m.remove('demo', true);
    assert.ok(!fs.existsSync(path.join(process.env.DROIDNODE_HOME, 'apps/demo')));
    assert.strictEqual(containers.cacheSize().layers, 0, 'couches inutilisées effacées');

    // --- conteneur construit depuis un dépôt Git (Dockerfile multi-étapes), puis monté sur un dossier du « téléphone » ---
    const gitserver = require('./gitserver');
    const gitm = require('../src/git');
    const dockerfile = require('../src/dockerfile');
    const work = path.join(tmp, 'gitwork'); const bareRoot = path.join(tmp, 'bare');
    fs.mkdirSync(path.join(work, 'src'), { recursive: true }); fs.mkdirSync(bareRoot);
    const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true }); fs.writeFileSync(path.join(work, f), t); };
    put('Dockerfile', [
      '# syntax=docker/dockerfile:1',
      'ARG BASE',
      'FROM ${BASE} AS builder',
      'ARG WHO=salut',
      'ENV APP_HOME=/opt/app \\',
      '    MODE=prod',
      'WORKDIR $APP_HOME',
      'COPY src/ ./src/',
      'COPY *.txt ./',
      'RUN echo "built-$WHO-$MODE" > built.txt && read l < src/a.js && echo "$l" > copy.js',
      'RUN <<EOF',
      'echo heredoc > /opt/app/here.txt',
      'EOF',
      'COPY <<EOF /opt/app/conf.ini',
      'x=1',
      'EOF',
      '',
      'FROM ${BASE}',
      'COPY --from=builder /opt/app /app',
      'COPY --chmod=755 run.sh /usr/local/bin/run',
      'ADD archive.tar.gz /arch/',
      'EXPOSE 3000',
      'VOLUME /store',
      'WORKDIR /app',
      'CMD ["/bin/sh", "/usr/local/bin/run"]',
    ].join('\n'));
    put('src/a.js', 'console.log(1)\n');
    put('notes.txt', 'notes'); put('secret.txt', 'secret'); put('.dockerignore', 'secret.txt\n');
    put('run.sh', 'read b < /app/built.txt; read h < /app/here.txt; read n < /app/notes.txt; echo "run: $b $h $n $(pwd)"; echo arch: /arch/*; [ -e /app/secret.txt ] && echo LEAK; read p < /mnt/phone/hello.txt 2>/dev/null && echo "phone: $p"; echo v1\n');
    fs.writeFileSync(path.join(work, 'archive.tar.gz'), zlib.gzipSync(tar([{ name: 'inside.txt', data: 'tar' }])));
    put('docker/Dockerfile.alt', 'FROM scratch\n');
    put('compose.yaml', 'services:\n  web:\n    build:\n      context: .\n      args:\n        BASE: ' + ref + '\n    command: /bin/sh -c "echo stack-built; read b < /app/built.txt; echo $$b"\n');
    const gitc = (...a) => execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
    gitc('init', '-q', '-b', 'main'); gitc('add', '-A'); gitc('commit', '-qm', 'init');
    const bare = gitserver.publish(bareRoot, 'proj', work);
    const gsrv = await gitserver.start(bareRoot);
    try {
      // analyse sans clone : Dockerfiles, compose, ports annoncés
      const sc = await gitm.scan(gsrv.url('proj'), { tmp: path.join(tmp, 'scan'), read: (f) => dockerfile.detect(f).dockerfiles });
      const found = dockerfile.detect(sc.files);
      assert.deepStrictEqual(found.dockerfiles, ['Dockerfile', 'docker/Dockerfile.alt']);
      assert.deepStrictEqual(found.composes, ['compose.yaml']);
      assert.deepStrictEqual(dockerfile.summary(sc.contents.Dockerfile).ports, [3000]);
      assert.ok(!fs.existsSync(path.join(tmp, 'scan')), 'clone d\'analyse effacé');

      const g = await m.add({ name: 'gitct', containerBuild: { repo: gsrv.url('proj'), args: { BASE: ref } }, autorestart: false, start: true });
      assert.strictEqual(g.container.ready, true);
      assert.ok(g.container.build && g.container.build.commit, 'commit noté');
      assert.deepStrictEqual(g.container.image.exposed, ['8080/tcp', '80/tcp', '53/udp', '3000/tcp'], 'ports de l\'image de base + EXPOSE');
      assert.deepStrictEqual(g.container.mounts.map((x) => x.guest), ['/data', '/store']);
      const glogs = async (re) => { for (let i = 0; i < 50; i++) { const l = m.readLogs('gitct'); if (re.test(l)) return l; await new Promise((ok) => setTimeout(ok, 100)); } throw new Error(m.readLogs('gitct')); };
      const out1 = await glogs(/run: built-salut-prod heredoc notes \/app/);
      assert.match(out1, /arch: \/arch\/inside\.txt/, 'ADD décompresse l\'archive');
      assert.doesNotMatch(out1, /LEAK/, '.dockerignore respecté');
      assert.match(out1, /Étape \d+\/\d+ : RUN/);
      const rootfs = containers.rootfsOf(m.apps.gitct);
      assert.strictEqual(fs.readFileSync(path.join(rootfs, 'app/conf.ini'), 'utf8'), 'x=1\n');
      assert.strictEqual(fs.statSync(path.join(rootfs, 'usr/local/bin/run')).mode & 0o777, 0o755);
      await m.stop('gitct');

      // dossier du téléphone monté dans le conteneur
      const phone = path.join(tmp, 'phone'); fs.mkdirSync(phone); fs.writeFileSync(path.join(phone, 'hello.txt'), 'coucou\n');
      const hl = require('../src/hostfs').list(tmp);
      assert.ok(hl.dirs.some((d) => d.name === 'phone'));
      m.update_config('gitct', { container: { volumes: `${phone}:/mnt/phone` } });
      assert.deepStrictEqual(m.view('gitct').container.mounts.find((x) => x.guest === '/mnt/phone'), { guest: '/mnt/phone', host: phone, named: false, ok: true });
      await m.start('gitct');
      await glogs(/phone: coucou/);
      await m.stop('gitct');

      // nouveau commit : « Mettre à jour » reconstruit
      assert.deepStrictEqual(await m.updateContainer('gitct'), { updated: false });
      put('run.sh', 'echo v2-after-pull\n'); gitc('commit', '-qam', 'v2'); gitc('push', '-q', bare, 'main');
      const up = await m.updateContainer('gitct');
      assert.strictEqual(up.updated, true);
      await m.start('gitct');
      await glogs(/v2-after-pull/);
      await m.stop('gitct');
      assert.ok(fs.existsSync(path.join(m.apps.gitct.dir, 'volumes/store')), 'volume gardé');

      // Dockerfile absent : message clair (autres Dockerfiles proposés)
      await assert.rejects(m.add({ name: 'gitbad', containerBuild: { repo: gsrv.url('proj'), dockerfile: 'nope/Dockerfile' } }), /Dockerfile trouvés : Dockerfile, docker\/Dockerfile\.alt/);
      await m.remove('gitbad', true);

      // stack depuis le dépôt : le service « build: » est construit sur le téléphone
      const { Stacks } = require('../src/stacks');
      const stacks = new Stacks(m);
      const sv = await stacks.create({ name: 'gst', repo: gsrv.url('proj'), start: false });
      assert.strictEqual(sv.git.file, 'compose.yaml');
      await stacks.creating;
      assert.strictEqual(stacks.view('gst').state, 'ready', stacks.view('gst').error);
      assert.ok(m.apps['gst-web'].container.build, 'service construit');
      await m.start('gst-web');
      const sl = async (re) => { for (let i = 0; i < 50; i++) { const l = m.readLogs('gst-web'); if (re.test(l)) return l; await new Promise((ok) => setTimeout(ok, 100)); } throw new Error(m.readLogs('gst-web')); };
      await sl(/stack-built[\s\S]*built-salut-prod/);
      // mise à jour : git pull, docker-compose.yml du dépôt relu, service reconstruit et relancé
      put('compose.yaml', fs.readFileSync(path.join(work, 'compose.yaml'), 'utf8').replace('stack-built', 'stack-v2').replace('        BASE:', '        WHO: ciao\n        BASE:'));
      gitc('commit', '-qam', 'v3'); gitc('push', '-q', bare, 'main');
      await stacks.update('gst'); while (stacks.work.gst) await new Promise((ok) => setTimeout(ok, 50));
      assert.strictEqual(stacks.view('gst').error, null); assert.deepStrictEqual(stacks.view('gst').last.results, { web: { updated: true } });
      await sl(/stack-v2[\s\S]*built-ciao-prod/);
      await stacks.remove('gst', { files: true });
      await m.remove('gitct', true);
      console.log('conteneur construit depuis Git (Dockerfile) + dossier monté : OK');
    } finally { gsrv.close(); }
    await m.shutdown();
    console.log('conteneur lancé avec proot : OK');
  } finally {
    reg.srv.close();
  }
})().then(() => { fs.rmSync(tmp, { recursive: true, force: true }); console.log('containers OK'); }, (e) => { console.error(e); process.exit(1); });
