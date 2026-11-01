'use strict';
// Git en pur JavaScript (isomorphic-git) : aucun binaire git requis, fonctionne dans l'app Android.
// Authentification HTTPS par token via onAuth (compte enregistré pour l'hôte) — jamais dans les URLs.
const fs = require('fs');
const path = require('path');
const igit = require('isomorphic-git');
const http = require('isomorphic-git/http/node');
const credentials = require('./credentials');

const AUTHOR = { name: 'DroidNode', email: 'droidnode@localhost' };

function hostOf(url) {
  try { return new URL(url).host.toLowerCase(); } catch (_) { return null; }
}
function auth(url) {
  return {
    onAuth: () => {
      const acc = hostOf(url) && credentials.getAccount(hostOf(url));
      return acc ? { username: acc.username, password: acc.token } : undefined;
    },
    // identifiants refusés : on abandonne au lieu de boucler
    onAuthFailure: () => ({ cancel: true }),
  };
}

/** Traduit les erreurs isomorphic-git en messages compréhensibles. */
function friendly(e) {
  const code = e && (e.data && e.data.statusCode);
  let msg = e && e.message ? e.message : String(e);
  if (code === 401 || code === 403 || /UserCanceledError|401|403/.test(msg)) {
    msg = 'Accès refusé : dépôt privé ? Connectez un compte Git (token) ou vérifiez ses droits.';
  } else if (code === 404 || /404/.test(msg)) {
    msg = 'Dépôt introuvable (ou privé sans accès).';
  } else if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH/.test(msg)) {
    msg = `Serveur Git injoignable (${msg.match(/E[A-Z_]+/)[0]}) — connexion internet ?`;
  } else if (e && e.code === 'CheckoutConflictError') {
    msg = `Fichiers modifiés localement, opération annulée : ${(e.data && e.data.filepaths || []).slice(0, 5).join(', ')}`;
  } else if (e && e.code === 'FastForwardError') {
    msg = 'Impossible d’avancer en fast-forward : la branche locale a divergé du dépôt distant.';
  }
  const out = new Error(msg);
  out.status = 400;
  out.code = e && e.code;
  return out;
}
const wrap = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { throw friendly(e); } };

function checkUrl(url) {
  if (typeof url !== 'string' || !url || url.startsWith('-')) throw Object.assign(new Error('URL de dépôt invalide'), { status: 400 });
  if (!/^https?:\/\//i.test(url)) {
    throw Object.assign(new Error('Seules les adresses HTTPS sont prises en charge (ex. https://github.com/moi/projet)'), { status: 400 });
  }
}
function checkRef(ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || /[\s~^:?*\[\\]|\.\./.test(ref)) {
    throw Object.assign(new Error('Nom de branche invalide'), { status: 400 });
  }
}

/** Accepte « user/repo », « github.com/user/repo », « git@github.com:user/repo.git » ou une URL https. */
function normalizeUrl(input) {
  let s = String(input || '').trim().replace(/\/+$/, '');
  if (!s) throw Object.assign(new Error('URL de dépôt manquante'), { status: 400 });
  const ssh = s.match(/^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/);
  if (ssh) s = `${ssh[1]}/${ssh[2]}`;
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) s = `github.com/${s}`;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?\/.+/i.test(s)) s = `https://${s}`;
  if (/^https:\/\/(github\.com|gitlab\.com|bitbucket\.org)\/[^/]+\/[^/]+$/i.test(s) && !s.endsWith('.git')) s += '.git';
  checkUrl(s);
  return s;
}

