'use strict';
// Sauvegarde complète de la semaine : quand elle part, ce qu'elle garde, et son envoi (Wi-Fi ou réseau mobile).
// L'heure, la prise et le réseau sont simulés ; la copie et le stockage WebDAV sont réels.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-autofull-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home'); process.env.DROIDNODE_USER_HOME = path.join(tmp, 'perso');
for (const d of ['home/apps/site', 'perso']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
const HOME = process.env.DROIDNODE_HOME; const DIR = path.join(HOME, 'backups');
fs.writeFileSync(path.join(HOME, 'apps', 'site', 'a.txt'), 'contenu');

const { FullBackup } = require('../src/fullbackup');
const { AutoBackup, plugged, wifi } = require('../src/autobackup');
const cloud = require('../src/cloud');
const bus = require('../src/events');
const runtime = { status: 'stopped' };
const manager = { apps: { site: { dir: path.join(HOME, 'apps', 'site') } }, held: new Set(), save() {}, runtime: () => runtime, sys() {} };
const alerts = []; const emit = bus.emitEvent; bus.emitEvent = (...a) => { if (a[3] && a[3].notify) alerts.push(a[2]); return emit.apply(bus, a); };

const H = 3600e3; const D = 24 * H;
let now = new Date(2026, 0, 5, 14, 0).getTime(); const env = { on: true, wifi: true };
const full = new FullBackup({ manager, stacks: { stacks: {} }, version: 'test' });
const auto = new AutoBackup({ full, now: () => now, env: { plugged: () => env.on, wifi: () => env.wifi } });
const at = (day, h) => { now = new Date(2026, 0, day, h, 0).getTime(); return auto.tick(); };
const local = () => fs.readdirSync(DIR).filter((f) => f.startsWith('complete-auto-')).sort();
// le nom du fichier contient l'heure réelle : une seconde d'écart entre deux copies
const second = () => new Promise((r) => setTimeout(r, 1100));

(async () => {
  let server;
  try {
    // ---------- désactivée par défaut ----------
    await at(5, 3); assert(!fs.existsSync(DIR), 'rien sans accord');
    now = new Date(2026, 0, 5, 14, 0).getTime();
    assert.throws(() => auto.update({ network: 'x' }), /Réseau invalide/);
    assert(auto.update({ on: true }).on);
    // ---------- la nuit, sur secteur ----------
    await at(5, 15); await at(5, 23); assert(!fs.existsSync(DIR), 'pas en journée');
    env.on = false; await at(6, 3); assert(!fs.existsSync(DIR), 'pas sur batterie');
    env.on = true; runtime.busy = 'installation'; await at(6, 3); assert(!fs.existsSync(DIR), 'app occupée : plus tard');
    delete runtime.busy; await at(6, 4); assert.strictEqual(local().length, 1);
    await at(6, 5); await at(9, 3); assert.strictEqual(local().length, 1, 'une par semaine');
    console.log('✓ la nuit, en charge, une fois par semaine');

    // ---------- deux gardées ; les manuelles et celles d'un autre appareil restent ----------
    for (const f of ['complete-2020-01-01T00-00-00.dnbackup', 'complete-auto-autre1-2020-01-01T00-00-00.dnbackup']) fs.writeFileSync(path.join(DIR, f), 'x');
    const first = local().find((f) => !f.includes('autre1'));
    await second(); await at(13, 3); await second(); await at(20, 2);
    const mine = local().filter((f) => !f.includes('autre1'));
    assert.strictEqual(mine.length, 2); assert(!mine.includes(first), 'la plus ancienne est partie');
    assert(fs.existsSync(path.join(DIR, 'complete-2020-01-01T00-00-00.dnbackup')) && local().length === 3);
    console.log('✓ les deux dernières gardées, rien d’autre effacé');

    // ---------- échec : prévenu une fois, nouvel essai la nuit suivante, anciennes gardées ----------
    const write = full.write; full.write = async () => { throw new Error('disque plein'); };
    await at(27, 2); await at(27, 3); await at(28, 2);
    assert.strictEqual(alerts.length, 1); assert(/disque plein/.test(alerts[0]) && auto.view().error && auto.problem());
    assert.deepStrictEqual(local().filter((f) => !f.includes('autre1')), mine);
    full.write = write; await second(); await at(29, 2); assert(!auto.view().error && !auto.problem());
    // chargeur oublié : prévenu une fois
    env.on = false; for (const d of [36, 37, 38, 39, 40, 41]) await at(d, 3);
    assert.strictEqual(alerts.length, 2); assert(/branché/.test(alerts[1]) && auto.view().late);
    env.on = true; await second(); await at(42, 3); assert(!auto.view().late);
    console.log('✓ échec et retard signalés une seule fois');

    // ---------- envoi ----------
    const files = new Map(); let down = false;
    server = http.createServer((q, s) => {
      const n = decodeURIComponent(q.url.split('/').pop()); const parts = [];
      q.on('data', (c) => parts.push(c)); q.on('end', () => {
        if (down) { s.writeHead(503); return s.end(); }
        if (q.method === 'PUT') { files.set(n, Buffer.concat(parts)); s.writeHead(201); return s.end(); }
        if (q.method === 'DELETE') { files.delete(n); s.writeHead(204); return s.end(); }
        if (q.method === 'PROPFIND') { s.writeHead(207); return s.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${[...files].map(([k, v]) => `<d:response><d:href>/dav/${k}</d:href><d:propstat><d:prop><d:getcontentlength>${v.length}</d:getcontentlength><d:getlastmodified>${new Date().toUTCString()}</d:getlastmodified></d:prop></d:propstat></d:response>`).join('')}</d:multistatus>`); }
        s.writeHead(q.method === 'MKCOL' ? 201 : 404); return s.end();
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    assert(!auto.view().waiting, 'sans stockage, rien à envoyer');
    cloud.update({ type: 'webdav', url: `http://127.0.0.1:${server.address().port}/dav/`, auto: false });
    files.set('complete-auto-autre1-2020-01-01T00-00-00.dnbackup', Buffer.from('x'));
    env.wifi = false; await at(42, 12); assert.strictEqual(files.size, 1, 'pas sans Wi-Fi'); assert(auto.view().waiting);
    down = true; auto.update({ network: 'any' }); await at(42, 13); assert(/503/.test(auto.view().sendError));
    down = false; await at(42, 14); assert.strictEqual(files.size, 1, 'pas de nouvel essai immédiat');
    await at(42, 20); assert.strictEqual(files.size, 2, 'réseau mobile accepté, de jour'); assert(auto.view().sent && !auto.view().waiting && !auto.view().sendError);
    assert.strictEqual(alerts.length, 2, 'un échec passager ne dérange pas');
    env.wifi = true; auto.update({ network: 'wifi' });
    for (const d of [49, 56]) { await second(); await at(d, 3); }
    const sent = [...files.keys()].filter((f) => !f.includes('autre1')).sort();
    assert.deepStrictEqual(sent, local().filter((f) => !f.includes('autre1')), 'les deux mêmes en ligne et ici'); assert(files.has('complete-auto-autre1-2020-01-01T00-00-00.dnbackup'));
    // panne qui dure : prévenu une fois
    down = true; await second(); await at(63, 3); for (const d of [64, 65, 66]) await at(d, 12); assert.strictEqual(alerts.length, 3); assert(/non envoyée/.test(alerts[2]));
    auto.update({ send: false }); down = false; await at(67, 12); assert.strictEqual(files.size, 3, 'envoi désactivé'); auto.update({ send: true, on: false });
    await at(80, 3); assert.strictEqual(local().length, 3, 'désactivée');
    console.log('✓ envoi : Wi-Fi ou mobile, nouvel essai, deux gardées en ligne');

    // ---------- prise et réseau d'après les fichiers de l'app Android ----------
    fs.writeFileSync(path.join(HOME, 'battery.json'), '{"level":100,"charging":false,"plugged":true}'); fs.utimesSync(path.join(HOME, 'battery.json'), 1, 1); assert(plugged());
    fs.writeFileSync(path.join(HOME, 'battery.json'), '{"level":50,"charging":false,"plugged":false}'); assert(!plugged());
    fs.writeFileSync(path.join(HOME, 'ips.json'), '[{"ip":"10.1.2.3","iface":"rmnet0"}]'); assert(!wifi());
    fs.writeFileSync(path.join(HOME, 'ips.json'), '[{"ip":"192.168.1.5","iface":"wlan0"}]'); assert(wifi());
    // Android connaît le réseau utilisé : c'est lui qui décide
    fs.writeFileSync(path.join(HOME, 'net.json'), '{"type":"mobile"}'); assert(!wifi());
    fs.writeFileSync(path.join(HOME, 'net.json'), '{"type":"wifi"}'); assert(wifi());
    console.log('✓ autobackup');
  } catch (e) { console.error(e); process.exitCode = 1; } finally { if (server) server.close(); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(); }
})();
