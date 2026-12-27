'use strict';
// Tests unitaires : lecture de .env, mot de passe des partages, mesures /proc, bus d'événements, notes de version.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DROIDNODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-units-'));

// ---------- .env ----------
const dotenv = require('../src/dotenv');
assert.deepStrictEqual(dotenv.parse([
  '# commentaire', 'A=1', 'export B = deux # fin de ligne', 'C="x\\ny"', "D='brut \\n'", 'E=', 'F="sur', 'deux lignes"', 'G=a=b', 'H="avec # dièse"', '  I = espaces  ',
].join('\r\n')), { A: '1', B: 'deux', C: 'x\ny', D: 'brut \\n', E: '', F: 'sur\ndeux lignes', G: 'a=b', H: 'avec # dièse', I: 'espaces' });
console.log('✔ .env : guillemets, export, commentaires, valeurs vides et multilignes');

// ---------- mot de passe ----------
const { hashPassword, checkAuth } = require('../src/network');
const auth = hashPassword('s3cr3t é');
const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
const cache = new Set();
assert.ok(checkAuth(auth, basic('nimporte', 's3cr3t é'), cache));
assert.ok(cache.size === 1 && checkAuth(auth, basic('nimporte', 's3cr3t é'), cache), 'cache');
assert.ok(!checkAuth(auth, basic('x', 'faux'), cache));
assert.ok(!checkAuth(auth, 'Bearer abc', cache) && !checkAuth(auth, undefined, cache) && !checkAuth(auth, 'Basic !!!', cache));
assert.ok(!checkAuth({ ...auth, user: 'moi' }, basic('toi', 's3cr3t é')) && checkAuth({ ...auth, user: 'moi' }, basic('moi', 's3cr3t é')));
assert.ok(!JSON.stringify(auth).includes('s3cr3t'));
console.log('✔ mot de passe : empreinte scrypt, utilisateur libre ou imposé, cache');

// ---------- mesures /proc ----------
const { Stats } = require('../src/stats');
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'const a=[];setInterval(()=>{for(let i=0;i<2e6;i++)a[i%1000]=i*i},1)']);
const st = new Stats();
(async () => {
  try {
    st.sample({ busy: child.pid });
    await new Promise((r) => setTimeout(r, 1200));
    st.sample({ busy: child.pid });
    const s = st.get('busy');
    assert.ok(s && s.cpu > 20, `CPU d'une boucle active (${s && s.cpu} %)`);
    assert.ok(s.rssMb > 10, `mémoire (${s.rssMb} Mo)`);
    assert.strictEqual(s.history.length, 1);
    st.sample({});
    assert.strictEqual(st.get('busy'), null, 'app arrêtée oubliée');
    assert.ok(st.system().cpus >= 1);
    console.log(`✔ mesures /proc : ${s.cpu} % CPU, ${s.rssMb} Mo`);
  } finally { child.kill(); }

  // ---------- bus d'événements ----------
  const bus = require('../src/events');
  const seen = [];
  bus.on('event', (e) => seen.push(e));
  for (let i = 0; i < 250; i++) bus.emitEvent('t', 'a', `m${i}`, { notify: i === 249 });
  const r = bus.since(240);
  assert.strictEqual(r.last, 250);
  assert.deepStrictEqual(r.events.map((e) => e.id), [241, 242, 243, 244, 245, 246, 247, 248, 249, 250]);
  assert.strictEqual(bus.list.length, 200, '200 gardés');
  assert.ok(seen.length === 250 && seen[249].notify);
  console.log('✔ bus d’événements : numérotation, historique borné, lecture « après »');

  // ---------- notes de version ----------
  const text = fs.readFileSync(path.join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  const top = text.match(/^## (\d+\.\d+\.\d+)/m);
  assert.ok(top, 'CHANGELOG : une section « ## x.y.z »');
  assert.strictEqual(top[1], require('../package.json').version, 'la 1re section du CHANGELOG correspond à package.json');
  console.log(`✔ CHANGELOG à jour (${top[1]})`);
  fs.rmSync(process.env.DROIDNODE_HOME, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exitCode = 1; });

// ---------- dossier du téléphone modifié pendant sa copie ----------
const dossier = (async () => {
  const sources = require('../src/sources'); const { Manager } = require('../src/manager');
  const from = path.join(process.env.DROIDNODE_HOME, 'tel'); const to = path.join(process.env.DROIDNODE_HOME, 'copie'); fs.mkdirSync(from);
  fs.writeFileSync(path.join(from, 'a.js'), '1'); fs.writeFileSync(path.join(from, 'extra.txt'), 'x');
  const app = { source: { type: 'local', path: from } }; const syncDir = sources.syncDir;
  sources.syncDir = (a, b) => { const r = syncDir(a, b); fs.rmSync(path.join(from, 'extra.txt'), { force: true }); return r; }; // supprimé juste après sa copie
  const fake = { get: () => app, sys() {}, save() {} };
  try { await Manager.prototype.fetchSource.call(fake, 'l', to); } finally { sources.syncDir = syncDir; }
  assert.notStrictEqual(app.source.signature, sources.signature(from), 'changement vu à la vérification suivante');
  await Manager.prototype.fetchSource.call(fake, 'l', to); assert.ok(!fs.existsSync(path.join(to, 'extra.txt')));
  console.log('✔ dossier du téléphone : un changement pendant la copie est repris ensuite');
})();
dossier.catch((e) => { console.error('✖', e.stack); process.exitCode = 1; });
