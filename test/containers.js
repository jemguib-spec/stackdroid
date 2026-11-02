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
    await m.remove('demo', true);
    assert.ok(!fs.existsSync(path.join(process.env.DROIDNODE_HOME, 'apps/demo')));
    assert.strictEqual(containers.cacheSize().layers, 0, 'couches inutilisées effacées');
    await m.shutdown();
    console.log('conteneur lancé avec proot : OK');
  } finally {
    reg.srv.close();
  }
})().then(() => { fs.rmSync(tmp, { recursive: true, force: true }); console.log('containers OK'); }, (e) => { console.error(e); process.exit(1); });
