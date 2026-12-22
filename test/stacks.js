'use strict';
// Stacks : modifier le docker-compose.yml d'une stack en place, la mettre à jour, réutiliser le nom d'une
// app ou d'une stack supprimée — toujours sans perdre les volumes. Vrais conteneurs (proot) et faux
// registre local ; sans proot, seules les comparaisons de fichiers sont testées.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const assert = require('assert');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-st-'));
const HOME = path.join(tmp, 'home');
process.env.DROIDNODE_HOME = HOME;
process.env.DROIDNODE_CONTAINER_ARCH = 'arm64';
process.env.DROIDNODE_STACK_WAIT_MS = '200';
const containers = require('../src/containers');
const { Manager } = require('../src/manager');
const { Stacks, MASK } = require('../src/stacks');

// ---------- images : le /bin/sh de cette machine + un fichier qui dit la version ----------
const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
function tar(entries) {
  const out = [];
  for (const e of entries) {
    const data = Buffer.from(e.data || ''); const h = Buffer.alloc(512);
    h.write(e.name, 0, 100); h.write("0000755" + '\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write((e.dir ? 0 : data.length).toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write(e.dir ? '5' : '0', 156); h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0; for (const b of h) sum += b; h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    out.push(h); if (!e.dir) out.push(data, pad(data.length));
  }
  return Buffer.concat([...out, Buffer.alloc(1024)]);
}
function shell() {
  const sh = fs.realpathSync('/bin/sh');
  const slp = fs.realpathSync('/bin/sleep');
  const libs = [...new Set([sh, slp].flatMap((f) => execFileSync('ldd', [f], { encoding: 'utf8' }).match(/\/[^\s):]+/g) || []))].filter((l) => l !== sh && l !== slp);
  const files = [['/bin/sh', sh], ['/bin/sleep', slp], ...libs.map((l) => [l, fs.realpathSync(l)])]; const dirs = new Set(['etc']); const out = [];
  for (const [d] of files) { const p = d.split('/').filter(Boolean); for (let i = 1; i < p.length; i++) dirs.add(p.slice(0, i).join('/')); }
  for (const d of dirs) out.push({ name: d + '/', dir: true });
  for (const [d, f] of files) out.push({ name: d.slice(1), data: fs.readFileSync(f) });
  return out;
}
const sha = (b) => 'sha256:' + crypto.createHash('sha256').update(b).digest('hex');
const blobs = new Map(); const tags = {}; let slow = 0;
const put = (b) => { const d = sha(b); blobs.set(d, b); return d; };
function publish(tag, version, base) {
  const layers = [base, tar([{ name: 'version', data: version + '\n' }])].map((t) => { const gz = zlib.gzipSync(t); return { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: put(gz), size: gz.length }; });
  const cfg = Buffer.from(JSON.stringify({ architecture: 'arm64', os: 'linux', config: { Cmd: ['/bin/sh', '-c', 'read v < /version; echo "version=$v mode=$MODE"; echo "$v" >> /data/journal; exec /bin/sleep 600'] }, rootfs: { type: 'layers', diff_ids: [] } }));
  tags[tag] = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: put(cfg), size: cfg.length }, layers }));
  blobs.set(sha(tags[tag]), tags[tag]);
}
const srv = http.createServer(async (q, r) => {
  let m = q.url.match(/^\/v2\/t\/app\/manifests\/(.+)$/);
  if (m) { const b = tags[m[1]] || blobs.get(m[1]); if (!b) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'Content-Type': 'application/vnd.oci.image.manifest.v1+json', 'Docker-Content-Digest': sha(b) }); return r.end(b); }
  m = q.url.match(/^\/v2\/t\/app\/blobs\/(.+)$/);
  if (slow) await new Promise((ok) => setTimeout(ok, slow));
  if (m && blobs.has(m[1])) return r.end(blobs.get(m[1]));
  r.writeHead(404); r.end();
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (t) => console.log('✔ ' + t);

