'use strict';
// Compilations Android / iOS sur un ordinateur (agent « stackdroid-build », dépôt jemguib-spec/genapk) :
// le téléphone choisit le dépôt et la branche, l'ordinateur compile, l'APK revient sur le téléphone.
// Aucune minute GitHub Actions consommée.
//
// Comme pour les autres appareils, c'est le démon qui parle aux agents (pas le navigateur) : pas de CORS,
// et les tokens (agent, Git) ne passent jamais par l'interface. Réglages : settings.json, clé « buildAgents ».
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const settings = require('./settings');
const credentials = require('./credentials');
const bus = require('./events');
const log = require('./logger');
const { HOME } = require('./paths');
const { parseLink } = require('./devices');

const MASK = '••••••';
const TIMEOUT = 6000;
const POLL_MS = Number(process.env.DROIDNODE_BUILDS_POLL_MS) || 20000;
const DIR = () => path.join(HOME, 'builds');
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

function all() { return settings.get('buildAgents', []) || []; }
function save(list) { settings.set('buildAgents', list.length ? list : null); }
function find(id) { const a = all().find((x) => x.id === id); if (!a) throw bad('Ordinateur inconnu', 404); return a; }
const pub = (a) => ({ id: a.id, name: a.name, url: a.url, token: MASK, addedAt: a.addedAt });
const unreachable = (e) => e.name === 'TimeoutError' || /fetch failed|ECONN|EHOST|ENETUNREACH/.test(`${e.message} ${e.cause && e.cause.code}`);

