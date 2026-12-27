'use strict';
// Nouvelle version de StackDroid : annonce, téléchargement repris après une coupure, fichier abîmé refusé, et
// surtout version signée avec une autre clé signalée AVANT le téléchargement (faux GitHub local).
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-update-'));
const HOME = path.join(tmp, 'home'); fs.mkdirSync(HOME);
const DIR = path.join(tmp, 'apk');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** APK minimal : contenu, bloc de signature v2 contenant ce certificat, répertoire du zip. */
function apk(cert, size = 3 << 20) {
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const lp = (...x) => { const b = Buffer.concat(x); return Buffer.concat([u32(b.length), b]); };
  const signed = lp(lp(lp(u32(0x0103), lp(Buffer.alloc(32, 7)))), lp(lp(cert)), lp());
  const value = lp(lp(signed, lp(), lp()));
  const pad = Buffer.concat([u64(4 + 100), u32(0x42726577), Buffer.alloc(100)]);
  const pairs = Buffer.concat([pad, u64(4 + value.length), u32(0x7109871a), value]);
  const len = u64(pairs.length + 24);
  const block = Buffer.concat([len, pairs, len, Buffer.from('APK Sig Block 42')]);
  const body = crypto.randomBytes(size); const cd = Buffer.alloc(500, 1);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(body.length + block.length, 16);
  return Buffer.concat([body, block, cd, end]);
}

const MINE = Buffer.from('ma clé'); const OTHER = Buffer.from('autre clé');
const gh = { version: '9.9.9', file: apk(MINE), sent: 0, cut: 0, corrupt: false, assets: true, slow: 0 };
const ABI = { arm64: 'arm64-v8a', arm: 'armeabi-v7a', x64: 'x86_64' }[process.arch];
const server = http.createServer(async (q, r) => {
  const base = `http://127.0.0.1:${server.address().port}`;
  if (q.url === '/release') {
    r.setHeader('content-type', 'application/json');
    r.end(JSON.stringify({ name: `StackDroid ${gh.version} (dernière version)`, html_url: `${base}/page`, body: '## 9.9.9 — 2027-01-01\n\n- **Du nouveau** partout\n- Autre chose\n\n---\nInstallez **x.apk**\n- pas une nouveauté',
      assets: gh.assets ? [{ name: 'stackdroid-autre.apk', size: 1, digest: 'sha256:00', browser_download_url: `${base}/non` }, { name: `stackdroid-${ABI}.apk`, size: gh.file.length, digest: `sha256:${sha(gh.file)}`, browser_download_url: `${base}/apk` }] : [] }));
    return;
  }
  const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || ''); const from = m ? Number(m[1]) : 0; const to = m && m[2] ? Number(m[2]) + 1 : gh.file.length;
  let data = gh.file.subarray(from, to);
  if (gh.corrupt && to === gh.file.length && data.length > 1e6) { data = Buffer.from(data); data[10] ^= 255; }
  r.writeHead(m ? 206 : 200, { 'content-length': data.length });
  if (gh.cut && data.length > 1e6) { gh.cut--; data = data.subarray(0, 1 << 20); r.write(data, () => setTimeout(() => r.destroy(), 50)); gh.sent += data.length; return; }
  gh.sent += data.length;
  if (gh.slow && data.length > 1e6) { r.write(data.subarray(0, 1 << 20)); await sleep(gh.slow); r.end(data.subarray(1 << 20)); return; }
  r.end(data);
});

