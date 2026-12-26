'use strict';
// Git en pur JavaScript (isomorphic-git) : aucun binaire git requis, fonctionne dans l'app Android.
// Authentification HTTPS par token via onAuth (compte enregistré pour l'hôte) — jamais dans les URLs.
const fs = require('fs');
const path = require('path');
const igit = require('isomorphic-git');
const http = require('isomorphic-git/http/node');
const credentials = require('./credentials');
const settings = require('./settings');
const { hunks } = require('./diff');

const AUTHOR = { name: 'StackDroid', email: 'droidnode@localhost' };

/**
 * Identité des commits faits depuis le téléphone : réglée dans Comptes Git, sinon le compte GitHub
 * connecté (adresse « noreply » de GitHub), sinon « StackDroid ».
 */
function author() {
  const a = settings.get('gitAuthor');
  if (a && a.name && a.email) return { name: a.name, email: a.email };
  const gh = credentials.getAccount('github.com');
  if (gh && gh.login) return { name: gh.name || gh.login, email: `${gh.login}@users.noreply.github.com` };
  return AUTHOR;
}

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
  } else if (e && e.code === 'PushRejectedError') {
    msg = 'Envoi refusé : le dépôt distant a des commits que vous n’avez pas. Récupérez-les (Mettre à jour) puis réessayez.';
  } else if (e && e.code === 'MergeConflictError') {
    msg = `Conflit sur : ${(e.data && e.data.filepaths || []).slice(0, 5).join(', ')} — les mêmes lignes ont changé des deux côtés.`;
  } else if (e && e.code === 'MergeNotSupportedError') {
    msg = 'Fusion impossible automatiquement (conflit complexe). Gardez vos changements de côté ou annulez-les.';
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

/** Avancement d'un clone (0 à 1) d'après les phases annoncées par Git. */
const CLONE_PHASES = { 'Counting objects': [0, 0.1], 'Compressing objects': [0.1, 0.2], 'Receiving objects': [0.2, 0.6], 'Resolving deltas': [0.6, 0.8], 'Updating workdir': [0.8, 1] };
const cloneProgress = (fn) => ({ phase, loaded, total }) => { const p = CLONE_PHASES[phase]; if (p && total) fn(p[0] + (p[1] - p[0]) * Math.min(1, loaded / total)); };

const clone = wrap(async (url, dir, branch, onProgress = () => {}) => {
  checkUrl(url);
  if (branch) checkRef(branch);
  await igit.clone({ fs, http, dir, url, ref: branch || undefined, singleBranch: false, onProgress: cloneProgress(onProgress), ...auth(url) });
});

/**
 * Fichiers d'un dépôt distant sans le garder : clone léger (dernier commit, sans extraire les fichiers)
 * dans un dossier temporaire. read(liste) → contenu des fichiers demandés. Renvoie { branch, commit, files, contents }.
 */
const scan = wrap(async (input, { branch = null, tmp, read = () => [] } = {}) => {
  const url = normalizeUrl(input);
  if (branch) checkRef(branch);
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    await igit.clone({ fs, http, dir: tmp, url, ref: branch || undefined, singleBranch: true, depth: 1, noCheckout: true, ...auth(url) });
    const commit = await igit.resolveRef({ fs, dir: tmp, ref: 'HEAD' });
    const files = await igit.listFiles({ fs, dir: tmp, ref: 'HEAD' });
    const contents = {};
    for (const f of read(files).slice(0, 10)) {
      try { contents[f] = Buffer.from((await igit.readBlob({ fs, dir: tmp, oid: commit, filepath: f })).blob).toString('utf8').slice(0, 200000); } catch (_) { /* illisible */ }
    }
    return { url, branch: (await igit.currentBranch({ fs, dir: tmp, fullname: false })) || branch, commit, files, contents };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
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
  await igit.fastForward({ fs, http, dir, ref, singleBranch: true, author: author(), ...auth(url) });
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

// ---------- écriture : depuis le téléphone ----------
const SKIP_DIRS = /^(node_modules|\.git)(\/|$)/;

/** Fichiers modifiés, avec leur état : added | modified | deleted (fichiers ignorés exclus). */
async function changes(dir) {
  const rows = await igit.statusMatrix({ fs, dir, filter: (f) => !SKIP_DIRS.test(f) });
  const out = [];
  for (const [file, h, w] of rows) {
    const st = h === 0 && w === 2 ? 'added' : h === 1 && w === 0 ? 'deleted' : h === 1 && w === 2 ? 'modified' : null;
    if (st) out.push({ file, status: st });
  }
  return out;
}

function checkPath(file) {
  const f = String(file || '');
  if (!f || f.startsWith('/') || f.split('/').some((p) => p === '..' || p === '.git')) throw Object.assign(new Error('Chemin invalide'), { status: 400 });
  return f;
}

async function readHead(dir, file) {
  try {
    const oid = await head(dir);
    const { blob } = await igit.readBlob({ fs, dir, oid, filepath: file });
    return Buffer.from(blob);
  } catch (_) { return null; }
}
const isBin = (buf) => { if (!buf) return false; const n = Math.min(buf.length, 8000); for (let i = 0; i < n; i++) if (buf[i] === 0) return true; return false; };

/** Différences d'un fichier entre le dernier commit et le dossier. */
async function diff(dir, file) {
  file = checkPath(file);
  const before = await readHead(dir, file);
  let after = null; try { after = fs.readFileSync(path.join(dir, file)); } catch (_) { /* supprimé */ }
  if (isBin(before) || isBin(after)) return { file, binary: true };
  if ((before && before.length > 1e6) || (after && after.length > 1e6)) return { file, tooBig: true, hunks: [] };
  return { file, ...hunks(before ? before.toString('utf8') : '', after ? after.toString('utf8') : '') };
}

/** Annule les modifications locales d'un fichier (retour au dernier commit ; nouveau fichier : supprimé). */
const discard = wrap(async (dir, file) => {
  file = checkPath(file);
  const before = await readHead(dir, file);
  const abs = path.join(dir, file);
  if (before == null) { fs.rmSync(abs, { force: true }); await igit.remove({ fs, dir, filepath: file }).catch(() => {}); return { file, removed: true }; }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, before);
  await igit.add({ fs, dir, filepath: file }).catch(() => {});
  return { file, restored: true };
});

/** Commit des fichiers choisis (tous les fichiers modifiés par défaut). */
const commit = wrap(async (dir, { message, files } = {}) => {
  message = String(message || '').trim();
  if (!message) throw Object.assign(new Error('Message du commit vide'), { status: 400 });
  const all = await changes(dir);
  const pick = Array.isArray(files) && files.length ? all.filter((c) => files.includes(c.file)) : all;
  if (!pick.length) throw Object.assign(new Error('Aucun changement à enregistrer'), { status: 400 });
  for (const c of pick) {
    if (c.status === 'deleted') await igit.remove({ fs, dir, filepath: c.file });
    else await igit.add({ fs, dir, filepath: c.file });
  }
  const oid = await igit.commit({ fs, dir, message, author: author() });
  return { oid, files: pick.length, author: author() };
});

/** Envoie la branche courante au dépôt distant (origin). */
const push = wrap(async (dir, { force = false } = {}) => {
  const url = await remoteUrl(dir);
  if (!url) throw Object.assign(new Error('Pas de dépôt distant : publiez d’abord le projet (GitHub ou adresse Git)'), { status: 400 });
  const ref = await currentBranch(dir);
  if (ref === 'HEAD') throw Object.assign(new Error('Pas sur une branche (version détachée)'), { status: 400 });
  const r = await igit.push({ fs, http, dir, remote: 'origin', ref, force: !!force, ...auth(url) });
  if (r && r.ok === false) throw Object.assign(new Error(`Envoi refusé : ${r.error || JSON.stringify(r.refs)}`), { status: 400 });
  // la branche suit désormais origin
  await igit.setConfig({ fs, dir, path: `branch.${ref}.remote`, value: 'origin' });
  await igit.setConfig({ fs, dir, path: `branch.${ref}.merge`, value: `refs/heads/${ref}` });
  return { ok: true, branch: ref };
});

/**
 * Récupère les commits distants même si la branche locale a aussi des commits : fusion (merge).
 * Les fichiers modifiés et non enregistrés doivent d'abord être commités ou mis de côté.
 */
const merge = wrap(async (dir) => {
  const url = await remoteUrl(dir);
  if (!url) throw new Error('Pas de dépôt distant (origin)');
  await igit.fetch({ fs, http, dir, remote: 'origin', ...auth(url) });
  const ref = await currentBranch(dir);
  const r = await igit.merge({ fs, dir, ours: ref, theirs: `origin/${ref}`, author: author(), message: `Fusion de origin/${ref}` });
  await igit.checkout({ fs, dir, ref });
  return { oid: r.oid, fastForward: !!r.fastForward, alreadyMerged: !!r.alreadyMerged };
});

/** Mise de côté (stash) : push | pop | apply | drop | list. */
const stash = wrap(async (dir, op = 'push', message) => {
  if (!['push', 'pop', 'apply', 'drop', 'list', 'clear'].includes(op)) throw Object.assign(new Error('Opération inconnue'), { status: 400 });
  // isomorphic-git lit l'auteur dans la config du dépôt
  const a = author();
  if (!(await igit.getConfig({ fs, dir, path: 'user.name' }))) await igit.setConfig({ fs, dir, path: 'user.name', value: a.name });
  if (!(await igit.getConfig({ fs, dir, path: 'user.email' }))) await igit.setConfig({ fs, dir, path: 'user.email', value: a.email });
  if (op === 'push') {
    // les nouveaux fichiers doivent être indexés pour être mis de côté
    for (const c of await changes(dir)) if (c.status === 'added') await igit.add({ fs, dir, filepath: c.file });
  }
  const r = await igit.stash({ fs, dir, op, ...(message ? { message } : {}) });
  return op === 'list' ? { stashes: r || [] } : { ok: true };
});
async function stashCount(dir) { try { return ((await igit.stash({ fs, dir, op: 'list' })) || []).length; } catch (_) { return 0; } }

/** Crée un dépôt Git dans un dossier existant, avec un premier commit. */
const init = wrap(async (dir, { branch = 'main', message = 'Premier commit' } = {}) => {
  if (fs.existsSync(path.join(dir, '.git'))) throw Object.assign(new Error('Déjà un dépôt Git'), { status: 409 });
  await igit.init({ fs, dir, defaultBranch: branch });
  const gi = path.join(dir, '.gitignore');
  if (!fs.existsSync(gi)) fs.writeFileSync(gi, 'node_modules/\n.env\n');
  else if (!/^\/?node_modules\/?$/m.test(fs.readFileSync(gi, 'utf8'))) fs.appendFileSync(gi, '\nnode_modules/\n');
  for (const c of await changes(dir)) await igit.add({ fs, dir, filepath: c.file });
  const oid = await igit.commit({ fs, dir, message, author: author() });
  return { oid, branch };
});

/** Définit (ou remplace) le dépôt distant « origin ». */
async function setRemote(dir, url) {
  checkUrl(url);
  await igit.deleteRemote({ fs, dir, remote: 'origin' }).catch(() => {});
  await igit.addRemote({ fs, dir, remote: 'origin', url });
}

/** Commits locaux pas encore envoyés (sans contacter le serveur). */
async function unpushed(dir) {
  const remote = await upstreamHead(dir);
  if (!remote) { try { return (await igit.log({ fs, dir, depth: 500 })).length; } catch (_) { return 0; } }
  try { return (await distance(dir, await head(dir), remote)) ?? 0; } catch (_) { return 0; }
}

module.exports = {
  normalizeUrl, probe, scan, clone, isRepo, head, currentBranch, fetch, pull, remoteUrl, upstreamHead,
  aheadBehind, changedFiles, status, log, branches, checkout, resetTo, subject,
  author, changes, diff, discard, commit, push, merge, stash, stashCount, init, setRemote, unpushed, checkUrl,
};
