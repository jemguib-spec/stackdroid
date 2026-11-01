'use strict';
// Infos système, réseau et Git global pour l'interface (aucune dépendance).
// Les commandes Termux:API (termux-wifi-*, termux-battery-status) sont utilisées
// si elles sont installées, sinon les infos correspondantes valent null.
const os = require('os');
const fs = require('fs');
const net = require('net');
const dns = require('dns').promises;
const path = require('path');
const { execFile } = require('child_process');
const git = require('./git');
const { isTermux, isApp, HOME: DN_HOME } = require('./paths');

function run(cmd, args = [], { timeout = 5000, cwd } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, cwd, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || (err && err.message) || '').trim() }));
  });
}
async function runJson(cmd, args, timeout = 6000) {
  const r = await run(cmd, args, { timeout });
  if (!r.ok) return null;
  try { return JSON.parse(r.out); } catch (_) { return null; }
}
let hasTermuxApi;
async function termuxApi() {
  if (hasTermuxApi === undefined) hasTermuxApi = (await run('sh', ['-c', 'command -v termux-battery-status'])).ok;
  return hasTermuxApi;
}

// ---------------------------------------------------------------- réseau
function interfaces() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    const list = (addrs || []).map((a) => ({ address: a.address, family: a.family === 4 ? 'IPv4' : a.family === 6 ? 'IPv6' : a.family, cidr: a.cidr, mac: a.mac }));
    const internal = (addrs || []).every((a) => a.internal);
    const kind = internal ? 'loopback' : /^wlan|^wl|^ap/.test(name) ? 'wifi' : /^rmnet|^ccmni|^pdp|^wwan|^ppp/.test(name) ? 'mobile'
      : /^eth|^en|^usb|^rndis/.test(name) ? 'ethernet' : /^tun|^tap|^wg|^ipsec/.test(name) ? 'vpn' : 'other';
    out.push({ name, kind, internal, mac: list.find((a) => a.mac && a.mac !== '00:00:00:00:00:00')?.mac || null, addresses: list });
  }
  const order = { wifi: 0, ethernet: 1, mobile: 2, vpn: 3, other: 4, loopback: 5 };
  return out.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
}

/** Adresses IPv4 joignables depuis le réseau local. */
function lanAddresses() {
  return interfaces().filter((i) => !i.internal).flatMap((i) => i.addresses.filter((a) => a.family === 'IPv4').map((a) => ({ iface: i.name, kind: i.kind, address: a.address })));
}

/** Sockets TCP en écoute, lus dans /proc/net (peut être interdit sur Android récent). */
function listeningPorts() {
  const seen = new Map();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let txt; try { txt = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    for (const line of txt.split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 4 || c[3] !== '0A') continue; // 0A = LISTEN
      const [hex, phex] = c[1].split(':');
      const port = parseInt(phex, 16);
      const v4 = (h) => h.match(/../g).reverse().map((x) => parseInt(x, 16)).join('.');
      let addr;
      if (hex.length === 8) addr = v4(hex);
      else if (/^0+$/.test(hex)) addr = '::';
      else if (hex === '00000000000000000000000001000000') addr = '::1';
      else if (hex.startsWith('0000000000000000FFFF0000')) addr = v4(hex.slice(24));
      else addr = 'IPv6';
      const key = port + '|' + addr;
      if (!seen.has(key)) seen.set(key, { port, address: addr, uid: Number(c[7]) });
    }
  }
  return { available: seen.size > 0 || fs.existsSync('/proc/net/tcp'), ports: [...seen.values()].sort((a, b) => a.port - b.port) };
}

