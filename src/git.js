'use strict';
// Petites fonctions Git. Toujours execFile + tableau d'arguments (pas de shell),
// et GIT_TERMINAL_PROMPT=0 pour ne jamais rester bloqué sur une demande de mot de passe.
const { execFile } = require('child_process');

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };

function git(cwd, args, { timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: ENV, timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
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
  git, clone, isRepo, head, currentBranch, fetch, pull, remoteUrl, upstreamHead,
  aheadBehind, changedFiles, status, log, branches, checkout,
};