(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const img = (t) => `127.0.0.1:${srv.address().port}/t/app:${t}`;
  const m = new Manager(); const st = new Stacks(m);
  if (!containers.available()) { console.log('proot absent : stacks non testées'); srv.close(); return; }
  const base = tar(shell()); publish('1', 'un', base); publish('2', 'deux', base); publish('move', 'a', base);
  const done = async (n) => { for (let i = 0; i < 300 && (st.busy[n] || st.work[n]); i++) await sleep(50); return st.view(n); };
  const sees = async (app, re) => { for (let i = 0; i < 80; i++) { if (m.apps[app] && re.test(m.readLogs(app))) return; await sleep(100); } throw new Error(`${app} : ${re} absent\n${m.apps[app] && m.readLogs(app).slice(-1500)}`); };
  const pid = (app) => m.rt[app] && m.rt[app].pid;
  const journal = (d) => fs.readFileSync(path.join(HOME, d, 'journal'), 'utf8');
  const A = (n) => `apps/${n}/volumes/data`;

  // ---------- modifier le fichier ----------
  const yml = (web, extra = '') => `services:\n  web:\n    image: ${img(web)}\n    environment: { MODE: "\${PW}" }\n    volumes: [w:/data]\n  db:\n    image: ${img('1')}\n    volumes: [d:/data]\n${extra}volumes: { w: {}, d: {} }\n`;
  await st.create({ name: 's', compose: yml('1'), variables: { PW: 'secret1' } }); await st.creating;
  await sees('s-web', /version=un mode=secret1/); await sees('s-db', /version=un/);
  assert.strictEqual(st.view('s').variables.PW, MASK);
  m.update_config('s-web', { env: { ...m.apps['s-web'].env, AJOUT: 'main' } });
  const db = pid('s-db');
  // aperçu : rien n'est touché
  let p = st.preview('s', { compose: yml('2') });
  assert.deepStrictEqual(p.services.map((x) => [x.service, x.state, x.what]), [['web', 'changed', ['image']], ['db', 'same', []]]);
  // image inexistante, YAML cassé, variable absente : refusés, la stack continue
  const web = pid('s-web');
  await assert.rejects(st.edit('s', { compose: yml('nope') }), /« web »/);
  await assert.rejects(st.edit('s', { compose: 'services: [' }), /illisible/);
  await assert.rejects(st.edit('s', { compose: yml('2') + 'x-a: ${NEUF}\n' }), /NEUF/);
  assert.strictEqual(pid('s-web'), web); assert.strictEqual(st.get('s').compose, yml('1'));
  await st.edit('s', { compose: yml('2'), variables: { PW: MASK } });
  let v = await done('s'); assert.strictEqual(v.error, null); assert.deepStrictEqual(v.last.results, { web: { updated: true } });
  await sees('s-web', /version=deux mode=secret1/);
  assert.strictEqual(pid('s-db'), db, 'service inchangé : pas redémarré');
  assert.strictEqual(m.apps['s-web'].env.AJOUT, 'main', 'réglage fait à la main gardé');
  assert.strictEqual(journal(A('s-web')), 'un\ndeux\n', 'données gardées');
  ok('YAML modifié : seul le service changé est recréé, données, secrets et réglages gardés, erreurs refusées avant');

  // service ajouté qui partage un volume existant, service renommé : les données suivent
  await st.edit('s', { compose: yml('2', `  lit:\n    image: ${img('1')}\n    volumes: [w:/data]\n`) });
  v = await done('s'); assert.strictEqual(v.error, null); assert.deepStrictEqual(v.last.results, { web: { updated: true }, lit: { added: true } });
  await sees('s-lit', /version=un/);
  await sleep(300); assert.match(journal('stacks/s/volumes/w'), /^un\ndeux\n/, 'volume devenu partagé : données déplacées');
  assert.match(fs.readFileSync(path.join(HOME, 'apps/s-db/.droidnode/hosts'), 'utf8'), / lit/, 'le nouveau service est joignable par son nom');
  await st.edit('s', { compose: yml('2').replace('  db:', '  base:') });
  v = await done('s'); assert.strictEqual(v.error, null);
  assert.ok(!m.apps['s-lit'] && !m.apps['s-db'] && m.apps['s-base']);
  await sees('s-base', /version=un/); await sleep(300);
  assert.strictEqual(journal(A('s-base')), 'un\nun\n', 'service renommé : son volume nommé le suit');
  assert.match(journal(A('s-web')), /^un\ndeux\n/, 'volume plus partagé : données revenues');
  // stack arrêtée : la modification ne l'allume pas
  await st.stop('s'); await st.edit('s', { compose: yml('1').replace('  db:', '  base:') }); await done('s');
  assert.strictEqual(st.view('s').running, 0); assert.strictEqual(m.apps['s-web'].container.ref, img('1'));
  ok('volumes partagés, renommés ou non : les données suivent ; une stack arrêtée le reste');

  // ---------- mise à jour ----------
  await st.create({ name: 'u', compose: `services:\n  a:\n    image: ${img('move')}\n    volumes: [w:/data]\n  b:\n    image: ${img('1')}\n    volumes: [w2:/data]\n` }); await st.creating;
  await sees('u-a', /version=a/); const b = pid('u-b');
  publish('move', 'b', base);
  await st.update('u'); v = await done('u');
  assert.deepStrictEqual(v.last.results, { a: { updated: true }, b: { same: true } }); assert.strictEqual(pid('u-b'), b);
  await sees('u-a', /version=b/); await sleep(300); assert.strictEqual(journal(A('u-a')), 'a\nb\n');
  await st.update('u', { force: true }); v = await done('u');
  assert.deepStrictEqual(v.last.results, { a: { updated: true }, b: { updated: true } }); assert.notStrictEqual(pid('u-b'), b);
  const keep = tags.move; delete tags.move;
  await st.update('u'); v = await done('u'); assert.ok(v.last.results.a.error && /^a : /.test(v.error), 'échec affiché'); assert.strictEqual(v.running, 2, 'l\'ancienne version tourne toujours');
  tags.move = keep;
  ok('mise à jour : nouvelle image retéléchargée, données gardées, « tout reconstruire », échec signalé');

  // ---------- même nom après suppression ----------
  await st.remove('u'); assert.ok(st.leftovers('u'));
  const two = `services:\n  a:\n    image: ${img('1')}\n    volumes: [w:/data]\n  b:\n    image: ${img('2')}\n`;
  await st.create({ name: 'u', compose: two }); await st.creating; assert.strictEqual(st.view('u').error, null);
  await sees('u-a', /version=un/); await sleep(300); assert.match(journal(A('u-a')), /^a\nb\n/, 'anciennes données reprises');
  await st.remove('u'); await st.create({ name: 'u', compose: two, fresh: true }); await st.creating;
  await sees('u-a', /version=un/); await sleep(300); assert.strictEqual(journal(A('u-a')), 'un\n', 'reparti de zéro');
  assert.ok(fs.readdirSync(path.join(HOME, 'deleted')).some((x) => x.startsWith('u-a-')), 'anciennes données mises de côté');
  // supprimée pendant sa création : pas de conteneur orphelin, nom libre tout de suite
  await st.remove('u', { files: true }); containers.rmrf(containers.BLOBS); fs.mkdirSync(containers.BLOBS, { recursive: true });
  slow = 700; await st.create({ name: 'u', compose: two }); await sleep(200); await st.remove('u', { files: true });
  await st.create({ name: 'u', compose: two }); assert.ok(m.apps['u-a'], 'visible tout de suite');
  await st.creating; slow = 0;
  assert.strictEqual(st.view('u').state, 'ready', st.view('u').error); assert.strictEqual(st.view('u').total, 2);
  await sees('u-b', /version=deux/);
  await st.remove('u', { files: true }); await sleep(200);
  assert.deepStrictEqual(Object.keys(m.apps).filter((x) => x.startsWith('u-')), []);
  // conteneurs supprimés un par un : la stack vide ne bloque plus son nom
  await st.create({ name: 'u', compose: two }); await st.creating;
  await m.remove('u-a', true); await m.remove('u-b', true);
  await st.create({ name: 'u', compose: two }); await st.creating; assert.strictEqual(st.view('u').state, 'ready');
  // app seule, supprimée pendant son téléchargement puis recréée
  await st.remove('u', { files: true }); containers.rmrf(containers.BLOBS); fs.mkdirSync(containers.BLOBS, { recursive: true });
  slow = 500; const first = m.add({ name: 'solo', image: img('1') }); first.catch(() => {}); await sleep(150);
  await m.remove('solo', true); const again = m.add({ name: 'solo', image: img('2'), start: true }); await sleep(20); assert.ok(m.view('solo').busy);
  await again; slow = 0; await assert.rejects(first, /supprimé/); await sees('solo', /version=deux/);
  ok('nom réutilisable aussitôt : stack ou app supprimée, même en pleine création, données au choix');
  await m.shutdown(); srv.close();
  console.log('stacks OK');
})().then(() => { containers.rmrf(tmp); process.exit(0); }, (e) => { console.error('✖', e.stack || e); process.exit(1); });