async function wifiInfo() {
  if (!isTermux || !(await termuxApi())) return null;
  return runJson('termux-wifi-connectioninfo', []);
}
async function setWifi(enabled) {
  if (!isTermux || !(await termuxApi())) throw new Error('Termux:API requis (pkg install termux-api + app Termux:API)');
  const r = await run('termux-wifi-enable', [enabled ? 'true' : 'false'], { timeout: 8000 });
  if (!r.ok) throw new Error(r.err || 'Échec');
  return { ok: true };
}
async function wifiScan() {
  if (!isTermux || !(await termuxApi())) throw new Error('Termux:API requis (pkg install termux-api + app Termux:API)');
  const list = await runJson('termux-wifi-scaninfo', [], 15000);
  if (!Array.isArray(list)) throw new Error('Scan impossible (localisation activée ? permission accordée à Termux:API ?)');
  return list.map((n) => ({ ssid: n.ssid, bssid: n.bssid, rssi: n.rssi, frequency: n.frequency_mhz, security: n.capabilities }))
    .sort((a, b) => b.rssi - a.rssi);
}

async function network() {
  return { interfaces: interfaces(), wifi: await wifiInfo(), termuxApi: isTermux && (await termuxApi()), hostname: os.hostname() };
}

/** Test de connectivité : résolution DNS puis connexion TCP, avec latences. */
async function probe(host, port = 443) {
  if (typeof host !== 'string' || !/^[a-zA-Z0-9.:[\]-]{1,253}$/.test(host)) throw Object.assign(new Error('Hôte invalide'), { status: 400 });
  port = Number(port) || 443;
  if (port < 1 || port > 65535) throw Object.assign(new Error('Port invalide'), { status: 400 });
  const res = { host, port, dns: null, tcp: null };
  let ip = host;
  if (!net.isIP(host)) {
    const t = Date.now();
    try { const a = await dns.lookup(host); ip = a.address; res.dns = { ok: true, ms: Date.now() - t, address: ip }; }
    catch (e) { res.dns = { ok: false, ms: Date.now() - t, error: e.code || e.message }; return res; }
  }
  const t = Date.now();
  res.tcp = await new Promise((resolve) => {
    const s = net.connect({ host: ip, port, timeout: 5000 });
    s.once('connect', () => { s.destroy(); resolve({ ok: true, ms: Date.now() - t }); });
    s.once('timeout', () => { s.destroy(); resolve({ ok: false, ms: Date.now() - t, error: 'délai dépassé' }); });
    s.once('error', (e) => resolve({ ok: false, ms: Date.now() - t, error: e.code || e.message }));
  });
  return res;
}