/** Interroge un dépôt distant sans le cloner : branches + branche par défaut. Sert aussi de test d'accès. */
const probe = wrap(async (input) => {
  const url = normalizeUrl(input);
  const refs = await igit.listServerRefs({ http, url, symrefs: true, protocolVersion: 1, ...auth(url) });
  const branches = refs.filter((r) => r.ref.startsWith('refs/heads/')).map((r) => r.ref.slice(11)).sort();
  const head = refs.find((r) => r.ref === 'HEAD');
  const def = head && head.target ? head.target.replace(/^refs\/heads\//, '') : null;
  return { url, branches, defaultBranch: def || branches[0] || null, empty: !branches.length };
});

const clone = wrap(async (url, dir, branch) => {
  checkUrl(url);
  if (branch) checkRef(branch);
  await igit.clone({ fs, http, dir, url, ref: branch || undefined, singleBranch: false, ...auth(url) });
});

async function isRepo(dir) { return fs.existsSync(path.join(dir, '.git')); }

const head = (dir) => igit.resolveRef({ fs, dir, ref: 'HEAD' });
async function currentBranch(dir) { return (await igit.currentBranch({ fs, dir, fullname: false })) || 'HEAD'; }
async function remoteUrl(dir) { try { return (await igit.getConfig({ fs, dir, path: 'remote.origin.url' })) || null; } catch (_) { return null; } }

const fetch = wrap(async (dir) => {
  const url = await remoteUrl(dir);
  if (!url) throw new Error('Pas de dépôt distant (origin)');
  await igit.fetch({ fs, http, dir, remote: 'origin', prune: true, ...auth(url) });
});

const pull = wrap(async (dir) => {
  const url = await remoteUrl(dir);
  if (!url) throw new Error('Pas de dépôt distant (origin)');
  const ref = await currentBranch(dir);
  await igit.fastForward({ fs, http, dir, ref, singleBranch: true, author: AUTHOR, ...auth(url) });
});

async function upstreamHead(dir) {
  try { return await igit.resolveRef({ fs, dir, ref: `refs/remotes/origin/${await currentBranch(dir)}` }); } catch (_) { return null; }
}

/** Nombre de commits jusqu'à `stop` en remontant depuis `from` (null si non trouvé dans la limite). */
async function distance(dir, from, stop, limit = 1000) {
  const commits = await igit.log({ fs, dir, ref: from, depth: limit });
  const i = commits.findIndex((c) => c.oid === stop);
  return i === -1 ? null : i;
}

/** Commits en avance / en retard par rapport à origin/<branche> (après fetch). */
async function aheadBehind(dir) {
  try {
    const local = await head(dir);
    const remote = await upstreamHead(dir);
    if (!remote || local === remote) return { ahead: 0, behind: 0 };
    const behind = await distance(dir, remote, local);
    const ahead = await distance(dir, local, remote);
    return { ahead: ahead || 0, behind: behind == null ? (ahead == null ? 1 : 0) : behind };
  } catch (_) { return { ahead: 0, behind: 0 }; }
}

async function changedFiles(dir, from, to) {
  const out = [];
  await igit.walk({
    fs, dir, trees: [igit.TREE({ ref: from }), igit.TREE({ ref: to })],
    map: async (file, [a, b]) => {
      if (file === '.') return undefined;
      const [ta, tb] = await Promise.all([a && a.type(), b && b.type()]);
      if (ta === 'tree' || tb === 'tree') return true; // descendre dans les dossiers
      const [oa, ob] = await Promise.all([a && a.oid(), b && b.oid()]);
      if (oa !== ob) out.push(file);
      return undefined;
    },
  });
  return out;
}

/** Fichiers modifiés localement (format proche de `git status --porcelain`). */
async function status(dir) {
  const rows = await igit.statusMatrix({ fs, dir, filter: (f) => !f.startsWith('node_modules/') });
  const out = [];
  for (const [file, h, w, s] of rows) {
    if (h === 1 && w === 1 && s === 1) continue;
    out.push(`${h === 0 ? '??' : w === 0 ? ' D' : ' M'} ${file}`);
  }
  return out;
}

function ago(ts) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (s < 60) return 'à l’instant';
  if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
  if (s < 86400) return `il y a ${Math.floor(s / 3600)} h`;
  if (s < 30 * 86400) return `il y a ${Math.floor(s / 86400)} j`;
  return new Date(ts * 1000).toLocaleDateString('fr-FR');
}

async function log(dir, n = 15) {
  const commits = await igit.log({ fs, dir, depth: Math.min(Math.max(+n || 15, 1), 200) });
  return commits.map((c) => ({
    hash: c.oid.slice(0, 7), author: c.commit.author.name, date: ago(c.commit.author.timestamp),
    subject: c.commit.message.split('\n')[0],
  }));
}

async function branches(dir) {
  const set = new Set(await igit.listBranches({ fs, dir }));
  try { for (const b of await igit.listBranches({ fs, dir, remote: 'origin' })) if (b !== 'HEAD') set.add(b); } catch (_) { /* pas de remote */ }
  return [...set].sort();
}

const checkout = wrap(async (dir, branch) => {
  checkRef(branch);
  await fetch(dir).catch(() => {});
  const local = await igit.listBranches({ fs, dir });
  if (!local.includes(branch)) {
    // crée la branche locale à partir de origin/<branche> et la fait suivre
    const oid = await igit.resolveRef({ fs, dir, ref: `refs/remotes/origin/${branch}` });
    await igit.branch({ fs, dir, ref: branch, object: oid });
    await igit.setConfig({ fs, dir, path: `branch.${branch}.remote`, value: 'origin' });
    await igit.setConfig({ fs, dir, path: `branch.${branch}.merge`, value: `refs/heads/${branch}` });
  }
  await igit.checkout({ fs, dir, ref: branch });
});

/**
 * Ramène la branche courante (et les fichiers) au commit `oid` : sert au retour arrière après une
 * mise à jour ratée. Les fichiers suivis par Git sont remis tels qu'ils étaient ; node_modules et les
 * fichiers ignorés ne sont pas touchés.
 */
const resetTo = wrap(async (dir, oid) => {
  if (!/^[0-9a-f]{40}$/.test(String(oid))) throw Object.assign(new Error('Commit invalide'), { status: 400 });
  const branch = await currentBranch(dir);
  if (branch !== 'HEAD') {
    await igit.writeRef({ fs, dir, ref: `refs/heads/${branch}`, value: oid, force: true });
    await igit.checkout({ fs, dir, ref: branch, force: true });
  } else {
    await igit.checkout({ fs, dir, ref: oid, force: true });
  }
});

/** Sujet du commit `oid` (ou null). */
async function subject(dir, oid) {
  try { return (await igit.readCommit({ fs, dir, oid })).commit.message.split('\n')[0]; } catch (_) { return null; }
}

module.exports = {
  normalizeUrl, probe, clone, isRepo, head, currentBranch, fetch, pull, remoteUrl, upstreamHead,
  aheadBehind, changedFiles, status, log, branches, checkout, resetTo, subject,
};
