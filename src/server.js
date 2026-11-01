#!/usr/bin/env node
'use strict';
// Démon DroidNode : API HTTP + interface web, supervise les apps.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Manager } = require('./manager');
const net = require('net');
const { spawn } = require('child_process');
const { loadConfig, saveConfig, PID_FILE, ROOT, DAEMON_LOG, isApp } = require('./paths');
const git = require('./git');
const sys = require('./system');

const cfg = loadConfig();
const manager = new Manager();
const pkg = require('../package.json');
const PUBLIC = path.join(ROOT, 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const listening = { host: cfg.host, port: cfg.port };
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

function configView() {
  const saved = loadConfig();
  const all = listening.host === '0.0.0.0' || listening.host === '::';
  const lan = sys.lanAddresses().filter((a) => all || a.address === listening.host);
  return {
    host: saved.host, port: saved.port, listening,
    needsRestart: saved.host !== listening.host || saved.port !== listening.port,
    urls: [{ label: 'Ce téléphone', url: `http://127.0.0.1:${listening.port}` }]
      .concat(lan.map((a) => ({ label: `${a.iface} (${a.kind})`, url: `http://${a.address}:${listening.port}` }))),
    boot: sys.bootStatus(),
  };
}

function patchConfig(b) {
  const saved = loadConfig();
  if (b.host !== undefined) {
    const h = String(b.host).trim();
    const ok = ['127.0.0.1', '0.0.0.0', 'localhost'].includes(h) || (net.isIPv4(h) && sys.lanAddresses().some((a) => a.address === h));
    if (!ok) throw bad(`Adresse d'écoute invalide : ${h}`);
    saved.host = h;
  }
  if (b.port !== undefined) {
    const p = Number(b.port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535) throw bad('Port invalide (1024-65535)');
    saved.port = p;
  }
  saveConfig(saved);
  return configView();
}

/** Relance le démon : un petit processus attend la fin de celui-ci puis redémarre. */
function restartDaemon() {
  // Dans l'app Android, le service relance automatiquement Node.js quand il s'arrête.
  if (isApp) { setTimeout(() => shutdown('redémarrage'), 150); return { ok: true }; }
  const cli = path.join(__dirname, 'cli.js');
  const out = fs.openSync(DAEMON_LOG, 'a');
  const script = `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done; exec "${process.execPath}" "${cli}" daemon start`;
  spawn('sh', ['-c', script], { detached: true, stdio: ['ignore', out, out] }).unref();
  setTimeout(() => shutdown('redémarrage'), 150);
  return { ok: true };
}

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

async function selfUpdate() {
  if (isApp) throw new Error("Dans l'app Android, installez le nouvel APK pour mettre DroidNode à jour");
  if (!(await git.isRepo(ROOT))) throw new Error("DroidNode n'a pas été installé via git clone");
  const before = await git.head(ROOT);
  await git.pull(ROOT);
  const after = await git.head(ROOT);
  return { updated: before !== after, from: before, to: after };
}

const routes = [
  ['GET', /^\/api\/info$/, async () => ({
    name: 'droidnode', version: pkg.version, node: process.version, pid: process.pid,
    uptime: Math.round(process.uptime()), platform: process.platform, apps: Object.keys(manager.apps).length,
    app: isApp, git: await git.engine(),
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
  ['POST', /^\/api\/self-update$/, async () => selfUpdate()],
  ['POST', /^\/api\/shutdown$/, async () => { setTimeout(() => shutdown('API'), 100); return { ok: true }; }],
  ['POST', /^\/api\/daemon\/restart$/, async () => restartDaemon()],
  ['GET', /^\/api\/daemon\/logs$/, async (m, b, url) => ({ logs: tail(DAEMON_LOG, Number(url.searchParams.get('lines')) || 200) })],

  // réglages du démon
  ['GET', /^\/api\/config$/, async () => configView()],
  ['PATCH', /^\/api\/config$/, async (m, b) => patchConfig(b)],
  ['POST', /^\/api\/config\/token$/, async () => {
    const saved = loadConfig(); saved.token = crypto.randomBytes(16).toString('hex'); saveConfig(saved);
    cfg.token = saved.token; return { token: saved.token };
  }],
  ['POST', /^\/api\/boot$/, async (m, b) => sys.setBoot(!!b.enabled)],

  // système & réseau
  ['GET', /^\/api\/system$/, async () => ({ ...(await sys.system()), daemon: { pid: process.pid, uptime: Math.round(process.uptime()), memory: process.memoryUsage().rss, version: pkg.version } })],
  ['GET', /^\/api\/network$/, async () => ({ ...(await sys.network()), listening, ports: portsWithApps() })],
  ['POST', /^\/api\/network\/probe$/, async (m, b) => sys.probe(b.host, b.port)],
  ['POST', /^\/api\/network\/wifi$/, async (m, b) => sys.setWifi(!!b.enabled)],
  ['GET', /^\/api\/network\/wifi\/scan$/, async () => sys.wifiScan()],

  // Git global
  ['GET', /^\/api\/git$/, async () => sys.gitGlobal()],
  ['PATCH', /^\/api\/git\/identity$/, async (m, b) => sys.setIdentity(b)],
  ['POST', /^\/api\/git\/credentials$/, async (m, b) => sys.addCredential(b)],
  ['DELETE', /^\/api\/git\/credentials\/([^/]+)$/, async (m) => sys.removeCredential(m[1])],
  ['POST', /^\/api\/git\/ssh$/, async (m, b) => sys.generateSshKey(b.comment)],
  ['GET', /^\/api\/github\/repos$/, async (m, b, url) => sys.githubRepos(url.searchParams.get('user') || '')],
  ['GET', /^\/api\/apps\/([^/]+)$/, async (m) => manager.view(m[1])],
  ['PATCH', /^\/api\/apps\/([^/]+)$/, async (m, b) => manager.update_config(m[1], b)],
  ['DELETE', /^\/api\/apps\/([^/]+)$/, async (m, b, url) => { await manager.remove(m[1], url.searchParams.get('files') === '1'); return { ok: true }; }],
  ['POST', /^\/api\/apps\/([^/]+)\/start$/, async (m) => manager.start(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/stop$/, async (m) => manager.stop(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/restart$/, async (m) => manager.restart(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/install$/, async (m) => { await manager.installDeps(m[1]); return { ok: true }; }],
  ['POST', /^\/api\/apps\/([^/]+)\/update$/, async (m, b) => manager.update(m[1], { force: !!b.force })],
  ['POST', /^\/api\/apps\/([^/]+)\/check$/, async (m) => manager.checkUpdates(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/checkout$/, async (m, b) => manager.checkout(m[1], b.branch)],
  ['GET', /^\/api\/apps\/([^/]+)\/scripts$/, async (m) => ({ scripts: manager.scripts(m[1]) })],
  ['POST', /^\/api\/apps\/([^/]+)\/run$/, async (m, b) => manager.runScript(m[1], b.script)],
  ['GET', /^\/api\/apps\/([^/]+)\/git$/, async (m) => manager.gitInfo(m[1])],
  ['GET', /^\/api\/apps\/([^/]+)\/logs$/, async (m, b, url) => ({ logs: manager.readLogs(m[1], Number(url.searchParams.get('lines')) || 200) })],
  ['DELETE', /^\/api\/apps\/([^/]+)\/logs$/, async (m) => { manager.clearLogs(m[1]); return { ok: true }; }],
];

function tail(file, lines) {
  try {
    const size = fs.statSync(file).size; const len = Math.min(size, 256 * 1024);
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
    return buf.toString('utf8').split('\n').slice(-Math.max(1, lines) - 1).join('\n');
  } catch (_) { return ''; }
}

function portsWithApps() {
  const r = sys.listeningPorts();
  const byPort = {};
  for (const a of Object.values(manager.apps)) if (a.port) byPort[a.port] = a.name;
  byPort[listening.port] = byPort[listening.port] || 'droidnode';
  return { available: r.available, list: r.ports.map((p) => ({ ...p, app: byPort[p.port] || null })) };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname];
    try { return send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), type); } catch (_) { return send(res, 404, { error: 'Introuvable' }); }
  }
  if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Introuvable' });
  if (!authorized(req, url)) return send(res, 401, { error: 'Token invalide' });

  for (const [method, re, handler] of routes) {
    if (method !== req.method) continue;
    const m = url.pathname.match(re);
    if (!m) continue;
    try {
      if (m[1]) m[1] = decodeURIComponent(m[1]);
      const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
      return send(res, 200, await handler(m, body, url));
    } catch (err) {
      return send(res, err.status || 500, { error: err.message });
    }
  }
  send(res, 404, { error: 'Route inconnue' });
});

let closing = false;
async function shutdown(reason) {
  if (closing) return;
  closing = true;
  console.log(`[droidnode] arrêt (${reason}), arrêt des apps…`);
  server.close();
  await manager.shutdown();
  try { if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_FILE); } catch (_) { /* ignore */ }
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => {}); // survivre à la fermeture de la session Termux

server.on('error', (err) => {
  console.error(`[droidnode] impossible d'écouter sur ${cfg.host}:${cfg.port} : ${err.message}`);
  process.exit(1);
});

server.listen(cfg.port, cfg.host, async () => {
  fs.writeFileSync(PID_FILE, String(process.pid));
  console.log(`[droidnode] v${pkg.version} en écoute sur http://${cfg.host}:${cfg.port}`);
  await manager.boot();
  if (isApp) selfTest();
});

/** App Android : vérifie que node, npm et Git sont utilisables (visible dans le journal du démon). */
function selfTest() {
  const { execFile } = require('child_process');
  execFile('sh', ['-c', 'node -v && npm -v'], { timeout: 60000 }, async (err, out, errOut) => {
    const [n, m] = String(out || '').trim().split('\n');
    if (err) console.log(`[droidnode] auto-test ÉCHEC : ${(errOut || err.message).trim()}`);
    else console.log(`[droidnode] auto-test OK : node ${n}, npm ${m}, git ${await git.version().catch(() => '?')}`);
  });
}