// ---------------------------------------------------------------- système
function disk(dir) {
  try {
    const s = fs.statfsSync(dir);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch (_) { return null; }
}
let lastCpu = null;
function cpuUsage() {
  const t = os.cpus().reduce((acc, c) => { for (const [k, v] of Object.entries(c.times)) acc[k] = (acc[k] || 0) + v; return acc; }, {});
  const total = Object.values(t).reduce((a, b) => a + b, 0);
  const prev = lastCpu; lastCpu = { total, idle: t.idle || 0 };
  if (!prev || total === prev.total) return null;
  return Math.max(0, Math.min(1, 1 - (lastCpu.idle - prev.idle) / (total - prev.total)));
}

let versionsCache;
async function versions() {
  if (!versionsCache) {
    const [npm, g] = await Promise.all([run('npm', ['-v'], { timeout: 20000 }), git.version().catch(() => null)]);
    versionsCache = { node: process.version, npm: npm.ok ? npm.out : null, git: g };
  }
  return versionsCache;
}

async function system() {
  const cpus = os.cpus();
  const battery = isTermux && (await termuxApi()) ? await runJson('termux-battery-status', []) : null;
  return {
    hostname: os.hostname(), platform: process.platform, arch: process.arch, termux: isTermux, app: isApp,
    release: os.release(), uptime: os.uptime(),
    cpu: { model: cpus[0]?.model || '?', cores: cpus.length, load: os.loadavg(), usage: cpuUsage() },
    memory: { total: os.totalmem(), free: os.freemem() },
    storage: disk(os.homedir()), data: disk(DN_HOME),
    battery, versions: await versions(),
  };
}

// ---------------------------------------------------------------- Git global
const CRED_FILE = path.join(os.homedir(), '.git-credentials');

// ~/.gitconfig lu/écrit directement quand le binaire git est absent (app autonome)
const GITCONFIG = path.join(os.homedir(), '.gitconfig');
function iniRead() {
  const out = {}; let sec = '';
  let txt = ''; try { txt = fs.readFileSync(GITCONFIG, 'utf8'); } catch (_) { return out; }
  for (const raw of txt.split('\n')) {
    const l = raw.trim();
    const m = l.match(/^\[([^\]\s"]+)(?:\s+"([^"]*)")?\]$/);
    if (m) { sec = m[2] != null ? `${m[1]}.${m[2]}` : m[1]; continue; }
    const kv = l.match(/^([A-Za-z0-9-]+)\s*=\s*(.*)$/);
    if (kv && sec) out[`${sec}.${kv[1]}`.toLowerCase()] = kv[2].replace(/^"(.*)"$/, '$1');
  }
  return out;
}
function iniWrite(cfg) {
  const secs = {};
  for (const [k, v] of Object.entries(cfg)) { const i = k.lastIndexOf('.'); (secs[k.slice(0, i)] = secs[k.slice(0, i)] || []).push([k.slice(i + 1), v]); }
  const txt = Object.entries(secs).map(([s, kv]) => { const d = s.indexOf('.'); const head = d < 0 ? `[${s}]` : `[${s.slice(0, d)} "${s.slice(d + 1)}"]`; return head + '\n' + kv.map(([k, v]) => `\t${k} = ${/[\s#;]/.test(v) ? JSON.stringify(v) : v}`).join('\n'); }).join('\n');
  fs.writeFileSync(GITCONFIG, txt + '\n');
}
async function gitConfigGet(key) {
  if ((await git.engine()) === 'iso') return iniRead()[key.toLowerCase()] || '';
  const r = await run('git', ['config', '--global', '--get', key]); return r.ok ? r.out : '';
}
async function gitConfigSet(key, value) {
  if ((await git.engine()) === 'iso') { const c = iniRead(); if (value) c[key.toLowerCase()] = value; else delete c[key.toLowerCase()]; iniWrite(c); return; }
  const r = value ? await run('git', ['config', '--global', key, value]) : await run('git', ['config', '--global', '--unset', key]);
  if (!r.ok && value) throw new Error(r.err || 'git config a échoué');
}

function readCreds() {
  let txt = ''; try { txt = fs.readFileSync(CRED_FILE, 'utf8'); } catch (_) { /* aucun */ }
  return txt.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { try { return new URL(l); } catch (_) { return null; } }).filter(Boolean);
}
function writeCreds(urls) {
  fs.writeFileSync(CRED_FILE, urls.map((u) => u.toString().replace(/\/$/, '')).join('\n') + (urls.length ? '\n' : ''), { mode: 0o600 });
}
function credList() {
  return readCreds().map((u) => ({ host: u.host, protocol: u.protocol.replace(':', ''), username: decodeURIComponent(u.username), token: u.password ? '••••' + decodeURIComponent(u.password).slice(-4) : '' }));
}

const SSH_KEY = path.join(os.homedir(), '.ssh', 'id_ed25519');
function sshPublicKey() {
  for (const f of [SSH_KEY + '.pub', path.join(os.homedir(), '.ssh', 'id_rsa.pub')]) {
    try { return { file: f, key: fs.readFileSync(f, 'utf8').trim() }; } catch (_) { /* suivant */ }
  }
  return null;
}

async function gitGlobal() {
  const [name, email, helper] = await Promise.all([gitConfigGet('user.name'), gitConfigGet('user.email'), gitConfigGet('credential.helper')]);
  return { name, email, credentialHelper: helper, credentials: credList(), ssh: sshPublicKey(), engine: await git.engine(), sshSupported: (await git.engine()) === 'cli' };
}
async function setIdentity({ name, email }) {
  if (name !== undefined) await gitConfigSet('user.name', String(name).trim());
  if (email !== undefined) await gitConfigSet('user.email', String(email).trim());
  return gitGlobal();
}
async function addCredential({ host, username, token }) {
  host = String(host || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^[a-zA-Z0-9.-]+(:\d+)?$/.test(host)) throw Object.assign(new Error('Hôte invalide (ex. github.com)'), { status: 400 });
  if (!token) throw Object.assign(new Error('Token requis'), { status: 400 });
  const u = new URL('https://' + host);
  u.username = encodeURIComponent(String(username || 'x-access-token').trim());
  u.password = encodeURIComponent(String(token).trim());
  writeCreds([...readCreds().filter((x) => x.host !== u.host), u]);
  if (!(await gitConfigGet('credential.helper'))) await gitConfigSet('credential.helper', 'store');
  return gitGlobal();
}
async function removeCredential(host) {
  writeCreds(readCreds().filter((x) => x.host !== host));
  return gitGlobal();
}
async function generateSshKey(comment) {
  if (sshPublicKey()) throw Object.assign(new Error('Une clé SSH existe déjà'), { status: 409 });
  fs.mkdirSync(path.dirname(SSH_KEY), { recursive: true, mode: 0o700 });
  const r = await run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', String(comment || `droidnode@${os.hostname()}`).slice(0, 100), '-f', SSH_KEY], { timeout: 20000 });
  if (!r.ok) throw new Error(r.err.includes('ENOENT') ? 'ssh-keygen introuvable (pkg install openssh)' : r.err);
  return gitGlobal();
}

/** Dépôts GitHub : ceux du compte du token enregistré, ou ceux d'un utilisateur public. */
async function githubRepos(user) {
  const cred = readCreds().find((u) => u.host === 'github.com');
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'droidnode' };
  if (cred && cred.password) headers.Authorization = 'Bearer ' + decodeURIComponent(cred.password);
  let url;
  if (user) {
    if (!/^[a-zA-Z0-9-]{1,39}$/.test(user)) throw Object.assign(new Error('Nom d\'utilisateur invalide'), { status: 400 });
    url = `https://api.github.com/users/${user}/repos?per_page=100&sort=updated`;
  } else {
    if (!headers.Authorization) throw Object.assign(new Error('Ajoutez un token GitHub (Identifiants) ou cherchez un utilisateur'), { status: 400 });
    url = 'https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member';
  }
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`GitHub : ${j.message || r.status}`), { status: r.status === 404 ? 404 : 502 });
  return j.map((x) => ({
    name: x.name, fullName: x.full_name, description: x.description, private: x.private, fork: x.fork,
    cloneUrl: x.clone_url, sshUrl: x.ssh_url, branch: x.default_branch, language: x.language,
    stars: x.stargazers_count, updatedAt: x.pushed_at || x.updated_at,
  }));
}

