#!/usr/bin/env node
'use strict';
// Démon DroidNode : API HTTP + interface web, supervise les apps.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Manager } = require('./manager');
const { loadConfig, PID_FILE, ROOT, HOME, isAndroid } = require('./paths');
const git = require('./git');
const credentials = require('./credentials');
const log = require('./logger');
const { Network } = require('./network');
const { postgres } = require('./postgres');

const cfg = loadConfig();
const manager = new Manager();
const network = new Network((name) => (manager.apps[name] ? { ...manager.apps[name], ports: manager.ports(name) } : null));
// auto-test (CI sur émulateur Android uniquement)
const selftest = process.env.DROIDNODE_SELFTEST ? require('./android/selftest') : null;
const pkg = require('../package.json');
const UI = path.join(ROOT, 'public', 'index.html');

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = type.startsWith('application/json') ? JSON.stringify(body) : body;
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new Error('Requête trop grosse')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (_) { reject(Object.assign(new Error('JSON invalide'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function authorized(req, url) {
  const h = req.headers.authorization || '';
  const given = h.startsWith('Bearer ') ? h.slice(7) : (url.searchParams.get('token') || '');
  const a = Buffer.from(given); const b = Buffer.from(cfg.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const routes = [
  ['GET', /^\/api\/info$/, async () => ({
    name: 'droidnode', version: pkg.version, port, android: !!process.env.DROIDNODE_ANDROID, node: process.version, pid: process.pid,
    uptime: Math.round(process.uptime()), platform: process.platform, apps: Object.keys(manager.apps).length,
  })],
  ['GET', /^\/api\/apps$/, async () => manager.list()],
  ['POST', /^\/api\/apps$/, async (m, b) => manager.add(b)],
  ['POST', /^\/api\/update-all$/, async () => {
    const out = {};
    for (const n of Object.keys(manager.apps)) {
      if (!manager.apps[n].repo) continue;
      try { out[n] = await manager.update(n); } catch (e) { out[n] = { error: e.message }; }
    }
    return out;
  }],
  ['GET', /^\/api\/postgres$/, async () => postgres.status()],
  ['POST', /^\/api\/postgres\/start$/, async () => { await postgres.ensure(); return postgres.status(); }],
  ['POST', /^\/api\/shutdown$/, async () => { setTimeout(() => shutdown('API'), 100); return { ok: true }; }],
  // --- connexion Git ---
  ['GET', /^\/api\/git\/accounts$/, async () => ({ accounts: credentials.publicAccounts() })],
  ['POST', /^\/api\/git\/accounts$/, async (m, b) => credentials.addAccount(b)],
  ['DELETE', /^\/api\/git\/accounts\/([^/]+)$/, async (m) => { credentials.removeAccount(m[1]); return { ok: true }; }],
  ['GET', /^\/api\/git\/repos$/, async () => credentials.githubRepos()],
  ['POST', /^\/api\/git\/probe$/, async (m, b) => git.probe(b.url)],
  // --- journal du démon ---
  ['GET', /^\/api\/daemon\/logs$/, async (m, b, url) => ({
    lines: log.read({ lines: Number(url.searchParams.get('lines')) || 300, level: url.searchParams.get('level') || 'debug', q: url.searchParams.get('q') || '' }),
  })],
  ['DELETE', /^\/api\/daemon\/logs$/, async () => { log.clear(); log.info('démon', 'Journal vidé'); return { ok: true }; }],
  // --- réseau ---
  ['GET', /^\/api\/network$/, async () => network.list()],
  ['POST', /^\/api\/network\/shares$/, async (m, b) => network.add(b)],
  ['PATCH', /^\/api\/network\/shares\/([^/]+)$/, async (m, b) => network.update(m[1], b)],
  ['DELETE', /^\/api\/network\/shares\/([^/]+)$/, async (m) => { await network.remove(m[1]); return { ok: true }; }],
  ['GET', /^\/api\/apps\/([^/]+)$/, async (m) => manager.view(m[1])],
  ['PATCH', /^\/api\/apps\/([^/]+)$/, async (m, b) => manager.update_config(m[1], b)],
  ['DELETE', /^\/api\/apps\/([^/]+)$/, async (m, b, url) => { await network.forgetApp(m[1]); await manager.remove(m[1], url.searchParams.get('files') === '1'); return { ok: true }; }],
  ['POST', /^\/api\/apps\/([^/]+)\/start$/, async (m) => manager.start(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/stop$/, async (m) => manager.stop(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/restart$/, async (m) => manager.restart(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/install$/, async (m) => { await manager.installDeps(m[1]); return { ok: true }; }],
  ['POST', /^\/api\/apps\/([^/]+)\/reinstall$/, async (m) => { await manager.reinstall(m[1]); return manager.view(m[1]); }],
  ['POST', /^\/api\/apps\/([^/]+)\/update$/, async (m, b) => manager.update(m[1], { force: !!b.force })],
  ['POST', /^\/api\/apps\/([^/]+)\/check$/, async (m) => manager.checkUpdates(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/checkout$/, async (m, b) => manager.checkout(m[1], b.branch)],
  ['GET', /^\/api\/apps\/([^/]+)\/diag$/, async (m) => {
    const v = manager.view(m[1]);
    const ports = v.ports.length ? v.ports.map((p) => p.port) : v.port ? [v.port] : [];
    return require('./diag').diagnose({ app: m[1], ports, pid: v.pid, pgPid: postgres.child && postgres.child.pid });
  }],
  ['GET', /^\/api\/apps\/([^/]+)\/exec$/, async (m) => manager.terminalInfo(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/exec$/, async (m, b) => manager.runCommand(m[1], b.command, { pause: typeof b.pause === 'boolean' ? b.pause : undefined })],
  ['GET', /^\/api\/apps\/([^/]+)\/exec\/([a-f0-9]+)$/, async (m, b, url) => manager.jobOutput(m[1], m[2], url.searchParams.get('from') || 0)],
  ['POST', /^\/api\/apps\/([^/]+)\/exec\/([a-f0-9]+)\/input$/, async (m, b) => manager.jobInput(m[1], m[2], b.data, !!b.eof)],
  ['POST', /^\/api\/apps\/([^/]+)\/exec\/([a-f0-9]+)\/kill$/, async (m) => manager.jobKill(m[1], m[2])],
  ['GET', /^\/api\/apps\/([^/]+)\/git$/, async (m) => manager.gitInfo(m[1])],
  ['GET', /^\/api\/apps\/([^/]+)\/logs$/, async (m, b, url) => ({ logs: manager.readLogs(m[1], Number(url.searchParams.get('lines')) || 200) })],
  ['DELETE', /^\/api\/apps\/([^/]+)\/logs$/, async (m) => { manager.clearLogs(m[1]); return { ok: true }; }],
];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return send(res, 200, fs.readFileSync(UI), 'text/html; charset=utf-8');
  }
  if (selftest && url.pathname === '/selftest') return send(res, 200, selftest.state());
  if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Introuvable' });
  if (!authorized(req, url)) {
    log.warn('api', `Token refusé : ${req.method} ${url.pathname} depuis ${(req.socket.remoteAddress || '').replace(/^::ffff:/, '')}`);
    return send(res, 401, { error: 'Token invalide' });
  }

  for (const [method, re, handler] of routes) {
    if (method !== req.method) continue;
    const m = url.pathname.match(re);
    if (!m) continue;
    try {
      if (m[1]) m[1] = decodeURIComponent(m[1]);
      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      if (req.method !== 'GET') log.debug('api', `${req.method} ${url.pathname} (${(req.socket.remoteAddress || '').replace(/^::ffff:/, '')})`);
      return send(res, 200, await handler(m, body, url));
    } catch (err) {
      if (!err.status || err.status >= 500) log.error('api', `${req.method} ${url.pathname} : ${err.message}`);
      else log.warn('api', `${req.method} ${url.pathname} : ${err.message}`);
      return send(res, err.status || 500, { error: err.message });
    }
  }
  send(res, 404, { error: 'Route inconnue' });
});

let closing = false;
async function shutdown(reason) {
  if (closing) return;
  closing = true;
  log.info('démon', `Arrêt (${reason}), arrêt des apps et des partages…`);
  server.close();
  await network.shutdown();
  await manager.shutdown();
  try { if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_FILE); } catch (_) { /* ignore */ }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => {}); // survivre à la fermeture de la session Termux
process.on('uncaughtException', (e) => log.error('démon', `Exception non gérée : ${e.stack || e.message}`));
process.on('unhandledRejection', (e) => log.error('démon', `Promesse rejetée : ${e && (e.stack || e.message || e)}`));

// Dans l'app Android, un autre programme (ancienne version Termux, autre build de DroidNode…) peut
// déjà occuper le port : on prend le suivant libre et on l'écrit dans ui.json pour que l'app le trouve.
const UI_FILE = path.join(HOME, 'ui.json');
let port = cfg.port;
const maxPort = isAndroid ? cfg.port + 20 : cfg.port;
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && port < maxPort) {
    log.warn('démon', `Port ${port} déjà utilisé par un autre programme, essai sur ${port + 1}`);
    port += 1;
    return setTimeout(() => server.listen(port, cfg.host), 50);
  }
  log.error('démon', `Impossible d'écouter sur ${cfg.host}:${port} : ${err.message}`);
  process.exit(1);
});

server.once('listening', async () => {
  fs.writeFileSync(PID_FILE, String(process.pid));
  try { fs.writeFileSync(UI_FILE, JSON.stringify({ host: cfg.host, port, pid: process.pid }), { mode: 0o600 }); } catch (_) { /* ignore */ }
  log.info('démon', `v${pkg.version} démarré (pid ${process.pid}, node ${process.version}) sur http://${cfg.host}:${port}`);
  await manager.boot();
  await network.boot();
  if (selftest) selftest.start(manager);
});
server.listen(port, cfg.host);
