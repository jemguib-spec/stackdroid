'use strict';
// Interfaces web : détection (http, https auto-signé, service non web), classement des ports
// (interface web d'abord) et partage Wi-Fi d'un port précis d'une app.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const assert = require('assert');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-web-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
const { Manager } = require('../src/manager');
const { Network } = require('../src/network');

(async () => {
  const m = new Manager();
  const servers = [];
  const listen = (srv) => new Promise((r) => { servers.push(srv); srv.listen(0, '127.0.0.1', () => r(srv.address().port)); });
  const pWeb = await listen(http.createServer((q, r) => r.end('<!doctype html><title>\n  Tableau   de bord </title>')));
  const pTcp = await listen(net.createServer((s) => s.end('-ERR pas du http\r\n')));
  let pTls = null;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    pTls = await listen(https.createServer({ key: fs.readFileSync(path.join(tmp, 'k.pem')), cert: fs.readFileSync(path.join(tmp, 'c.pem')) }, (q, r) => r.end('<title>EJBCA</title>')));
  } catch (_) { console.log('openssl absent : https non testé'); }

  const w = await m.probeWeb(pWeb);
  assert.strictEqual(w.web, true); assert.strictEqual(w.title, 'Tableau de bord');
  assert.deepStrictEqual(await m.probeWeb(pTcp), { web: false });
  if (pTls) { const t = await m.probeWeb(pTls); assert.strictEqual(t.https, true); assert.strictEqual(t.title, 'EJBCA'); }

  // ports d'une app : l'interface web passe devant (c'est elle que partages et tunnels ouvrent)
  m.apps.demo = { name: 'demo', dir: tmp, env: {} };
  const rt = m.runtime('demo'); rt.child = { pid: 1 };
  fs.mkdirSync(path.dirname(m.portsFile('demo')), { recursive: true });
  fs.writeFileSync(m.portsFile('demo'), JSON.stringify([{ port: Math.min(pTcp, pWeb), requested: Math.min(pTcp, pWeb) }, { port: Math.max(pTcp, pWeb), requested: Math.max(pTcp, pWeb) }]));
  m.probeWebPorts('demo');
  for (let i = 0; i < 40 && Object.keys(rt.web || {}).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
  const ports = m.ports('demo');
  assert.strictEqual(ports[0].port, pWeb, 'interface web en premier');
  assert.strictEqual(ports[0].title, 'Tableau de bord');
  assert.strictEqual(ports[1].web, false);

  // partage Wi-Fi d'un port précis (et du port principal à côté)
  const netw = new Network((n) => (m.apps[n] ? { ...m.apps[n], ports: m.ports(n) } : null));
  netw.shares = []; netw.save = () => {};
  const s1 = await netw.add({ app: 'demo', appPort: pTcp, port: 0 });
  assert.strictEqual(s1.target, `127.0.0.1:${pTcp}`);
  const s2 = await netw.add({ app: 'demo' });
  assert.strictEqual(s2.target, `127.0.0.1:${pWeb}`);
  await assert.rejects(netw.add({ app: 'demo', appPort: pTcp }), /déjà partagée/);
  for (const s of netw.shares) await netw.remove(s.id);
  rt.child = null;
  for (const s of servers) s.close();
  await m.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('web OK');
})().catch((e) => { console.error(e); process.exit(1); });
