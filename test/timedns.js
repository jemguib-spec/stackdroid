'use strict';
// DNS et heure : réglages (publics, maison, entreprise), resolv.conf des conteneurs, SNTP (faux serveur local).
const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');
const assert = require('assert');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-timedns-'));
process.env.DROIDNODE_HOME = HOME;
delete process.env.DROIDNODE_DNS;
const td = require(path.join(__dirname, '..', 'src', 'timedns'));
const bus = require(path.join(__dirname, '..', 'src', 'events'));
const ok = (m) => console.log(`✔ ${m}`);

/** Faux serveur NTP dont l'horloge a `skew` ms d'avance sur la nôtre. */
function fakeNtp(skew) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.on('message', (m, r) => {
      const out = Buffer.alloc(48); out[0] = 0x24; out[1] = 2; // version 4, mode 4 (serveur), strate 2
      const put = (off, ms) => { const t = (Date.now() + skew + ms) / 1000 + 2208988800; out.writeUInt32BE(Math.floor(t), off); out.writeUInt32BE(Math.floor((t % 1) * 0x100000000), off + 4); };
      put(32, 0); put(40, 0);
      s.send(out, r.port, r.address);
    });
    s.bind(0, '127.0.0.1', () => resolve(s));
  });
}

(async () => {
  // DNS : par défaut Cloudflare ; serveurs de l'entreprise avec domaine de recherche
  assert.deepStrictEqual(td.dnsServers(), ['1.1.1.1', '1.0.0.1']);
  td.update({ dns: { preset: 'quad9' } });
  assert.match(td.resolvConf(), /^nameserver 9\.9\.9\.9\nnameserver 149\.112\.112\.112\n$/);
  td.update({ dns: { preset: 'custom', servers: '10.0.0.53, 10.0.0.54', search: 'entreprise.local' } });
  assert.strictEqual(td.resolvConf(), 'search entreprise.local\nnameserver 10.0.0.53\nnameserver 10.0.0.54\n');
  assert.throws(() => td.update({ dns: { preset: 'custom', servers: 'dns.maison' } }), /adresse IP/);
  assert.throws(() => td.update({ dns: { preset: 'custom', servers: '' } }), /au moins un/);
  assert.throws(() => td.update({ dns: { preset: 'inconnu' } }), /inconnu/);
  process.env.DROIDNODE_DNS = '192.168.1.1';
  assert.strictEqual(td.resolvConf(), 'nameserver 192.168.1.1\n');
  assert.ok(td.view().dns.forced);
  delete process.env.DROIDNODE_DNS;
  ok('DNS : publics, maison ou entreprise (domaine de recherche), validés, resolv.conf des conteneurs');

  // NTP : serveur perso / pro, dérive mesurée et signalée une fois
  assert.deepStrictEqual(td.ntpServers(), ['pool.ntp.org']);
  td.update({ ntp: { preset: 'custom', servers: 'ntp.entreprise.fr, 192.168.1.1', maxDrift: 2 } });
  assert.deepStrictEqual(td.ntpServers(), ['ntp.entreprise.fr', '192.168.1.1']);
  assert.throws(() => td.update({ ntp: { preset: 'custom', servers: 'pas un nom!' } }), /ni une adresse IP/);
  assert.throws(() => td.update({ ntp: { maxDrift: 0 } }), /Décalage/);

  const good = await fakeNtp(300);
  let r = await td.checkClock({ servers: ['127.0.0.1'], port: good.address().port });
  assert.ok(r.ok, JSON.stringify(r)); assert.ok(Math.abs(r.offset - 300) < 150, `décalage ${r.offset}`);
  good.close();

  const bad = await fakeNtp(-60000);
  const before = bus.seq;
  r = await td.checkClock({ servers: ['127.0.0.1'], port: bad.address().port });
  assert.strictEqual(r.ok, false); assert.ok(Math.abs(r.offset + 60000) < 150);
  const ev = bus.list.filter((e) => e.id > before && e.type === 'clock');
  assert.strictEqual(ev.length, 1); assert.match(ev[0].message, /en avance de 60 s/); assert.ok(ev[0].notify);
  await td.checkClock({ servers: ['127.0.0.1'], port: bad.address().port });
  assert.strictEqual(bus.list.filter((e) => e.id > before && e.type === 'clock').length, 1); // pas de rafale
  bad.close();

  const dead = dgram.createSocket('udp4'); await new Promise((res) => dead.bind(0, '127.0.0.1', res)); const dp = dead.address().port; dead.close();
  r = await td.checkClock({ servers: ['127.0.0.1'], port: dp });
  assert.strictEqual(r.ok, null); assert.ok(r.error);
  ok('NTP : serveur maison ou entreprise, horloge comparée, alerte unique si elle dérive, serveur muet signalé');
  console.log('timedns OK');
})().catch((e) => { console.error('✖', e); process.exit(1); });