async function call(a, method, p, body, timeout) {
  let r;
  try {
    r = await fetch(a.url + p, {
      method, headers: { Authorization: `Bearer ${a.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout || (method === 'GET' ? TIMEOUT : 30000)),
    });
  } catch (e) {
    throw bad(unreachable(e) ? `« ${a.name} » injoignable (ordinateur éteint, autre réseau, ou agent arrêté)` : e.message, 502);
  }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) throw bad('Token refusé par l’ordinateur (lien périmé ?)', 401);
  if (!r.ok) throw bad(j.error || `Erreur ${r.status}`, r.status === 404 ? 404 : r.status === 409 ? 409 : 502);
  return j;
}

async function status(a) {
  try {
    const info = await call(a, 'GET', '/api/info');
    return { ...pub(a), online: true, ...pick(info, ['version', 'hostname', 'platform', 'arch', 'android', 'ios', 'tools', 'running', 'queued', 'watches', 'cpus', 'memory']) };
  } catch (e) { return { ...pub(a), online: false, error: e.message }; }
}
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

async function list() { return { agents: await Promise.all(all().map(status)) }; }

async function add({ name, link, token }) {
  const { url, token: t } = parseLink(link, token);
  if (all().some((x) => x.url === url)) throw bad('Cet ordinateur est déjà ajouté', 409);
  const a = { id: crypto.randomBytes(4).toString('hex'), name: '', url, token: t, addedAt: new Date().toISOString() };
  a.name = url.replace(/^https?:\/\//, '');
  const info = await call(a, 'GET', '/api/info').catch((e) => { throw bad(`Agent injoignable : ${e.message}`, e.status === 401 ? 401 : 502); });
  if (info.name !== 'stackdroid-build') throw bad('Ce n’est pas un agent StackDroid Build (lancez « npx stackdroid-build » sur l’ordinateur)');
  a.name = String(name || '').trim().slice(0, 40) || info.hostname || a.name;
  save([...all(), a]);
  poller.ensure();
  return status(a);
}
function rename(id, name) { const l = all(); const a = l.find((x) => x.id === id); if (!a) throw bad('Ordinateur inconnu', 404); a.name = String(name || '').trim().slice(0, 40) || a.name; save(l); return pub(a); }
function remove(id) { find(id); save(all().filter((x) => x.id !== id)); return { ok: true }; }

/** Token Git du compte connecté pour l'hôte du dépôt (dépôts privés), jamais renvoyé à l'interface. */
function gitToken(repo) {
  let host = 'github.com';
  const s = String(repo || '');
  if (/^https?:\/\//.test(s)) { try { host = new URL(s).host; } catch (_) { /* adresse vérifiée par l'agent */ } }
  else if (/^git@([^:]+):/.test(s)) host = s.match(/^git@([^:]+):/)[1];
  const acc = credentials.getAccount(host);
  return acc ? acc.token : null;
}

/** Compilations de tous les ordinateurs, les plus récentes d'abord. */
async function builds() {
  const out = []; const errors = [];
  await Promise.all(all().map(async (a) => {
    try { for (const b of (await call(a, 'GET', '/api/builds')).builds) out.push({ ...b, agent: a.id, agentName: a.name }); } catch (e) { errors.push({ agent: a.id, name: a.name, error: e.message }); }
  }));
  out.sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)));
  return { builds: out.slice(0, 50), errors };
}

const OPTS = ['ref', 'target', 'variant', 'format', 'method', 'upload', 'scheme', 'clean'];
async function start(id, b) {
  const a = find(id);
  if (!b.repo) throw bad('Choisissez un dépôt');
  const body = { repo: String(b.repo), ...pick(b, OPTS), token: gitToken(b.repo), trigger: 'StackDroid' };
  const r = await call(a, 'POST', '/api/builds', body);
  poller.ensure();
  log.info('compilations', `n°${r.number} lancée sur ${a.name} : ${r.repo.replace(/^https:\/\/github\.com\//, '')} ${r.ref} (${r.target})`);
  return { ...r, agent: a.id, agentName: a.name };
}
async function build(id, bid) { const a = find(id); return { ...(await call(a, 'GET', `/api/builds/${bid}`)), agent: a.id, agentName: a.name }; }
async function buildLog(id, bid, from) { return call(find(id), 'GET', `/api/builds/${bid}/log?from=${Number(from) || 0}`); }
async function cancel(id, bid) { return call(find(id), 'POST', `/api/builds/${bid}/cancel`, {}); }
async function removeBuild(id, bid) { return call(find(id), 'DELETE', `/api/builds/${bid}`); }

/** Branches d'un dépôt : API GitHub avec le compte connecté, sinon demandées à l'agent (git ls-remote). */
async function branches(repo, agentId) {
  const s = String(repo || '').trim();
  const gh = s.match(/^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  if (gh && credentials.getAccount('github.com')) return { branches: await credentials.githubBranches(gh[1]) };
  const a = agentId ? find(agentId) : all()[0];
  if (!a) throw bad('Ajoutez d’abord un ordinateur');
  return call(a, 'POST', '/api/branches', { repo: s, token: gitToken(s) }, 30000);
}

/**
 * Analyse d'un dépôt sur chaque ordinateur en ligne (en parallèle) : type de projet, cibles possibles,
 * et pour chaque ordinateur ce qui manque. Le meilleur ordinateur par cible est choisi d'office
 * (prêt > en ligne ; un Mac pour iOS).
 */
async function analyze({ repo, ref, refresh, variant }) {
  if (!repo) throw bad('Choisissez un dépôt');
  const list = all();
  if (!list.length) throw bad('Ajoutez d’abord un ordinateur');
  const token = gitToken(repo);
  const res = await Promise.all(list.map(async (a) => {
    try { return { a, r: await call(a, 'POST', '/api/analyze', { repo, ref, token, refresh: !!refresh, variant }, 180000) }; } catch (e) { return { a, error: e.message, status: e.status }; }
  }));
  const okRes = res.filter((x) => x.r);
  if (!okRes.length) {
    const e = res.find((x) => x.status && x.status < 500) || res[0];
    throw bad(e.error, e.status && e.status < 500 ? e.status : 502);
  }
  const base = okRes[0].r;
  const targets = {};
  for (const t of ['android', 'ios']) targets[t] = { supported: base.targets[t].supported, reason: base.targets[t].reason };
  const agents = res.map(({ a, r, error }) => (r
    ? { id: a.id, name: a.name, online: true, android: pick(r.targets.android, ['ready', 'problems']), ios: pick(r.targets.ios, ['ready', 'problems']) }
    : { id: a.id, name: a.name, online: false, error }));
  const best = {};
  for (const t of ['android', 'ios']) {
    const ready = agents.find((x) => x.online && x[t].ready);
    const fewest = agents.filter((x) => x.online).sort((x, y) => x[t].problems.filter((p) => p.level === 'error').length - y[t].problems.filter((p) => p.level === 'error').length)[0];
    best[t] = (ready || fewest || {}).id || null;
  }
  const recommended = targets.android.supported && (agents.some((x) => x.online && x.android.ready) || !agents.some((x) => x.online && x.ios.ready)) ? 'android' : targets.ios.supported ? 'ios' : 'android';
  return { repo: base.repo, ref: base.ref, commit: base.commit, subject: base.subject, project: base.project, targets, agents, best, recommended };
}

/** Diagnostic par IA d'une compilation en échec (clé de l'assistant IA du téléphone). */
async function aiDiagnose(id, bid) {
  const a = find(id);
  const ctx = await call(a, 'GET', `/api/builds/${bid}/context`);
  return require('./ai').diagnoseBuild(ctx);
}

/** Copie un fichier produit sur le téléphone (pour l'installer ou l'enregistrer). */
async function fetchArtifact(id, bid, name) {
  const a = find(id);
  if (!/^[^/\\]+$/.test(String(name)) || name.startsWith('.')) throw bad('Nom de fichier invalide');
  fs.mkdirSync(DIR(), { recursive: true });
  // seuls les 3 derniers fichiers récupérés sont gardés (un APK pèse lourd sur le téléphone)
  const old = fs.readdirSync(DIR()).map((f) => ({ f, t: fs.statSync(path.join(DIR(), f)).mtimeMs })).sort((x, y) => y.t - x.t).slice(3);
  for (const o of old) fs.rmSync(path.join(DIR(), o.f), { force: true });
  let r;
  try { r = await fetch(`${a.url}/api/builds/${bid}/artifacts/${encodeURIComponent(name)}`, { headers: { Authorization: `Bearer ${a.token}` }, signal: AbortSignal.timeout(10 * 60 * 1000) }); } catch (e) { throw bad(`« ${a.name} » injoignable : ${e.message}`, 502); }
  if (!r.ok) throw bad((await r.json().catch(() => ({}))).error || `Téléchargement impossible (HTTP ${r.status})`, 502);
  const file = path.join(DIR(), `${bid}-${name}`);
  const tmp = `${file}.part`;
  await fs.promises.writeFile(tmp, Buffer.from(await r.arrayBuffer()));
  fs.renameSync(tmp, file);
  return { file: path.basename(file), path: file, name, size: fs.statSync(file).size };
}
function artifactFile(file) {
  const f = path.join(DIR(), path.basename(String(file)));
  if (!fs.existsSync(f)) throw bad('Fichier inconnu', 404);
  return f;
}

// --- branches surveillées (compilation à chaque nouveau commit, faite par l'agent) ---
async function watches() {
  const out = [];
  await Promise.all(all().map(async (a) => { try { for (const w of (await call(a, 'GET', '/api/watches')).watches) out.push({ ...w, agent: a.id, agentName: a.name }); } catch (_) { /* hors ligne */ } }));
  return { watches: out };
}
async function addWatch(id, b) {
  if (!b.repo) throw bad('Choisissez un dépôt');
  return call(find(id), 'POST', '/api/watches', { ...pick(b, ['repo', 'ref', 'target', 'variant', 'format', 'method', 'upload', 'interval']), token: gitToken(b.repo) });
}
async function updateWatch(id, wid, b) { return call(find(id), 'PATCH', `/api/watches/${wid}`, pick(b, ['enabled', 'interval'])); }
async function removeWatch(id, wid) { return call(find(id), 'DELETE', `/api/watches/${wid}`); }

/**
 * Notifications : le démon regarde les compilations des ordinateurs et annonce celles qui se terminent
 * (lancées d'ici ou par une branche surveillée). Arrêté s'il n'y a aucun ordinateur.
 */
const poller = {
  timer: null, seen: new Map(),
  ensure() { if (!this.timer && all().length) { this.timer = setInterval(() => this.tick(), POLL_MS); this.timer.unref(); this.tick(); } },
  stop() { clearInterval(this.timer); this.timer = null; },
  async tick() {
    if (!all().length) return this.stop();
    for (const a of all()) {
      let list; try { list = (await call(a, 'GET', '/api/builds')).builds; } catch (_) { continue; }
      const known = this.seen.get(a.id);
      const now = new Map(list.map((b) => [b.id, b.status]));
      if (known) {
        for (const b of list) {
          const before = known.get(b.id);
          const active = (s) => s === 'queued' || s === 'running';
          if (active(b.status)) continue;
          // terminée depuis le dernier passage (ou apparue déjà terminée, mais à l'instant)
          const justDone = before === undefined ? Date.parse(b.finishedAt || 0) > Date.now() - 2 * POLL_MS : active(before);
          if (!justDone) continue;
          const what = `${b.repo.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '')} ${b.ref} (${b.target === 'ios' ? 'iOS' : 'Android'})`;
          if (b.status === 'success') bus.emitEvent('build', null, `Compilation n°${b.number} réussie : ${what}`, { notify: true, data: { agent: a.id, build: b.id } });
          else if (b.status === 'failed') bus.emitEvent('build', null, `Compilation n°${b.number} en échec : ${what} — ${b.error || ''}`.trim(), { level: 'error', notify: true, data: { agent: a.id, build: b.id } });
        }
      }
      this.seen.set(a.id, now);
    }
  },
};

module.exports = {
  list, add, rename, remove, builds, start, build, analyze, aiDiagnose, buildLog, cancel, removeBuild, branches, fetchArtifact, artifactFile,
  watches, addWatch, updateWatch, removeWatch, poller, gitToken,
};