/** Lit les scripts npm d'un dossier. */
function npmScripts(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts || {}; } catch (_) { return null; }
}

// ---------------------------------------------------------------- boot (Termux:Boot)
const BOOT_FILE = path.join(os.homedir(), '.termux', 'boot', 'droidnode');
// En mode app, le récepteur BOOT_COMPLETED (Java) teste la présence de ce fichier.
const APP_BOOT_FLAG = path.join(DN_HOME, 'boot.enabled');
function bootStatus() {
  if (isApp) return { enabled: fs.existsSync(APP_BOOT_FLAG), file: APP_BOOT_FLAG, termux: false, app: true };
  return { enabled: fs.existsSync(BOOT_FILE), file: BOOT_FILE, termux: isTermux, app: false };
}
function setBoot(on) {
  if (isApp) { if (on) fs.writeFileSync(APP_BOOT_FLAG, '1'); else fs.rmSync(APP_BOOT_FLAG, { force: true }); return bootStatus(); }
  if (!on) { fs.rmSync(BOOT_FILE, { force: true }); return bootStatus(); }
  fs.mkdirSync(path.dirname(BOOT_FILE), { recursive: true });
  const cli = path.join(__dirname, 'cli.js');
  fs.writeFileSync(BOOT_FILE, `#!/data/data/com.termux/files/usr/bin/sh\ntermux-wake-lock\n"${process.execPath}" "${cli}" daemon start\n`, { mode: 0o755 });
  return bootStatus();
}

module.exports = {
  bootStatus, setBoot, network, interfaces, lanAddresses, listeningPorts, probe, wifiScan, setWifi,
  system, gitGlobal, setIdentity, addCredential, removeCredential, generateSshKey, githubRepos, npmScripts, git,
};
