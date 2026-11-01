'use strict';
// Fonctions Git avec deux moteurs :
//  - « cli » : le binaire git (Termux, Linux) — execFile + tableau d'arguments, jamais de shell ;
//  - « iso » : isomorphic-git (100 % JavaScript), utilisé quand git n'est pas installé,
//    par exemple dans l'app Android autonome.
// DROIDNODE_GIT=cli|iso force un moteur.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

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

// ---------------------------------------------------------------- choix du moteur
let enginePromise;
function engine() {
  if (!enginePromise) {
    const forced = process.env.DROIDNODE_GIT;
    if (forced === 'cli' || forced === 'iso') enginePromise = Promise.resolve(forced);
    else enginePromise = git(process.cwd(), ['--version']).then(() => 'cli', () => (isoAvailable() ? 'iso' : 'cli'));
  }
  return enginePromise;
}
function isoAvailable() { try { require.resolve('isomorphic-git'); return true; } catch (_) { return false; } }
let isoMods;
function iso() {
  if (!isoMods) {
    try { isoMods = { g: require('isomorphic-git'), http: require('isomorphic-git/http/node') }; }
    catch (_) { throw new Error('Git est introuvable (installez git, ou isomorphic-git pour le mode autonome)'); }
  }
  return isoMods;
}

/** Identifiants HTTPS lus dans ~/.git-credentials (même format que « credential.helper store »). */
function onAuth(url) {
  try {
    const host = new URL(url).host;
    const lines = fs.readFileSync(path.join(os.homedir(), '.git-credentials'), 'utf8').split('\n');
    for (const l of lines) {
      try {
        const u = new URL(l.trim());
        if (u.host === host && u.password) return { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
      } catch (_) { /* ligne invalide */ }
    }
  } catch (_) { /* pas de fichier */ }
  return undefined;
}
const isoOpts = (dir) => ({ fs, dir, http: iso().http, onAuth, onAuthFailure: () => ({ cancel: true }) });
const isoErr = (e) => { const m = e && e.data && e.data.statusCode === 401 ? 'Authentification refusée (ajoutez un token dans Git → Identifiants)' : (e && e.message) || String(e); return new Error(m); };
const wrap = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { throw isoErr(e); } };

// ---------------------------------------------------------------- vérifications
function checkUrl(url) {
  if (typeof url !== 'string' || !url || url.startsWith('-')) throw new Error('URL de dépôt invalide');
}
function checkRef(ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || /[\s~^:?*[\\]/.test(ref)) {
    throw new Error('Nom de branche invalide');
  }
}

// ---------------------------------------------------------------- implémentations isomorphic-git
const I = {
  clone: wrap(async (url, dir, branch) => {
    if (!/^https?:\/\//.test(url)) throw new Error('En mode autonome, seules les URL https:// sont prises en charge');
    await iso().g.clone({ ...isoOpts(dir), url, ref: branch || undefined, singleBranch: false });
  }),
  isRepo: async (dir) => { try { await iso().g.resolveRef({ fs, dir, ref: 'HEAD' }); return true; } catch (_) { return false; } },
  head: wrap((dir) => iso().g.resolveRef({ fs, dir, ref: 'HEAD' })),
  currentBranch: wrap(async (dir) => (await iso().g.currentBranch({ fs, dir, fullname: false })) || 'HEAD'),
  fetch: wrap(async (dir) => { await iso().g.fetch({ ...isoOpts(dir), remote: 'origin', prune: true, singleBranch: false, tags: false }); }),
  pull: wrap(async (dir) => {
    const ref = await iso().g.currentBranch({ fs, dir, fullname: false });
    if (!ref) throw new Error('HEAD détachée : impossible de faire un pull');
    await iso().g.fastForward({ ...isoOpts(dir), ref, singleBranch: true });
  }),
  remoteUrl: async (dir) => { try { return (await iso().g.getConfig({ fs, dir, path: 'remote.origin.url' })) || null; } catch (_) { return null; } },
  upstreamHead: async (dir) => {
    try { const b = await iso().g.currentBranch({ fs, dir, fullname: false }); return await iso().g.resolveRef({ fs, dir, ref: `refs/remotes/origin/${b}` }); } catch (_) { return null; }
  },
  aheadBehind: async (dir) => {
    try {
      const g = iso().g;
      const b = await g.currentBranch({ fs, dir, fullname: false });
      const local = await g.resolveRef({ fs, dir, ref: 'HEAD' });
      const remote = await g.resolveRef({ fs, dir, ref: `refs/remotes/origin/${b}` });
      if (local === remote) return { ahead: 0, behind: 0 };
      const ids = async (ref) => new Set((await g.log({ fs, dir, ref, depth: 2000 })).map((c) => c.oid));
      const [L, R] = await Promise.all([ids(local), ids(remote)]);
      let ahead = 0; let behind = 0;
      for (const o of L) if (!R.has(o)) ahead++;
      for (const o of R) if (!L.has(o)) behind++;
      return { ahead, behind };
    } catch (_) { return { ahead: 0, behind: 0 }; }
  },
  changedFiles: wrap(async (dir, from, to) => {
    const g = iso().g; const out = [];
    await g.walk({
      fs, dir, trees: [g.TREE({ ref: from }), g.TREE({ ref: to })],
      map: async (file, [a, b]) => {
        if (file === '.') return undefined;
        const [ta, tb] = await Promise.all([a && a.type(), b && b.type()]);
        if (ta === 'tree' || tb === 'tree') return true;
        const [oa, ob] = await Promise.all([a && a.oid(), b && b.oid()]);
        if (oa !== ob) out.push(file);
        return undefined;
      },
    });
    return out;
  }),
  status: wrap(async (dir) => {
    const rows = await iso().g.statusMatrix({ fs, dir });
    // [fichier, HEAD, workdir, stage] → format proche de « git status --porcelain »
    return rows.filter(([, h, w, s]) => !(h === 1 && w === 1 && s === 1)).map(([f, h, w]) => `${h === 0 ? '??' : w === 0 ? ' D' : ' M'} ${f}`);
  }),
  log: wrap(async (dir, n = 15) => {
    const list = await iso().g.log({ fs, dir, depth: Math.min(Math.max(+n || 15, 1), 200) });
    return list.map((c) => ({ hash: c.oid.slice(0, 7), author: c.commit.author.name, date: ago(c.commit.author.timestamp * 1000), subject: c.commit.message.split('\n')[0] }));
  }),
  branches: wrap(async (dir) => {
    const g = iso().g;
    const [loc, rem] = await Promise.all([g.listBranches({ fs, dir }), g.listBranches({ fs, dir, remote: 'origin' }).catch(() => [])]);
    return [...new Set([...loc, ...rem].filter((b) => b && b !== 'HEAD'))].sort();
  }),
  checkout: wrap(async (dir, branch) => {
    await I.fetch(dir).catch(() => {});
    await iso().g.checkout({ fs, dir, ref: branch, remote: 'origin' });
  }),
};

function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000 | 0);
  if (s < 60) return `il y a ${s} s`;
  if (s < 3600) return `il y a ${s / 60 | 0} min`;
  if (s < 86400) return `il y a ${s / 3600 | 0} h`;
  if (s < 86400 * 30) return `il y a ${s / 86400 | 0} j`;
  if (s < 86400 * 365) return `il y a ${s / 86400 / 30 | 0} mois`;
  return `il y a ${s / 86400 / 365 | 0} an(s)`;
}

