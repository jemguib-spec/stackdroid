'use strict';
// Comptes Git (token HTTPS par hôte).
// Les tokens restent dans <DROIDNODE_HOME>/credentials.json (0600) et ne sont jamais renvoyés par l'API ;
// git.js les fournit à isomorphic-git via onAuth, donc jamais écrits dans les URLs ni dans .git/config.
const fs = require('fs');
const path = require('path');
const { HOME } = require('./paths');

const FILE = path.join(HOME, 'credentials.json');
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

/** Branches d'un dépôt GitHub (owner/repo), branche par défaut en premier. */
async function githubBranches(fullName) {
  const acc = getAccount('github.com');
  if (!acc) throw Object.assign(new Error('Aucun compte GitHub connecté'), { status: 400 });
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(fullName))) throw Object.assign(new Error('Dépôt invalide'), { status: 400 });
  const [repo, list] = await Promise.all([githubApi(acc.token, `/repos/${fullName}`), githubApi(acc.token, `/repos/${fullName}/branches?per_page=100`)]);
  const names = list.map((b) => b.name);
  return [repo.default_branch, ...names.filter((n) => n !== repo.default_branch)].filter(Boolean);
}

/** Crée un dépôt sur le compte GitHub connecté (pour publier une app créée sur le téléphone). */
async function githubCreateRepo({ name, private: priv = true, description } = {}) {
  const acc = getAccount('github.com');
  if (!acc) throw Object.assign(new Error('Connectez d’abord votre compte GitHub (Comptes Git)'), { status: 400 });
  if (!/^[\w.-]{1,100}$/.test(String(name || ''))) throw Object.assign(new Error('Nom de dépôt invalide'), { status: 400 });
  const api = process.env.DROIDNODE_GITHUB_API || 'https://api.github.com';
  const res = await fetch(`${api}/user/repos`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${acc.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'droidnode', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, private: !!priv, description: description || 'Publié depuis StackDroid', auto_init: false }),
  });
  const j = await res.json().catch(() => ({}));
  if (res.status === 422) throw Object.assign(new Error(`Le dépôt « ${name} » existe déjà sur votre compte (ou nom refusé)`), { status: 409 });
  if (!res.ok) throw Object.assign(new Error(`GitHub : ${j.message || 'HTTP ' + res.status}`), { status: 400 });
  return { fullName: j.full_name, cloneUrl: j.clone_url, htmlUrl: j.html_url, private: j.private, defaultBranch: j.default_branch };
}

module.exports = { load, getAccount, publicAccounts, addAccount, removeAccount, githubRepos, githubBranches, githubCreateRepo, FILE };
