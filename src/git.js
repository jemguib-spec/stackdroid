'use strict';
// Petites fonctions Git. Toujours execFile + tableau d'arguments (pas de shell),
// et GIT_TERMINAL_PROMPT=0 pour ne jamais rester bloqué sur une demande de mot de passe.
const { execFile } = require('child_process');
const credentials = require('./credentials');

function git(cwd, args, { timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...credentials.gitEnv() };
    execFile('git', args, { cwd, env, timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error((stderr || err.message || '').trim() || 'git a échoué');
        e.code = err.code;
        return reject(e);
      }
      resolve(stdout.trim());
    });
  });
}

function checkUrl(url) {
  if (typeof url !== 'string' || !url || url.startsWith('-')) throw new Error('URL de dépôt invalide');
}
/**
 * Accepte « user/repo », « github.com/user/repo », une URL https/ssh/git/file.
 * Utilise SSH pour GitHub si une clé existe et qu'aucun token GitHub n'est enregistré.
 */
function normalizeUrl(input) {
  let s = String(input || '').trim().replace(/\/+$/, '');
  if (!s) throw new Error('URL de dépôt manquante');
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) s = `github.com/${s}`;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?\/[\w.-]+\/[\w.\/-]+$/i.test(s)) {
    const host = s.split('/')[0];
    const pathPart = s.slice(host.length + 1).replace(/\.git$/, '');
    const useSsh = host === 'github.com' && !credentials.getAccount(host) && credentials.sshInfo().exists;
    s = useSsh ? `git@${host}:${pathPart}.git` : `https://${host}/${pathPart}.git`;
  }
  checkUrl(s);
  return s;
}

/** Interroge un dépôt distant sans le cloner : branches + branche par défaut. Sert aussi de test d'accès. */
async function probe(url) {
  url = normalizeUrl(url);
  let out;
  try {
    out = await git(process.cwd(), ['ls-remote', '--symref', '--', url, 'HEAD', 'refs/heads/*'], { timeout: 30000 });
  } catch (e) {
    const msg = e.message;
    if (/Authentication failed|could not read Username|terminal prompts disabled|403/i.test(msg)) {
      throw Object.assign(new Error('Accès refusé : dépôt privé ? Connectez un compte Git (token) ou utilisez une clé SSH.'), { status: 400 });
    }
    if (/Permission denied \(publickey\)/i.test(msg)) {
      throw Object.assign(new Error('Clé SSH refusée : ajoutez votre clé publique dans les réglages du serveur Git.'), { status: 400 });
    }
    if (/not found|does not exist|Repository not found/i.test(msg)) {
      throw Object.assign(new Error('Dépôt introuvable (ou privé sans accès).'), { status: 400 });
    }
    throw Object.assign(new Error(msg), { status: 400 });
  }
  const branches = []; let defaultBranch = null;
  for (const line of out.split('\n')) {
    const sym = line.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/);
    if (sym) { defaultBranch = sym[1]; continue; }
    const h = line.match(/\trefs\/heads\/(.+)$/);
    if (h) branches.push(h[1]);
  }
  return { url, branches: branches.sort(), defaultBranch: defaultBranch || branches[0] || null, empty: !branches.length };
}

function checkRef(ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || /[\s~^:?*\[\\]/.test(ref)) {
    throw new Error('Nom de branche invalide');
  }
}

async function clone(url, dir, branch) {
  checkUrl(url);
  const args = ['clone'];
  if (branch) { checkRef(branch); args.push('--branch', branch); }
  args.push('--', url, dir);
  return git(process.cwd(), args, { timeout: 15 * 60000 });
}

async function isRepo(dir) {
  try { return (await git(dir, ['rev-parse', '--is-inside-work-tree'])) === 'true'; } catch (_) { return false; }
}

const head = (dir) => git(dir, ['rev-parse', 'HEAD']);
const currentBranch = (dir) => git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
const fetch = (dir) => git(dir, ['fetch', '--prune', 'origin'], { timeout: 5 * 60000 });
const pull = (dir) => git(dir, ['pull', '--ff-only'], { timeout: 5 * 60000 });

async function remoteUrl(dir) {
  try { return await git(dir, ['remote', 'get-url', 'origin']); } catch (_) { return null; }
}

async function upstreamHead(dir) {
  try { return await git(dir, ['rev-parse', '@{u}']); } catch (_) { return null; }
}

/** Nombre de commits en retard / en avance sur la branche distante (après fetch). */
async function aheadBehind(dir) {
  try {
    const out = await git(dir, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
    const [ahead, behind] = out.split(/\s+/).map(Number);
    return { ahead, behind };
  } catch (_) { return { ahead: 0, behind: 0 }; }
}

async function changedFiles(dir, from, to) {
  const out = await git(dir, ['diff', '--name-only', from, to]);
  return out ? out.split('\n') : [];
}

async function status(dir) {
  const out = await git(dir, ['status', '--porcelain']);
  return out ? out.split('\n') : [];
}

async function log(dir, n = 15) {
  const SEP = '\x1f';
  const out = await git(dir, ['log', `-n${Math.min(Math.max(+n || 15, 1), 200)}`,
    `--pretty=format:%h${SEP}%an${SEP}%ar${SEP}%s`]);
  if (!out) return [];
  return out.split('\n').map((l) => {
    const [hash, author, date, subject] = l.split(SEP);
    return { hash, author, date, subject };
  });
}

async function branches(dir) {
  const out = await git(dir, ['branch', '-a', '--format=%(refname:short)']);
  const set = new Set();
  for (const b of out.split('\n')) {
    if (!b || b.endsWith('/HEAD') || b === 'origin') continue;
    set.add(b.replace(/^origin\//, ''));
  }
  return [...set].sort();
}

async function checkout(dir, branch) {
  checkRef(branch);
  await fetch(dir).catch(() => {});
  return git(dir, ['checkout', branch]);
}

module.exports = {
  git, normalizeUrl, probe, clone, isRepo, head, currentBranch, fetch, pull, remoteUrl, upstreamHead,
  aheadBehind, changedFiles, status, log, branches, checkout,
};
