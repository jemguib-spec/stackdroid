'use strict';
// Comptes Git (token HTTPS par hôte) et clé SSH.
// Les tokens restent dans ~/.droidnode/credentials.json (0600) et ne sont jamais renvoyés par l'API :
// Git les obtient via GIT_ASKPASS (src/askpass.js), donc jamais écrits dans les URLs ni dans .git/config.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { HOME } = require('./paths');

const FILE = path.join(HOME, 'credentials.json');
const ASKPASS = path.join(HOME, 'askpass.sh');
const SSH_DIR = path.join(os.homedir(), '.ssh');
const SSH_KEY = path.join(SSH_DIR, 'id_ed25519');
const HOST_RE = /^[a-z0-9.-]+(:\d+)?$/i;

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { return { accounts: {} }; }
}
function save(data) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.chmodSync(FILE, 0o600);
}

function getAccount(host) { return load().accounts[host.toLowerCase()] || null; }

function publicAccounts() {
  return Object.entries(load().accounts).map(([host, a]) => ({
    host, username: a.username, login: a.login || a.username, name: a.name || null,
    token: a.token ? `${a.token.slice(0, 4)}…${a.token.slice(-4)}` : null, addedAt: a.addedAt,
  }));
}

async function githubApi(token, p) {
  const res = await fetch(`https://api.github.com${p}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'droidnode' },
  });
  if (res.status === 401) throw Object.assign(new Error('Token GitHub refusé (invalide ou expiré)'), { status: 400 });
  if (!res.ok) throw new Error(`GitHub API : HTTP ${res.status}`);
  return res.json();
}

async function addAccount({ host = 'github.com', token, username }) {
  host = String(host).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!HOST_RE.test(host)) throw Object.assign(new Error('Hôte invalide'), { status: 400 });
  token = String(token || '').trim();
  if (!token) throw Object.assign(new Error('Token manquant'), { status: 400 });
  const acc = { token, username: username || null, addedAt: new Date().toISOString() };
  if (host === 'github.com') {
    const me = await githubApi(token, '/user');
    acc.login = me.login; acc.name = me.name || null;
    acc.username = acc.username || me.login;
  }
  if (!acc.username) acc.username = 'oauth2'; // GitLab, Gitea… acceptent le token comme mot de passe
  const data = load();
  data.accounts[host] = acc;
  save(data);
  return publicAccounts().find((a) => a.host === host);
}

function removeAccount(host) {
  const data = load();
  delete data.accounts[String(host).toLowerCase()];
  save(data);
}

async function githubRepos() {
  const acc = getAccount('github.com');
  if (!acc) throw Object.assign(new Error('Aucun compte GitHub connecté'), { status: 400 });
  const repos = await githubApi(acc.token, '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member');
  return repos.map((r) => ({
    fullName: r.full_name, name: r.name, private: r.private, defaultBranch: r.default_branch,
    cloneUrl: r.clone_url, sshUrl: r.ssh_url, description: r.description, updatedAt: r.pushed_at,
  }));
}

// ---------- GIT_ASKPASS ----------
function which(bin) {
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(d, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch (_) { /* suivant */ }
  }
  return null;
}

/** Écrit un petit script shell qui appelle askpass.js avec le bon binaire node (chemins absolus, compatible Termux). */
function askpassPath() {
  const sh = which('sh') || '/bin/sh';
  const script = `#!${sh}\nexec "${process.execPath}" "${path.join(__dirname, 'askpass.js')}" "$@"\n`;
  let cur = null;
  try { cur = fs.readFileSync(ASKPASS, 'utf8'); } catch (_) { /* absent */ }
  if (cur !== script) { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(ASKPASS, script, { mode: 0o700 }); }
  return ASKPASS;
}

/** Variables d'environnement pour toute commande git lancée par DroidNode. */
function gitEnv() {
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: askpassPath(),
    // accepte la clé d'un serveur SSH inconnu la 1re fois (sinon git reste bloqué), refuse si elle change ensuite
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes',
  };
}

// ---------- SSH ----------
function sshInfo() {
  let publicKey = null;
  try { publicKey = fs.readFileSync(SSH_KEY + '.pub', 'utf8').trim(); } catch (_) { /* pas de clé */ }
  return { available: !!which('ssh-keygen'), exists: !!publicKey, publicKey, path: SSH_KEY + '.pub' };
}

function run(cmd, args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, env: { ...process.env, ...gitEnv() } }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${stdout}${stderr}`.trim() }));
  });
}

async function sshGenerate() {
  if (sshInfo().exists) return sshInfo();
  if (!which('ssh-keygen')) throw new Error('ssh-keygen introuvable (Termux : pkg install openssh)');
  fs.mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 });
  const r = await run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', `droidnode@${os.hostname()}`, '-f', SSH_KEY]);
  if (r.code !== 0) throw new Error(r.out || 'ssh-keygen a échoué');
  return sshInfo();
}

/** ssh -T git@host : GitHub/GitLab répondent par un message de bienvenue contenant le login. */
async function sshTest(host = 'github.com') {
  if (!HOST_RE.test(host)) throw Object.assign(new Error('Hôte invalide'), { status: 400 });
  const r = await run('ssh', ['-T', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', `git@${host}`]);
  const m = r.out.match(/Hi ([\w.-]+)!|Welcome to GitLab, @?([\w.-]+)/);
  if (m) return { ok: true, login: m[1] || m[2], message: r.out };
  return { ok: false, message: r.out || `ssh a échoué (code ${r.code})` };
}

module.exports = {
  load, getAccount, publicAccounts, addAccount, removeAccount, githubRepos,
  gitEnv, sshInfo, sshGenerate, sshTest, FILE,
};