(async () => {
  let d;
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.DROIDNODE_HOME = HOME; process.env.DROIDNODE_UPDATE_DIR = DIR; process.env.DROIDNODE_UPDATE_API = `http://127.0.0.1:${server.address().port}/release`;
    const { Updater, newer } = require('../src/update');
    const bus = require('../src/events'); const events = []; bus.on('event', (e) => events.push(e.type));
    const make = (o = {}) => new Updater({ version: '1.14.0', android: true, certs: sha(MINE), ...o });
    const done = async (u) => { for (let i = 0; i < 400 && u.job && u.job.state === 'running'; i++) await sleep(25); return u.view(); };

    assert.ok(newer('1.10.0', '1.9.11')); assert.ok(!newer('1.9.11', '1.10.0')); assert.ok(!newer('1.14.0', '1.14.0'));
    let u = make({ version: '9.9.9' }); let v = await u.check();
    assert.strictEqual(v.available, false); await assert.rejects(u.download(), /déjà à jour/); assert.deepStrictEqual(events, []);
    console.log('✔ à jour : rien d\'annoncé');

    u = make(); v = await u.check();
    assert.strictEqual(v.available, true); assert.strictEqual(v.blocked, false); assert.strictEqual(v.latest.size, gh.file.length);
    assert.deepStrictEqual(v.latest.notes, ['Du nouveau partout', 'Autre chose']);
    assert.ok(gh.sent < 100000, 'la signature est lue sans télécharger l\'APK');
    await u.check(); await make().check();
    assert.deepStrictEqual(events, ['stackdroid-update'], 'une seule notification par version');
    console.log('✔ nouvelle version : annoncée une fois, nouveautés, signature lue à distance');

    gh.cut = 2; gh.sent = 0; await u.download(); v = await done(u);
    assert.strictEqual(v.ready, true, JSON.stringify(v)); assert.strictEqual(sha(fs.readFileSync(v.path)), sha(gh.file)); assert.strictEqual(v.job, null);
    assert.ok(gh.sent <= gh.file.length, 'la partie déjà reçue n\'est pas retéléchargée');
    assert.strictEqual(events.at(-1), 'stackdroid-ready');
    v = await make().check(); assert.strictEqual(v.ready, true, 'retrouvé après un redémarrage');
    console.log('✔ téléchargement : coupures reprises, fichier contrôlé, gardé après un redémarrage');

    await make({ version: '9.9.9' }).check(); assert.deepStrictEqual(fs.readdirSync(DIR), []);
    console.log('✔ version installée : le fichier téléchargé est effacé');

    gh.corrupt = true; u = make(); await u.check(); await u.download(); v = await done(u);
    assert.strictEqual(v.ready, false); assert.match(v.job.error, /abîmé/); assert.deepStrictEqual(fs.readdirSync(DIR), []); gh.corrupt = false;
    gh.slow = 1500; await u.download(); await sleep(400); u.cancel(); v = await done(u); gh.slow = 0;
    assert.strictEqual(v.job.state, 'cancelled'); assert.strictEqual(v.job.error, null); assert.strictEqual(v.ready, false);
    gh.assets = false; u = make(); v = await u.check(); assert.strictEqual(v.latest.published, false); await assert.rejects(u.download(), /en cours de publication/); gh.assets = true;
    console.log('✔ fichier abîmé effacé, annulation, publication en cours');

    // ---------- autre clé : jamais proposée ----------
    gh.file = apk(OTHER); gh.version = '9.9.10'; gh.sent = 0; events.length = 0; u = make(); v = await u.check();
    assert.strictEqual(v.blocked, true); assert.ok(gh.sent < 100000); assert.deepStrictEqual(events, [], 'pas de notification');
    await assert.rejects(u.download(), /autre clé/); assert.strictEqual(u.view().ready, false);
    console.log('✔ autre clé de signature : signalée avant le téléchargement, installation jamais proposée');

    // ---------- API et interface ----------
    const PORT = 18740; const base = `http://127.0.0.1:${PORT}`; const auth = { Authorization: 'Bearer maj' };
    fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: 'maj' }));
    gh.file = apk(MINE); gh.version = '9.9.9';
    d = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, DROIDNODE_ANDROID: '1', DROIDNODE_CERTS: sha(MINE) }, stdio: 'ignore' });
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/api/info`, { headers: auth })).ok) break; } catch (_) { /* pas encore prêt */ } await sleep(100); }
    assert.strictEqual((await fetch(`${base}/api/update`)).status, 401);
    v = await (await fetch(`${base}/api/update/check`, { method: 'POST', headers: auth })).json(); assert.strictEqual(v.available, true);
    await ui(base);
    console.log('\nMise à jour de StackDroid : tous les tests passent.');
  } catch (e) { console.error('✖', e.stack || e.message); process.exitCode = 1; } finally {
    if (d) await new Promise((r) => { d.once('exit', r); d.kill('SIGTERM'); });
    server.close(); server.closeAllConnections(); fs.rmSync(tmp, { recursive: true, force: true });
  }
})();

async function ui(base) {
  let br; try { br = await require('playwright').chromium.launch(); } catch (_) { console.log('- interface : navigateur absent, partie sautée'); return; }
  try {
    const p = await br.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 }); const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.setDefaultTimeout(8000);
    // pont Android simulé
    await p.addInitScript(() => { localStorage.setItem('dn_welcome', '1'); window.calls = []; window.DroidNodeApp = { token: () => 'maj', isBootEnabled: () => true, isMetered: () => true, takeLaunch: () => '', syncShortcuts() {}, installUpdate: (f) => { window.calls.push(f); setTimeout(() => window.dnUpdate({ state: 'confirm', message: '' }), 100); } }; });
    const shot = async (n) => { if (process.env.SHOTS) { await p.waitForTimeout(400); await p.screenshot({ path: path.join(process.env.SHOTS, `${n}.png`) }); } };
    await p.goto(`${base}/#token=maj`); await p.waitForSelector('#updGo'); await shot('bandeau');
    for (const width of [1174, 800, 390, 340]) { await p.setViewportSize({ width, height: 844 }); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#updGo').getBoundingClientRect().height < 50), `bandeau à ${width} px`); }
    await p.setViewportSize({ width: 390, height: 844 });
    await p.click('#updGo'); await p.waitForSelector('#uGet'); assert.match(await p.textContent('#dlgB'), /réseau mobile[\s\S]*Du nouveau partout/); await shot('ecran');
    gh.slow = 1500; await p.click('#uGet'); await p.waitForSelector('#uStop'); await shot('telechargement');
    await p.waitForFunction(() => window.calls.length === 1); gh.slow = 0; assert.match(await p.evaluate(() => window.calls[0]), /stackdroid-9\.9\.9-.*\.apk$/);
    await p.waitForFunction(() => /Confirmez dans la fenêtre/.test(document.querySelector('#dlgB').textContent)); assert.ok(await p.isDisabled('#uInstall'));
    await p.evaluate(() => window.dnUpdate({ state: 'cancelled', message: '' })); assert.ok(await p.isEnabled('#uInstall')); assert.match(await p.textContent('#dlgB'), /Rien n’a changé/);
    await p.click('#uInstall'); await p.waitForFunction(() => window.calls.length === 2);
    await p.click('#dlgX'); await p.waitForTimeout(400); assert.strictEqual(await p.textContent('#updGo'), 'Installer');
    await p.click('#updHide'); assert.strictEqual(await p.locator('#updGo').count(), 0);
    await p.click('[data-v=settings]'); assert.match(await p.textContent('.rowb[data-go=update]'), /9\.9\.9 prête à installer/); await shot('reglages');
    gh.file = apk(OTHER); gh.version = '9.9.10'; await p.evaluate(() => api('POST', '/api/update/check')); await p.evaluate(() => refresh());
    await p.click('.rowb[data-go=update]'); await p.waitForSelector('.warnbox'); assert.match(await p.textContent('#dlgB'), /Ne désinstallez pas/);
    assert.strictEqual(await p.locator('#uGet,#uInstall').count(), 0); await shot('autre-cle');
    await p.click('#dlgX'); await p.waitForTimeout(400); await p.click('[data-v=apps]'); assert.strictEqual(await p.locator('#updGo').count(), 0, 'pas de bandeau pour une version impossible à installer');
    assert.deepStrictEqual(errs, []);
    console.log('✔ interface : bandeau, téléchargement puis installation enchaînés, annulation, autre clé expliquée');
  } finally { await br.close(); }
}
