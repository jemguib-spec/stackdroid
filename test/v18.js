'use strict';
// Version 1.8 : catalogue, stacks (docker-compose), sauvegardes en ligne (WebDAV, S3, chiffrement),
// batterie, historique et page d'état, explorateur SQLite, proxy inverse, débogage Node.js,
// déploiement depuis l'ordinateur, plusieurs appareils, assistant IA (API simulée).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const zlib = require('zlib');
const assert = require('assert');
const { spawn, execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-v18-'));
const HOME = path.join(tmp, 'home');
fs.mkdirSync(HOME);
process.env.DROIDNODE_HOME = HOME; // modules chargés dans ce processus (tests unitaires)
const PORT = 18610; const TOKEN = 'v18';
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));
const SRC = path.join(__dirname, '..', 'src');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wait = async (fn, ms = 15000, what = '') => {
  const t = Date.now();
  for (;;) {
    try { const v = await fn(); if (v !== false && v !== undefined && v !== null) return v; throw new Error(`condition non remplie ${what}`); } catch (e) { if (Date.now() - t > ms) throw e; await sleep(150); }
  }
};
const ok = (m) => console.log(`✔ ${m}`);
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const req = (port, p, { method = 'GET', headers = {}, body } = {}) => new Promise((res, rej) => {
  const q = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res({ status: r.statusCode, body: b, headers: r.headers })); });
  q.on('error', rej); q.end(body);
});