// ---------------------------------------------------------------- implémentations CLI
const C = {
  clone: (url, dir, branch) => {
    const args = ['clone'];
    if (branch) args.push('--branch', branch);
    args.push('--', url, dir);
    return git(process.cwd(), args, { timeout: 15 * 60000 });
  },
  isRepo: async (dir) => { try { return (await git(dir, ['rev-parse', '--is-inside-work-tree'])) === 'true'; } catch (_) { return false; } },
  head: (dir) => git(dir, ['rev-parse', 'HEAD']),
  currentBranch: (dir) => git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
  fetch: (dir) => git(dir, ['fetch', '--prune', 'origin'], { timeout: 5 * 60000 }),
  pull: (dir) => git(dir, ['pull', '--ff-only'], { timeout: 5 * 60000 }),
  remoteUrl: async (dir) => { try { return await git(dir, ['remote', 'get-url', 'origin']); } catch (_) { return null; } },
  upstreamHead: async (dir) => { try { return await git(dir, ['rev-parse', '@{u}']); } catch (_) { return null; } },
  aheadBehind: async (dir) => {
    try {
      const out = await git(dir, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
      const [ahead, behind] = out.split(/\s+/).map(Number);
      return { ahead, behind };
    } catch (_) { return { ahead: 0, behind: 0 }; }
  },
  changedFiles: async (dir, from, to) => { const out = await git(dir, ['diff', '--name-only', from, to]); return out ? out.split('\n') : []; },
  status: async (dir) => { const out = await git(dir, ['status', '--porcelain']); return out ? out.split('\n') : []; },
  log: async (dir, n = 15) => {
    const SEP = '\x1f';
    const out = await git(dir, ['log', `-n${Math.min(Math.max(+n || 15, 1), 200)}`, `--pretty=format:%h${SEP}%an${SEP}%ar${SEP}%s`]);
    if (!out) return [];
    return out.split('\n').map((l) => { const [hash, author, date, subject] = l.split(SEP); return { hash, author, date, subject }; });
  },
  branches: async (dir) => {
    const out = await git(dir, ['branch', '-a', '--format=%(refname:short)']);
    const set = new Set();
    for (const b of out.split('\n')) {
      if (!b || b.endsWith('/HEAD') || b === 'origin') continue;
      set.add(b.replace(/^origin\//, ''));
    }
    return [...set].sort();
  },
  checkout: async (dir, branch) => { await C.fetch(dir).catch(() => {}); return git(dir, ['checkout', branch]); },
};

// ---------------------------------------------------------------- API publique
const pick = (name) => async (...a) => ((await engine()) === 'iso' ? I : C)[name](...a);

async function clone(url, dir, branch) {
  checkUrl(url);
  if (branch) checkRef(branch);
  return pick('clone')(url, dir, branch);
}
async function checkout(dir, branch) {
  checkRef(branch);
  return pick('checkout')(dir, branch);
}
async function version() {
  if ((await engine()) === 'iso') return `isomorphic-git ${iso().g.version()}`;
  try { return (await git(process.cwd(), ['--version'])).replace(/^git version /, ''); } catch (_) { return null; }
}

module.exports = {
  git, engine, version, clone, checkout,
  isRepo: pick('isRepo'), head: pick('head'), currentBranch: pick('currentBranch'),
  fetch: pick('fetch'), pull: pick('pull'), remoteUrl: pick('remoteUrl'), upstreamHead: pick('upstreamHead'),
  aheadBehind: pick('aheadBehind'), changedFiles: pick('changedFiles'), status: pick('status'),
  log: pick('log'), branches: pick('branches'),
};
