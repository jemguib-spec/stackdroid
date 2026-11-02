'use strict';
// Installateur de paquets Termux (src/termux_install.py) sur un faux dépôt local : dépendances,
// réécriture du préfixe (binaires, scripts, liens), fichiers existants conservés, état, ré-exécution.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { execFileSync, spawnSync, execFile } = require('child_process');
const pexec = (f, a, o) => new Promise((res, rej) => execFile(f, a, o, (e, out, err) => (e ? rej(new Error(`${e.message}\n${out}${err}`)) : res(out))));

if (spawnSync('dpkg-deb', ['--version']).status !== 0) { console.log('↷ test installateur ignoré (dpkg-deb absent)'); process.exit(0); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-tpkg-'));
const OLD = '/data/data/com.termux/files/usr';
const repo = path.join(tmp, 'repo'); fs.mkdirSync(path.join(repo, 'pool'), { recursive: true });
fs.mkdirSync(path.join(repo, 'dists/stable/main/binary-x86_64'), { recursive: true });

function deb(name, version, depends, files) {
  const root = path.join(tmp, 'build', name);
  fs.mkdirSync(path.join(root, 'DEBIAN'), { recursive: true });
  fs.writeFileSync(path.join(root, 'DEBIAN/control'), `Package: ${name}\nVersion: ${version}\nArchitecture: x86_64\nMaintainer: t\nDescription: t\n${depends ? `Depends: ${depends}\n` : ''}`);
  for (const [rel, f] of Object.entries(files)) {
    const p = path.join(root, OLD.slice(1), rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (f.link) fs.symlinkSync(f.link, p); else { fs.writeFileSync(p, f.data); fs.chmodSync(p, f.mode || 0o644); }
  }
  const out = path.join(repo, 'pool', `${name}.deb`);
  execFileSync('dpkg-deb', ['-Zxz', '--root-owner-group', '-b', root, out], { stdio: 'ignore' });
  return `Package: ${name}\nVersion: ${version}\nArchitecture: x86_64\n${depends ? `Depends: ${depends}\n` : ''}Filename: pool/${name}.deb\nSize: ${fs.statSync(out).size}\n`;
}
const index = [
  deb('outil', '1.0', 'libfoo, termux-tools', {
    'bin/outil': { data: `#!${OLD}/bin/sh\necho "outil ok $(cat ${OLD}/share/outil/data)"\n`, mode: 0o755 },
    'share/outil/data': { data: 'données' },
    'bin/outil-lien': { link: `${OLD}/bin/outil` },
  }),
  deb('libfoo', '2.0', '', { 'lib/libfoo.so': { data: Buffer.concat([Buffer.from('\x7fELF....'), Buffer.from(`${OLD}/lib\0`)]) }, 'lib/existant.txt': { data: 'du paquet' } }),
].join('\n');
fs.writeFileSync(path.join(repo, 'dists/stable/main/binary-x86_64/Packages'), index);

const srv = http.createServer((q, r) => { const f = path.join(repo, decodeURIComponent(q.url)); fs.createReadStream(f).on('error', () => { r.statusCode = 404; r.end(); }).pipe(r); });
srv.listen(0, '127.0.0.1', async () => {
  try {
    const prefix = fs.mkdtempSync('/tmp/dnp-'); // court : le préfixe doit tenir en 31 octets
    fs.mkdirSync(path.join(prefix, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(prefix, 'lib/existant.txt'), 'livré avec l\'APK');
    // nouveau préfixe de même longueur, propre au test
    const NEW = (prefix + '/'.repeat(64)).slice(0, OLD.length);
    assert(NEW.startsWith(prefix) && NEW.length === OLD.length, 'préfixe de test trop long');
    const run = () => pexec('python3', [path.join(__dirname, '..', 'src', 'termux_install.py'), '--prefix', prefix, '--arch', 'x86_64',
      '--state', path.join(tmp, 'state.json'), '--repo', `http://127.0.0.1:${srv.address().port}`, '--new-prefix', NEW, 'outil'], { encoding: 'utf8', env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' } });
    const out = await run();
    assert.match(out, /2 paquet\(s\) à installer/);
    assert(!/termux-tools/.test(out.split('\n')[1] || ''), 'termux-tools ignoré');
    assert.strictEqual(execFileSync(path.join(prefix, 'bin/outil'), { encoding: 'utf8' }).trim(), 'outil ok données');
    assert.strictEqual(execFileSync(path.join(prefix, 'bin/outil-lien'), { encoding: 'utf8' }).trim(), 'outil ok données');
    assert(fs.readFileSync(path.join(prefix, 'lib/libfoo.so')).includes(Buffer.from(`${NEW}/lib\0`)), 'préfixe réécrit dans le binaire');
    assert.strictEqual(fs.readFileSync(path.join(prefix, 'lib/existant.txt'), 'utf8'), 'livré avec l\'APK');
    const st = JSON.parse(fs.readFileSync(path.join(tmp, 'state.json'), 'utf8'));
    assert.deepStrictEqual(Object.keys(st.packages).sort(), ['libfoo', 'outil']);
    assert.match(await run(), /Déjà installé/);
    console.log('✔ installateur Termux : dépendances, préfixe réécrit, scripts et liens, fichiers de l\'APK gardés');
  } catch (e) { console.error(e); process.exitCode = 1; } finally { srv.close(); }
});