async function unit() {
  // ---------- stacks : lecture du docker-compose ----------
  const { parse, interpolate, joinArgs, portOf } = require(path.join(SRC, 'stacks'));
  const miss = new Set();
  assert.strictEqual(interpolate('a${X}b${Y:-def}c$$d$Z', { X: '1' }, miss), 'a1bdefc$d');
  assert.deepStrictEqual([...miss], ['Z']);
  assert.deepStrictEqual(portOf('127.0.0.1:8080:80/tcp'), { target: 80, published: 8080, udp: false });
  assert.deepStrictEqual(portOf('3000'), { target: 3000, published: null, udp: false });
  assert.strictEqual(joinArgs(['sh', '-c', 'echo "a b"']), 'sh -c "echo \\"a b\\""');
  assert.deepStrictEqual(require(path.join(SRC, 'containers')).splitArgs(joinArgs(['sh', '-c', 'echo "a b"'])), ['sh', '-c', 'echo "a b"']);
  const yml = `
services:
  web:
    image: wordpress
    depends_on:
      db: { condition: service_healthy }
    ports: ["8085:80"]
    environment:
      - WORDPRESS_DB_HOST=db
      - WORDPRESS_DB_PASSWORD=\${PW}
    volumes:
      - uploads:/var/www/html/wp-content
      - ./conf:/etc/x:ro
    healthcheck: { test: ["CMD", "true"] }
  db:
    image: mariadb:\${TAG:-11}
    command: ["--max-connections", "50"]
    environment: { MARIADB_ROOT_PASSWORD: "\${PW}" }
    volumes: [uploads:/shared, dbdata:/var/lib/mysql]
    restart: "no"
volumes: { uploads: {}, dbdata: {} }
`;
  const p = parse(yml, { vars: { PW: 'secret' }, name: 'site' });
  assert.deepStrictEqual(p.order, ['db', 'web']);
  assert.strictEqual(p.services.db.image, 'mariadb:11');
  assert.strictEqual(p.services.db.cmd, '--max-connections 50');
  assert.strictEqual(p.services.db.autorestart, false);
  assert.strictEqual(p.services.web.env.WORDPRESS_DB_PASSWORD, 'secret');
  assert.strictEqual(p.services.web.port, 80);
  assert.deepStrictEqual(p.services.web.aliases.sort(), ['db', 'web']);
  // volume nommé partagé (uploads) → dossier de la stack ; volume d'un seul service → dans le conteneur
  assert.ok(p.services.web.volumes[0].endsWith('/stacks/site/volumes/uploads:/var/www/html/wp-content'), p.services.web.volumes[0]);
  assert.ok(p.services.web.volumes[1].endsWith('/stacks/site/conf:/etc/x'));
  assert.ok(p.services.db.volumes.includes('/var/lib/mysql'));
  assert.ok(p.warnings.some((w) => /healthcheck/.test(w)) && p.warnings.some((w) => /8085/.test(w)));
  assert.deepStrictEqual(parse(yml, { name: 'x' }).missing, ['PW']);
  assert.throws(() => parse('services:\n  a: { image: x, depends_on: [b] }\n  b: { image: y, depends_on: [a] }'), /circulaires/);
  assert.throws(() => parse('services:\n  a: { build: . }'), /construit/);
  assert.throws(() => parse('nope: 1'), /services/);
  ok('stacks : variables, ports, volumes partagés, ordre des dépendances, erreurs claires');

  // ---------- catalogue ----------
  const catalog = require(path.join(SRC, 'catalog'));
  const list = catalog.list();
  assert.ok(list.length >= 10 && list.every((x) => x.id && x.title && x.description));
  for (const x of catalog.CATALOG.filter((c) => !c.compose && !c.build)) assert.ok(x.port >= 1024 || x.port === 80, `${x.id} : port ${x.port}`);
  // apps construites sur le téléphone (Antigravity) : Dockerfile livré, lisible, installeur officiel
  const dfm = require(path.join(SRC, 'dockerfile'));
  for (const x of catalog.CATALOG.filter((c) => c.build)) {
    const p = catalog.plan(x.id);
    // contexte commun templates/catalog : chaque Dockerfile copie le bureau commun (desktop/)
    assert.ok(!p.image && p.containerBuild && p.containerBuild.dir === catalog.BUILDS && p.containerBuild.context === '.' && p.containerBuild.dockerfile === `${x.build}/Dockerfile` && p.port >= 1024, x.id);
    const text = fs.readFileSync(path.join(p.containerBuild.dir, p.containerBuild.dockerfile), 'utf8');
    const df = dfm.parse(text);
    assert.strictEqual(df.stages.length, 1);
    assert.ok(df.stages[0].steps.some((s) => s.cmd === 'CMD'), `${x.id} : CMD`);
    // fichiers copiés par le Dockerfile : présents dans le contexte
    for (const st of df.stages[0].steps.filter((s) => s.cmd === 'COPY')) assert.ok(fs.existsSync(path.join(p.containerBuild.dir, st.args.split(/\s+/)[0])), `${x.id} : ${st.args}`);
    assert.ok(text.includes('COPY desktop/desktop.sh /usr/local/bin/stackdroid-desktop'), `${x.id} : bureau commun`);
    // bouton « Bureau » de l'app : variable VNC_PASSWORD générée
    assert.ok(x.desktop && /^[a-z2-9]{8}$/.test(p.env.VNC_PASSWORD), `${x.id} : bureau`);
    assert.deepStrictEqual(catalog.buildFor(x.id), p.containerBuild);
  }
  assert.strictEqual(catalog.buildFor('redis'), null);
  const ag = catalog.plan('antigravity', { name: 'agy' });
  assert.strictEqual(ag.name, 'agy');
  assert.ok(/^[a-z2-9]{8}$/.test(ag.env.VNC_PASSWORD) && !ag.secrets.VNC_PASSWORD && ag.port === 6080 && catalog.plan('antigravity').env.VNC_PASSWORD !== ag.env.VNC_PASSWORD);
  const agDf = fs.readFileSync(path.join(catalog.BUILDS, 'antigravity', 'Dockerfile'), 'utf8');
  assert.ok(agDf.includes('storage.googleapis.com/antigravity-public/antigravity-hub/'));
  // programme renommé par Google (antigravity → antigravity-app, 2.43.1) : les deux noms acceptés, lancé par le lien
  assert.ok(agDf.includes('for b in antigravity antigravity-app;') && agDf.includes('ln -sf "$bin" /usr/local/bin/antigravity'));
  assert.ok(fs.readFileSync(path.join(catalog.BUILDS, 'antigravity', 'app.sh'), 'utf8').includes('exec /usr/local/bin/antigravity '));
  assert.ok(list.find((x) => x.id === 'antigravity').built && !list.find((x) => x.id === 'antigravity').build && !list.some((x) => x.buildArgs));
  // bureau à la taille de l'écran (app ou noVNC), interface à l'échelle SCALE, page noVNC nette
  assert.strictEqual(ag.env.SCALE, '2');
  const deskDir = path.join(catalog.BUILDS, 'desktop');
  const agDir = path.join(catalog.BUILDS, 'antigravity');
  const desk = fs.readFileSync(path.join(deskDir, 'desktop.sh'), 'utf8');
  assert.ok(desk.includes('-AcceptSetDesktopSize') && desk.includes('Xft.dpi') && desk.includes('DESKTOP_APP') && desk.includes('PACKAGES') && desk.includes('startxfce4'));
  assert.ok(fs.readFileSync(path.join(agDir, 'app.sh'), 'utf8').includes('--force-device-scale-factor="${SCALE:-2}"'));
  assert.ok(agDf.includes('DESKTOP_APP=/usr/local/bin/antigravity-app') && agDf.includes('COPY desktop/novnc.html /usr/share/novnc/stackdroid.html'));
  const agPage = fs.readFileSync(path.join(deskDir, 'novnc.html'), 'utf8');
  assert.ok(agPage.includes('__SCALE__') && agPage.includes('resize=remote'));
  // « docker run … github-mcp-server » (MCP GitHub d'Antigravity) sans vrai Docker
  assert.ok(agDf.includes('COPY antigravity/docker.sh /usr/local/bin/docker'));
  assert.ok(fs.readFileSync(path.join(agDir, 'docker.sh'), 'utf8').includes('github-mcp-server'));
  // apps « bureau » : Debian complet et programmes en plein écran, personnalisables, plusieurs à la fois
  {
    const desks = catalog.CATALOG.filter((c) => c.build === 'desktop').map((c) => c.id);
    assert.ok(['debian-desktop', 'firefox', 'libreoffice', 'gimp'].every((id) => desks.includes(id)), desks.join(','));
    const deb = catalog.plan('debian-desktop', { env: { PACKAGES: 'vlc, gnome-calculator; -rf $(x)', DESKTOP_APP: 'vlc', OTHER: 'x' } });
    assert.strictEqual(deb.env.PACKAGES, 'vlc gnome-calculator');
    assert.ok(deb.env.DESKTOP_APP === 'vlc' && !('OTHER' in deb.env) && deb.port === 6080 && !deb.env.DISPLAY_NUM);
    assert.strictEqual(catalog.plan('debian-desktop').env.DESKTOP_APP, '');
    assert.ok(catalog.plan('gimp').containerBuild.args.PACKAGES === 'gimp' && catalog.plan('gimp').env.DESKTOP_APP === 'gimp');
    const g2 = catalog.plan('gimp', { taken: { displays: [1], ports: [6080, 4713, 4714] } });
    assert.ok(g2.port === 6081 && g2.env.PORT === '6081' && g2.env.DISPLAY_NUM === '2' && g2.env.AUDIO_PORT === '4715');
    // personnalisation réservée aux bureaux
    assert.ok(!('PACKAGES' in catalog.plan('redis', { env: { PACKAGES: 'x' } }).env));
  }
  // son : PulseAudio et ses deux ports (sortie AUDIO_PORT, micro AUDIO_PORT + 1) pour l'app, dans tous les bureaux
  const agAudio = fs.readFileSync(path.join(deskDir, 'audio.sh'), 'utf8');
  assert.ok(agAudio.includes('module-simple-protocol-tcp') && agAudio.includes('M=$((P + 1))'));
  assert.ok(desk.includes('stackdroid-audio &'));
  for (const d of ['desktop', 'antigravity']) {
    const t = fs.readFileSync(path.join(catalog.BUILDS, d, 'Dockerfile'), 'utf8');
    assert.ok(t.includes('COPY desktop/audio.sh /usr/local/bin/stackdroid-audio') && t.includes('pulseaudio') && t.includes('PULSE_SERVER'), d);
  }
  // logo fourni par l'image du conteneur (/usr/share/pixmaps/stackdroid-icon.png), jamais hors du rootfs
  {
    const { Manager } = require('../src/manager');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-icon-'));
    const pix = path.join(d, 'rootfs', 'usr', 'share', 'pixmaps');
    fs.mkdirSync(pix, { recursive: true });
    const fake = { container: { image: 'x' }, dir: d };
    assert.strictEqual(Manager.prototype.iconFile.call({}, fake), null);
    fs.writeFileSync(path.join(pix, 'stackdroid-icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    assert.ok(Manager.prototype.iconFile.call({}, fake).endsWith('stackdroid-icon.png'));
    fs.rmSync(path.join(pix, 'stackdroid-icon.png'));
    fs.writeFileSync(path.join(d, 'secret.png'), 'x');
    fs.symlinkSync(path.join(d, 'secret.png'), path.join(pix, 'stackdroid-icon.png'));
    assert.strictEqual(Manager.prototype.iconFile.call({}, fake), null, 'lien hors du conteneur refusé');
    assert.strictEqual(Manager.prototype.iconFile.call({}, { dir: d }), null, 'pas un conteneur');
    fs.rmSync(d, { recursive: true, force: true });
  }
  const vw = catalog.plan('vaultwarden');
  assert.strictEqual(vw.image, 'vaultwarden/server');
  assert.ok(vw.secrets.ADMIN_TOKEN && vw.secrets.ADMIN_TOKEN.length >= 20 && !vw.env.ADMIN_TOKEN);
  const wp = catalog.plan('wordpress', { name: 'blog' });
  assert.strictEqual(wp.kind, 'stack');
  assert.deepStrictEqual(parse(wp.compose, { vars: wp.variables, name: 'blog' }).missing, []);
  ok(`catalogue : ${list.length} apps, mots de passe générés, stack WordPress valide`);

  // ---------- sauvegardes en ligne : chiffrement ----------
  const cloud = require(path.join(SRC, 'cloud'));
  const data = Buffer.from('sauvegarde '.repeat(100));
  const enc = cloud.encrypt(data, 'phrase-secrète');
  assert.ok(cloud.isEncrypted(enc) && !enc.includes(Buffer.from('sauvegarde')));
  assert.ok(cloud.decrypt(enc, 'phrase-secrète').equals(data));
  assert.throws(() => cloud.decrypt(enc, 'mauvaise phrase'), /incorrecte/);
  assert.throws(() => cloud.decrypt(enc, ''), /chiffrée/);
  ok('sauvegardes en ligne : chiffrement AES-256-GCM, mauvaise phrase refusée');

  // WebDAV simulé
  const dav = {}; let davAuth = null;
  const davSrv = http.createServer((q, r) => {
    let b = []; q.on('data', (c) => b.push(c)); q.on('end', () => {
      davAuth = q.headers.authorization;
      const u = decodeURIComponent(q.url);
      if (q.method === 'MKCOL') { r.writeHead(201); return r.end(); }
      if (q.method === 'PUT') { dav[u] = Buffer.concat(b); r.writeHead(201); return r.end(); }
      if (q.method === 'GET') { if (!dav[u]) { r.writeHead(404); return r.end(); } r.writeHead(200); return r.end(dav[u]); }
      if (q.method === 'DELETE') { delete dav[u]; r.writeHead(204); return r.end(); }
      if (q.method === 'PROPFIND') {
        r.writeHead(207, { 'Content-Type': 'application/xml' });
        return r.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${u}</d:href></d:response>${Object.keys(dav).filter((k) => k.startsWith(u)).map((k) => `<d:response><d:href>${encodeURI(k)}</d:href><d:propstat><d:prop><d:getcontentlength>${dav[k].length}</d:getcontentlength><d:getlastmodified>Mon, 02 Nov 2026 10:00:00 GMT</d:getlastmodified></d:prop></d:propstat></d:response>`).join('')}</d:multistatus>`);
      }
      r.writeHead(405); r.end();
    });
  });
  const davPort = await listen(davSrv);
  cloud.update({ type: 'webdav', url: `http://127.0.0.1:${davPort}/dav/`, user: 'moi', password: 'pw', passphrase: 'phrase-secrète', keep: 2 });
  assert.strictEqual(cloud.view().password, cloud.MASK);
  assert.deepStrictEqual(await cloud.test(), { ok: true, files: 0 });
  assert.strictEqual(davAuth, `Basic ${Buffer.from('moi:pw').toString('base64')}`);
  for (const n of ['auto-2026-01-01.dnbackup', 'auto-2026-01-02.dnbackup', 'auto-2026-01-03.dnbackup', 'stackdroid-x.dnbackup']) await cloud.put(n, data);
  assert.ok(cloud.isEncrypted(dav['/dav/stackdroid/auto-2026-01-01.dnbackup']));
  assert.strictEqual((await cloud.list()).length, 4);
  assert.strictEqual(await cloud.prune(), 1);
  assert.ok((await cloud.get('stackdroid-x.dnbackup')).equals(data));
  davSrv.close();
  ok('sauvegardes en ligne : WebDAV (envoi chiffré, liste, ménage, relecture)');

  // S3 simulé : signature v4 présente, liste ListObjectsV2
  const s3 = {}; let sig = null;
  const s3Srv = http.createServer((q, r) => {
    let b = []; q.on('data', (c) => b.push(c)); q.on('end', () => {
      sig = q.headers.authorization;
      const u = new URL(q.url, 'http://x');
      if (q.method === 'PUT') { s3[u.pathname] = Buffer.concat(b); r.writeHead(200); return r.end(); }
      if (q.method === 'GET' && u.searchParams.get('list-type') === '2') {
        const pre = `/bk/${u.searchParams.get('prefix')}`;
        r.writeHead(200); return r.end(`<ListBucketResult>${Object.keys(s3).filter((k) => k.startsWith(pre)).map((k) => `<Contents><Key>${k.slice(4)}</Key><Size>${s3[k].length}</Size><LastModified>2026-11-02T10:00:00Z</LastModified></Contents>`).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`);
      }
      if (q.method === 'GET') { r.writeHead(s3[u.pathname] ? 200 : 404); return r.end(s3[u.pathname]); }
      if (q.method === 'DELETE') { delete s3[u.pathname]; r.writeHead(204); return r.end(); }
      r.writeHead(400); r.end();
    });
  });
  const s3Port = await listen(s3Srv);
  cloud.update({ type: 's3', endpoint: `http://127.0.0.1:${s3Port}`, bucket: 'bk', accessKey: 'AKID', secretKey: 'SECRET', passphrase: '', region: 'eu-west-3' });
  await cloud.test();
  assert.match(sig, /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/eu-west-3\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  await cloud.put('auto-1.dnbackup', data);
  assert.ok(s3['/bk/stackdroid/auto-1.dnbackup'].equals(data)); // sans phrase : non chiffré
  assert.deepStrictEqual((await cloud.list()).map((x) => x.name), ['auto-1.dnbackup']);
  s3Srv.close();
  cloud.update(null);
  ok('sauvegardes en ligne : S3 (signature AWS v4, envoi, liste)');

  // ---------- batterie ----------
  const { Power, allowed, normalize, battery, FILE } = require(path.join(SRC, 'power'));
  assert.strictEqual(normalize({ minBattery: 0, chargingOnly: false }), null);
  assert.deepStrictEqual(normalize({ minBattery: '20' }), { minBattery: 20, chargingOnly: false });
  assert.ok(allowed({ minBattery: 20 }, { level: 30, plugged: false }).ok);
  assert.ok(!allowed({ minBattery: 20 }, { level: 15, plugged: false }).ok);
  assert.ok(allowed({ minBattery: 20 }, { level: 15, plugged: true }).ok);
  assert.ok(!allowed({ minBattery: 20 }, { level: 22, plugged: false }, true).ok, 'reprise : seuil + 5 %');
  assert.ok(!allowed({ chargingOnly: true }, { level: 90, plugged: false }).ok);
  assert.ok(allowed({ minBattery: 50 }, null).ok, 'batterie inconnue : jamais de pause');
  const calls = [];
  const fake = { apps: { a: { name: 'a', power: { minBattery: 20 } }, b: { name: 'b' } }, rt: { a: { child: {} }, b: { child: {} } },
    runtime(n) { return this.rt[n]; }, sys() {}, stop: async (n) => { calls.push(`stop ${n}`); fake.rt[n].child = null; }, start: async (n) => { calls.push(`start ${n}`); fake.rt[n].child = {}; } };
  const pw = new Power(fake);
  const setBat = (level, plugged) => fs.writeFileSync(FILE, JSON.stringify({ level, plugged, charging: plugged, at: new Date().toISOString() }));
  setBat(50, false); await pw.tick(); assert.deepStrictEqual(calls, []);
  assert.strictEqual(battery().level, 50);
  setBat(15, false); await pw.tick(); assert.deepStrictEqual(calls, ['stop a']); assert.ok(fake.rt.a.powerPaused);
  setBat(22, false); await pw.tick(); assert.deepStrictEqual(calls, ['stop a'], 'pas de reprise sous seuil + 5');
  setBat(26, false); await pw.tick(); assert.deepStrictEqual(calls, ['stop a', 'start a']); assert.ok(!fake.rt.a.powerPaused);
  setBat(10, false); await pw.tick(); pw.manualStart('a'); fake.rt.a.child = {}; await pw.tick();
  assert.deepStrictEqual(calls, ['stop a', 'start a', 'stop a'], 'démarrage à la main respecté');
  fs.rmSync(FILE);
  ok('batterie : pause sous le seuil, reprise à seuil + 5 %, branché, démarrage manuel respecté');

  // ---------- historique ----------
  const { History } = require(path.join(SRC, 'history'));
  const hm = { apps: { w: {} }, rt: { w: { child: {}, status: 'running' } }, stats: { get: () => ({ cpu: 10, rssMb: 50 }) } };
  const h = new History(hm);
  const t0 = Date.UTC(2026, 10, 1, 0, 0);
  for (let i = 0; i < 120; i++) { hm.rt.w.child = i % 4 === 3 ? null : {}; h.sample(t0 + i * 60e3); }
  assert.strictEqual(h.uptime('w', 864e5, t0 + 120 * 60e3), 75);
  const s24 = h.series('w', '24h', t0 + 120 * 60e3);
  assert.strictEqual(s24.points.length, 24); assert.strictEqual(s24.uptime['24h'], 75);
  const s7 = h.series('w', '7d', t0 + 120 * 60e3);
  assert.strictEqual(s7.points.length, 2); assert.strictEqual(s7.uptime['7d'], 75);
  assert.strictEqual(h.daily('w', 30, t0 + 120 * 60e3).length, 30);
  h.save(); assert.ok(JSON.parse(fs.readFileSync(path.join(HOME, 'history.json'), 'utf8')).apps.w);
  ok('historique : disponibilité 24 h / 7 j, points regroupés, enregistré sur disque');

  // ---------- proxy inverse ----------
  const { Proxy, match } = require(path.join(SRC, 'proxy'));
  const routes = [{ match: 'path', value: '/blog', app: 'blog', strip: true }, { match: 'path', value: '/', app: 'home' }, { match: 'host', value: 'api.lan', app: 'api' }, { match: 'path', value: '/keep', app: 'k', strip: false }];
  assert.deepStrictEqual(match(routes, 'x:8088', '/blog/a?b=1'), { route: routes[0], path: '/a?b=1', prefix: '/blog' });
  assert.strictEqual(match(routes, 'x', '/blog').path, '/');
  assert.strictEqual(match(routes, 'x', '/blogue').route.app, 'home');
  assert.strictEqual(match(routes, 'API.lan:8088', '/v1').route.app, 'api');
  assert.strictEqual(match(routes, 'x', '/keep/z').path, '/keep/z');
  const back = (name) => {
    const srv = http.createServer((q, r) => {
      if (q.url === '/go') { r.writeHead(302, { Location: '/login' }); return r.end(); }
      r.end(JSON.stringify({ name, url: q.url, prefix: q.headers['x-forwarded-prefix'] || null, auth: q.headers.authorization || null }));
    });
    srv.on('upgrade', (q, sock) => { sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); sock.on('data', (d) => sock.write(`echo:${d}`)); });
    return srv;
  };
  const ports = { blog: await listen(back('blog')), api: await listen(back('api')) };
  const px = new Proxy((app) => { if (!ports[app]) throw new Error(`« ${app} » n'a pas de port`); return { host: '127.0.0.1', port: ports[app] }; });
  const freePort = await listen(net.createServer()).then((pp) => pp);
  await px.update({ enabled: true, port: freePort + 1, routes: [{ match: 'path', value: '/blog', app: 'blog' }, { match: 'host', value: 'api.lan', app: 'api' }, { match: 'path', value: '/x', app: 'absent' }] });
  const P = px.port();
  let r = await req(P, '/blog/page?a=1');
  assert.deepStrictEqual(JSON.parse(r.body), { name: 'blog', url: '/page?a=1', prefix: '/blog', auth: null });
  r = await req(P, '/blog/go'); assert.strictEqual(r.headers.location, '/blog/login');
  r = await req(P, '/v1', { headers: { Host: 'api.lan' } }); assert.strictEqual(JSON.parse(r.body).name, 'api');
  r = await req(P, '/nulle-part'); assert.strictEqual(r.status, 404);
  r = await req(P, '/x/'); assert.strictEqual(r.status, 502);
  // WebSocket
  const ws = await new Promise((res) => {
    const s = net.connect(P, '127.0.0.1', () => s.write('GET /blog/ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
    let got = ''; s.on('data', (d) => { got += d; if (got.includes('101') && !got.includes('echo')) s.write('salut'); if (got.includes('echo:salut')) { s.destroy(); res(got); } });
  });
  assert.ok(ws.startsWith('HTTP/1.1 101'));
  // mot de passe : demandé, puis retiré avant d'atteindre l'app
  await px.update({ password: 'pw' });
  r = await req(P, '/blog/'); assert.strictEqual(r.status, 401);
  r = await req(P, '/blog/', { headers: { Authorization: `Basic ${Buffer.from('x:pw').toString('base64')}` } });
  assert.strictEqual(r.status, 200); assert.strictEqual(JSON.parse(r.body).auth, null);
  await px.close();
  ok('proxy : chemins (préfixe retiré, redirections), nom d’hôte, WebSocket, mot de passe, erreurs');

  // ---------- assistant IA : fichiers cités, corrections ----------
  const ai = require(path.join(SRC, 'ai'));
  const appDir = path.join(tmp, 'aiapp'); fs.mkdirSync(path.join(appDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'lib', 'db.js'), 'const port = process.env.PORT;\nconnect(prot);\n');
  const cited = ai.citedFiles(appDir, `Error\n    at Object.<anonymous> (${appDir}/lib/db.js:2:9)\n    at node_modules/x/y.js:3\n  File "/usr/lib/python3/x.py", line 3`);
  assert.deepStrictEqual(cited, [{ file: 'lib/db.js', line: 2 }]);
  assert.deepStrictEqual(ai.check(appDir, { file: 'lib/db.js', search: 'connect(prot)', replace: 'connect(port)' }), { applicable: true });
  assert.strictEqual(ai.check(appDir, { file: 'lib/db.js', search: 'absent', replace: '' }).applicable, false);
  assert.strictEqual(ai.check(appDir, { file: 'lib/new.js', search: '', replace: 'x' }).create, true);
  assert.throws(() => ai.update({ apiKey: 'pas-une-cle' }), /sk-ant/);
  assert.strictEqual(ai.detect('AIzaSyA0123456789abcdefghijklmnopqrstuv'), 'gemini');
  assert.strictEqual(ai.detect('abcdefghijABCDEFGHIJ0123456789ab'), 'mistral');
  assert.strictEqual(ai.detect('sk-ant-api03-test-0123456789abcdefghij'), 'anthropic');
  assert.throws(() => ai.update({ provider: 'anthropic', apiKey: 'AIzaSyA0123456789abcdefghijklmnopqrstuv' }), /ressemble à une clé Gemini/);
  // fournisseur choisi : la longueur exacte n'est plus imposée (formats qui évoluent), collage nettoyé
  assert.strictEqual(ai.update({ provider: 'mistral', apiKey: '  "Bearer ABCdef0123456789xyzABCdef0123456789"\n' }).provider, 'mistral');
  assert.strictEqual(ai.update({ provider: 'gemini', apiKey: 'GEMINI_API_KEY=AIzaSyShortButReal_key-0123' }).provider, 'gemini');
  assert.throws(() => ai.update({ provider: 'mistral', apiKey: 'abc' }), /trop courte/);
  assert.throws(() => ai.update({ provider: 'mistral', apiKey: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz' }), /ressemble à une clé Claude/);
  ai.update({ provider: 'mistral', apiKey: '' }); ai.update({ provider: 'gemini', apiKey: '' });
  assert.deepStrictEqual(ai.parse('```json\n{"summary":"s","cause":"c","fixes":[{"file":"a.js"}]}\n```').fixes, [{ file: 'a.js', description: '', search: '', replace: '' }]);
  ok('assistant IA : fichiers cités (hors bibliothèques), vérification des corrections, clés Claude / Mistral / Gemini reconnues');

  // ---------- ports : « adresse déjà utilisée » lue dans les logs, propriétaire d'un port ----------
  const lst = require(path.join(SRC, 'listening'));
  assert.strictEqual(lst.addrInUse('MSC000001: Failed to start service x: Address already in use /127.0.0.1:8090'), 8090);
  assert.strictEqual(lst.addrInUse('Error: listen EADDRINUSE: address already in use :::3000'), 3000);
  assert.strictEqual(lst.addrInUse('nginx: [emerg] bind() to 0.0.0.0:2080 failed (98: Address already in use)'), 2080);
  assert.strictEqual(lst.addrInUse('OSError: [Errno 98] Address already in use'), 0);
  assert.strictEqual(lst.addrInUse('Listening on 0.0.0.0:8080'), null);
  const busy = net.createServer(); const bp = await listen(busy);
  const own = lst.portOwner(bp);
  if (own) { assert.ok(own.inUse); assert.ok(own.owners.some((x) => x.pid === process.pid)); }
  busy.close();
  ok('ports : erreurs « déjà utilisé » reconnues (Java, Node, nginx, Python), propriétaire d’un port trouvé');
}

async function daemon() {
  // faux appareil distant (autre téléphone) et fausse API Anthropic
  const anthropic = http.createServer((q, r) => {
    let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => {
      const j = JSON.parse(b);
      anthropic.last = { headers: q.headers, body: j };
      r.writeHead(200, { 'Content-Type': 'application/json' });
      r.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: j.model, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 20 },
        content: [{ type: 'text', text: JSON.stringify({ summary: 'Variable mal orthographiée', cause: 'prot au lieu de port.', steps: ['Corriger la faute'], confidence: 'haute',
          fixes: [{ file: 'server.js', description: 'prot → port', search: 'listen(prot)', replace: 'listen(port)' }] }) }] }));
    });
  });
  const aPort = await listen(anthropic);
  // fausses API Mistral et Gemini (mistral.fail : panne simulée)
  const diag = (summary) => JSON.stringify({ summary, cause: 'c', steps: [], confidence: 'moyenne', fixes: [] });
  const mistral = http.createServer((q, r) => {
    let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => {
      mistral.last = { url: q.url, headers: q.headers, body: JSON.parse(b) };
      if (mistral.fail) { r.writeHead(503, { 'Content-Type': 'application/json' }); r.end(JSON.stringify({ message: 'overloaded' })); return; }
      r.writeHead(200, { 'Content-Type': 'application/json' });
      r.end(JSON.stringify({ model: 'mistral-large-2', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: diag('Vu par Mistral') } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
    });
  });
  const gemini = http.createServer((q, r) => {
    let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => {
      gemini.last = { url: q.url, headers: q.headers, body: JSON.parse(b) };
      r.writeHead(200, { 'Content-Type': 'application/json' });
      r.end(JSON.stringify({ modelVersion: 'gemini-2.5-pro', candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'réflexion', thought: true }, { text: diag('Vu par Gemini') }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } }));
    });
  });
  const mPort = await listen(mistral); const gPort = await listen(gemini);
  const env = { ...process.env, DROIDNODE_HOME: HOME, NO_COLOR: '1', DROIDNODE_VERIFY_MS: '1200', DROIDNODE_STATS_MS: '400', DROIDNODE_HISTORY_MS: '300', ANTHROPIC_BASE_URL: `http://127.0.0.1:${aPort}`, MISTRAL_BASE_URL: `http://127.0.0.1:${mPort}`, GEMINI_BASE_URL: `http://127.0.0.1:${gPort}` };
  const out = fs.openSync(path.join(tmp, 'daemon.log'), 'a');
  const d = spawn(process.execPath, [path.join(SRC, 'server.js')], { env, stdio: ['ignore', out, out] });
  const api = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
    return j;
  };
  try {
    await wait(() => api('GET', '/api/info'), 15000, 'démon');

    // ---------- déploiement depuis l'ordinateur ----------
    const proj = path.join(tmp, 'proj'); fs.mkdirSync(path.join(proj, 'node_modules', 'lourd'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: '@moi/site-web', scripts: { start: 'node server.js' } }));
    const server = (v) => `const port = process.env.PORT || 18631;\nrequire('http').createServer((q, r) => r.end('${v}')).listen(prot);\n`;
    fs.writeFileSync(path.join(proj, 'server.js'), server('v1').replace('listen(prot)', 'listen(port)'));
    fs.writeFileSync(path.join(proj, 'node_modules', 'lourd', 'x.js'), 'x'.repeat(10000));
    const cli = (...a) => execFileSync(process.execPath, [path.join(SRC, 'cli.js'), ...a], { env, encoding: 'utf8' });
    let o = cli('deploy', proj, '--to', `http://127.0.0.1:${PORT}/#token=${TOKEN}`, '--port', '18631');
    assert.match(o, /« site-web » créée/);
    await wait(async () => (await req(18631, '/')).body === 'v1', 15000, 'v1 en ligne');
    assert.ok(!fs.existsSync(path.join(HOME, 'apps', 'site-web', 'node_modules', 'lourd')), 'node_modules non envoyé');
    fs.writeFileSync(path.join(proj, 'server.js'), server('v2').replace('listen(prot)', 'listen(port)'));
    o = cli('deploy', proj, '--to', `127.0.0.1:${PORT}`, '--token', TOKEN);
    assert.match(o, /mise à jour/);
    await wait(async () => (await req(18631, '/')).body === 'v2', 15000, 'v2 en ligne');
    ok('deploy : dossier envoyé (sans node_modules), app créée puis mise à jour et redémarrée');

    // ---------- assistant IA (API simulée) ----------
    fs.writeFileSync(path.join(HOME, 'apps', 'site-web', 'server.js'), server('v3'));
    await api('POST', '/api/apps/site-web/restart').catch(() => {});
    await api('PATCH', '/api/apps/site-web', { secrets: { API_TOKEN: 'tres-secret-123' } });
    fs.appendFileSync(path.join(HOME, 'logs', 'site-web.log'), 'jeton tres-secret-123 refusé\n');
    await assert.rejects(api('POST', '/api/apps/site-web/ai/diagnose'), /clé API/);
    await api('PUT', '/api/ai', { apiKey: 'sk-ant-api03-test-0123456789abcdefghij' });
    assert.strictEqual((await api('GET', '/api/ai')).apiKey, '••••••');
    await wait(async () => /prot is not defined/.test((await api('GET', '/api/apps/site-web/logs')).logs), 15000, 'plantage');
    const ctx = await api('GET', '/api/apps/site-web/ai/context');
    assert.ok(ctx.files.includes('server.js') && ctx.files.includes('package.json'), JSON.stringify(ctx.files));
    const dg = await api('POST', '/api/apps/site-web/ai/diagnose');
    assert.strictEqual(dg.summary, 'Variable mal orthographiée');
    assert.strictEqual(dg.fixes[0].applicable, true);
    const sent = anthropic.last;
    assert.strictEqual(sent.body.model, 'claude-opus-5-5');
    assert.strictEqual(sent.body.output_config.format.type, 'json_schema');
    assert.strictEqual(sent.body.fallbacks, 'default');
    assert.match(sent.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
    assert.ok([sent.headers['x-api-key'], sent.headers.authorization].includes(sent.headers['x-api-key'] ? 'sk-ant-api03-test-0123456789abcdefghij' : 'Bearer sk-ant-api03-test-0123456789abcdefghij'), 'clé API envoyée');
    const prompt = JSON.stringify(sent.body.messages);
    assert.ok(prompt.includes('listen(prot)') && !prompt.includes('tres-secret-123'), 'code envoyé, secret masqué');
    await api('POST', '/api/apps/site-web/ai/apply', { ...dg.fixes[0], restart: true });
    assert.match(fs.readFileSync(path.join(HOME, 'apps', 'site-web', 'server.js'), 'utf8'), /listen\(port\)/);
    await wait(async () => (await req(18631, '/')).body === 'v3', 15000, 'corrigée');
    ok('assistant IA : contexte (secrets masqués), modèle, sortie structurée, correction appliquée et app relancée');

    // ---------- assistant IA : Mistral, Gemini, relais automatique ----------
    let av = await api('PUT', '/api/ai', { apiKey: 'AIzaSyA0123456789abcdefghijklmnopqrstuv' });
    assert.strictEqual(av.provider, 'gemini'); assert.strictEqual(av.providers.filter((x) => x.configured).length, 2);
    let g = await api('POST', '/api/apps/site-web/ai/diagnose');
    assert.strictEqual(g.summary, 'Vu par Gemini'); assert.strictEqual(g.provider, 'gemini');
    assert.match(gemini.last.url, /^\/v1beta\/models\/gemini-2\.5-pro:generateContent$/);
    assert.strictEqual(gemini.last.headers['x-goog-api-key'], 'AIzaSyA0123456789abcdefghijklmnopqrstuv');
    assert.strictEqual(gemini.last.body.generationConfig.responseMimeType, 'application/json');
    assert.ok(!JSON.stringify(gemini.last.body).includes('tres-secret-123'), 'secret masqué (Gemini)');
    av = await api('PUT', '/api/ai', { provider: 'mistral', apiKey: 'abcdefghijABCDEFGHIJ0123456789ab' });
    g = await api('POST', '/api/apps/site-web/ai/diagnose');
    assert.strictEqual(g.summary, 'Vu par Mistral'); assert.deepStrictEqual(g.tried, []);
    assert.strictEqual(mistral.last.url, '/v1/chat/completions');
    assert.strictEqual(mistral.last.headers.authorization, 'Bearer abcdefghijABCDEFGHIJ0123456789ab');
    assert.strictEqual(mistral.last.body.response_format.type, 'json_schema');
    mistral.fail = true;
    g = await api('POST', '/api/apps/site-web/ai/diagnose');
    assert.notStrictEqual(g.provider, 'mistral'); assert.strictEqual(g.tried[0].provider, 'mistral'); assert.match(g.tried[0].error, /indisponible/);
    await api('PUT', '/api/ai', { fallback: false });
    await assert.rejects(api('POST', '/api/apps/site-web/ai/diagnose'), /Mistral indisponible/);
    mistral.fail = false;
    av = await api('PUT', '/api/ai', { provider: 'mistral', apiKey: '' });
    assert.notStrictEqual(av.provider, 'mistral'); assert.ok(av.configured);
    await api('PUT', '/api/ai', { provider: 'anthropic' });
    ok('assistant IA : Gemini et Mistral (clé reconnue, format JSON), relais vers un autre fournisseur en cas de panne');

    // ---------- ports : ancienne instance tuée, port occupé expliqué ----------
    const pdir = path.join(tmp, 'portapp'); fs.mkdirSync(pdir);
    fs.writeFileSync(path.join(pdir, 'server.js'), "require('http').createServer((q, r) => r.end('ok')).listen(process.env.PORT);\n");
    fs.writeFileSync(path.join(pdir, 'package.json'), '{"name":"portapp"}');
    const holder = (port, extra) => spawn(process.execPath, ['-e', `require('net').createServer().listen(${port}, '127.0.0.1'); setInterval(() => {}, 1000)`], { env: { ...process.env, ...extra }, stdio: 'ignore', detached: true });
    const orphan = holder(18641, { STACKDROID_RUN: 'portapp' });
    const up = (port) => new Promise((r) => { const c = net.connect(port, '127.0.0.1'); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });
    await wait(() => up(18641), 5000, 'orphelin en écoute');
    await api('POST', '/api/apps', { name: 'portapp', dir: pdir, port: 18641, install: false, start: true });
    await wait(async () => (await fetch('http://127.0.0.1:18641/', { signal: AbortSignal.timeout(1000) }).then((r) => r.text())) === 'ok', 15000, 'app après orphelin');
    assert.match((await api('GET', '/api/apps/portapp/logs')).logs, /Ancienne instance encore en marche/);
    await wait(() => orphan.exitCode !== null || orphan.signalCode !== null, 3000, 'orphelin arrêté');
    await api('POST', '/api/apps/portapp/stop');
    const stranger = holder(18642, {});
    await wait(() => up(18642), 5000, 'port occupé');
    await api('PATCH', '/api/apps/portapp', { port: 18642 });
    await api('POST', '/api/apps/portapp/start');
    const plog = await wait(async () => { const l = (await api('GET', '/api/apps/portapp/logs')).logs; return /port 18642 est déjà pris/.test(l) && l; }, 15000, 'diagnostic du port');
    assert.match(plog, /port 18642 est déjà pris par le processus \d+ \(node\)/);
    assert.ok((await api('GET', '/api/apps/portapp')).portConflicts.some((x) => x.port === 18642));
    stranger.kill('SIGKILL');
    await api('POST', '/api/apps/portapp/stop').catch(() => {});
    ok('ports : ancienne instance encore en marche arrêtée au démarrage ; port occupé : coupable nommé dans les logs');

    // ---------- explorateur SQLite ----------
    const { DatabaseSync } = require('node:sqlite');
    const dbf = path.join(HOME, 'apps', 'site-web', 'data', 'app.sqlite');
    fs.mkdirSync(path.dirname(dbf), { recursive: true });
    const db = new DatabaseSync(dbf); db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, txt TEXT); INSERT INTO notes(txt) VALUES ('un'), ('deux')"); db.close();
    const t = await api('GET', '/api/apps/site-web/sqlite');
    assert.strictEqual(t.file, 'data/app.sqlite'); assert.strictEqual(t.tables[0].name, 'notes'); assert.strictEqual(t.tables[0].estimate, 2);
    const rows = await api('GET', '/api/apps/site-web/sqlite/rows?file=data/app.sqlite&table=notes&q=deu');
    assert.deepStrictEqual(rows.rows, [[2, 'deux']]);
    await api('PATCH', '/api/apps/site-web/sqlite/rows?file=data/app.sqlite', { table: 'notes', key: { id: 2 }, values: { txt: 'DEUX' } });
    await api('POST', '/api/apps/site-web/sqlite/rows?file=data/app.sqlite', { table: 'notes', values: { txt: 'trois' } });
    const q = await api('POST', '/api/apps/site-web/sqlite/query?file=data/app.sqlite', { sql: "SELECT txt FROM notes ORDER BY id; -- fin ; commentaire\nSELECT count(*) AS n FROM notes WHERE txt LIKE '%;%'", readOnly: true });
    assert.deepStrictEqual(q.results[0].rows, [['un'], ['DEUX'], ['trois']]); assert.deepStrictEqual(q.results[1].rows, [[0]]);
    await assert.rejects(api('POST', '/api/apps/site-web/sqlite/query', { sql: 'DELETE FROM notes', readOnly: true }), /readonly/);
    await assert.rejects(api('GET', '/api/apps/site-web/sqlite/rows?file=../../config.json&table=x'), /hors de l’app/);
    await wait(async () => (await api('GET', '/api/apps/site-web')).sqlite.length === 1, 35000, 'fichier SQLite listé');
    ok('SQLite : bases trouvées, lignes filtrées, modification, ajout, console (lecture seule), chemins protégés');

    // ---------- historique et page d'état ----------
    await wait(async () => (await api('GET', '/api/apps/site-web/history?range=24h')).points.length >= 1, 10000, 'historique');
    const sp = await api('PUT', '/api/status-page', { enabled: true, port: 18632, title: 'Mes services', labels: { 'site-web': 'Site' } });
    assert.ok(sp.listening);
    const page = await req(18632, '/'); assert.strictEqual(page.status, 200); assert.match(page.body, /Mes services/); assert.match(page.body, /Site/);
    assert.ok(!page.body.includes('18631'), 'aucun port sur la page publique');
    const js = JSON.parse((await req(18632, '/status.json')).body);
    assert.strictEqual(js.services[0].name, 'Site'); assert.strictEqual(js.services[0].state, 'up');
    ok('historique enregistré ; page d’état publique (HTML et JSON, sans détail technique)');

    // ---------- débogage Node.js ----------
    await api('PATCH', '/api/apps/site-web', { inspect: { port: 18633 } });
    await api('POST', '/api/apps/site-web/restart');
    const insp = await wait(async () => { const v = await api('GET', '/api/apps/site-web'); return v.inspector && v.inspector.open && v.inspector; }, 15000, 'inspecteur');
    assert.strictEqual(insp.port, 18633); assert.match(insp.url, /^ws:\/\/127\.0\.0\.1:18633\//);
    const list = JSON.parse((await req(18633, '/json/list')).body);
    assert.ok(list[0] && /server\.js/.test(list[0].url), 'inspecteur dans le processus de l’app, pas dans npm');
    await assert.rejects(api('PATCH', '/api/apps/site-web', { inspect: { port: 80 } }), /invalide/);
    await api('PATCH', '/api/apps/site-web', { inspect: false });
    ok('débogage : inspecteur ouvert dans le processus de l’app (pas npm), port vérifié');

    // ---------- batterie (réglage par app) ----------
    const v = await api('PATCH', '/api/apps/site-web', { power: { minBattery: 20, chargingOnly: false } });
    assert.deepStrictEqual(v.power, { minBattery: 20, chargingOnly: false });
    assert.ok(Array.isArray((await api('GET', '/api/power')).apps));
    ok('batterie : réglage enregistré par app');

    // ---------- autres appareils (le démon se pilote lui-même comme un autre téléphone) ----------
    await assert.rejects(api('POST', '/api/devices', { link: `http://127.0.0.1:${PORT}/#token=faux` }), /Token refusé/);
    const dev = await api('POST', '/api/devices', { link: `http://127.0.0.1:${PORT}/#token=${TOKEN}`, name: 'Salon' });
    assert.strictEqual(dev.online, true); assert.ok(dev.apps.some((a) => a.name === 'site-web'));
    assert.strictEqual(dev.token, '••••••');
    await api('POST', `/api/devices/${dev.id}/apps/site-web/stop`);
    assert.strictEqual((await api('GET', '/api/apps/site-web')).status, 'stopped');
    await api('POST', `/api/devices/${dev.id}/apps/site-web/start`);
    assert.match((await api('GET', `/api/devices/${dev.id}/open`)).url, /#token=v18$/);
    await api('DELETE', `/api/devices/${dev.id}`);
    ok('autres appareils : lien vérifié, apps listées, arrêt et démarrage à distance');

    // ---------- proxy et stacks par l'API ----------
    await wait(async () => (await req(18631, '/')).status === 200, 15000);
    await api('PUT', '/api/proxy', { enabled: true, port: 18634, password: '', routes: [{ match: 'path', value: '/site', app: 'site-web' }] });
    assert.strictEqual((await req(18634, '/site/')).body, 'v3');
    await api('DELETE', '/api/apps/site-web');
    assert.deepStrictEqual((await api('GET', '/api/proxy')).routes, [], 'règle retirée avec l’app');
    const parsed = await api('POST', '/api/stacks/parse', { compose: 'services:\n  web: { image: nginx, depends_on: [cache] }\n  cache: { image: redis }', name: 'demo' });
    assert.deepStrictEqual(parsed.order, ['cache', 'web']);
    await assert.rejects(api('POST', '/api/stacks', { name: 'demo', compose: 'services:\n  a: { image: x, environment: { P: "${PW}" } }' }), /PW/);
    assert.ok((await api('GET', '/api/catalog')).some((c) => c.id === 'uptime-kuma'));
    ok('proxy par l’API (règle retirée avec l’app), stacks : aperçu et variables manquantes, catalogue');

    // ---------- sauvegarde envoyée en ligne à la création ----------
    const put = [];
    const dav = http.createServer((q, r) => { q.resume(); q.on('end', () => { if (q.method === 'PUT') put.push(q.url); r.writeHead(q.method === 'PROPFIND' ? 207 : 201); r.end(q.method === 'PROPFIND' ? '<d:multistatus xmlns:d="DAV:"></d:multistatus>' : ''); }); });
    const dp = await listen(dav);
    await api('PUT', '/api/cloud', { type: 'webdav', url: `http://127.0.0.1:${dp}/`, passphrase: 'une-phrase-longue' });
    const bk = await api('POST', '/api/backups', { secrets: false });
    assert.deepStrictEqual(bk.cloud, { sent: true, encrypted: true });
    assert.ok(put.some((u) => u.endsWith(bk.file)));
    dav.close();
    ok('sauvegarde : envoyée en ligne (chiffrée) dès sa création');
  } finally {
    d.kill('SIGTERM');
    await new Promise((r) => { d.on('exit', r); setTimeout(r, 15000); });
    anthropic.close(); mistral.close(); gemini.close();
  }
}

(async () => {
  await unit();
  await daemon();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('v18 OK');
  process.exit(0);
})().catch((e) => {
  console.error('✖', e.stack || e.message);
  try { console.error(fs.readFileSync(path.join(tmp, 'daemon.log'), 'utf8').slice(-4000)); } catch (_) { /* pas de démon */ }
  process.exit(1);
});
