'use strict';
// Plusieurs téléphones : voir et piloter d'autres appareils StackDroid (un vieux téléphone qui sert de
// serveur dans un tiroir, celui d'un proche…) depuis un seul écran. Chaque appareil est ajouté avec le
// lien « Piloter StackDroid depuis un autre appareil » de l'autre téléphone (http://ip:port/#token=…).
//
// Le démon interroge lui-même les autres appareils (pas le navigateur) : pas de problème de CORS et le
// token ne sort jamais du téléphone. Réglages dans settings.json (clé « devices », tokens masqués).
const crypto = require('crypto');
const settings = require('./settings');

const MASK = '••••••';
const TIMEOUT = 5000;
const ACTIONS = ['start', 'stop', 'restart', 'update'];
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

function all() { return settings.get('devices', []) || []; }
function save(list) { settings.set('devices', list.length ? list : null); }
function find(id) { const d = all().find((x) => x.id === id); if (!d) throw bad('Appareil inconnu', 404); return d; }

/** « http://192.168.1.20:8091/#token=abc », ou adresse + token séparés. */
function parseLink(link, token) {
  let s = String(link || '').trim();
  if (!s) throw bad('Adresse de l’appareil manquante');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  let u; try { u = new URL(s); } catch (_) { throw bad('Adresse invalide (ex. http://192.168.1.20:8091)'); }
  const t = String(token || new URLSearchParams(u.hash.slice(1)).get('token') || u.searchParams.get('token') || '').trim();
  if (!t) throw bad('Token manquant : collez le lien complet « …#token=… » donné par l’autre appareil');
  return { url: `${u.protocol}//${u.host}`, token: t };
}

async function call(d, method, p, body) {
  const r = await fetch(d.url + p, {
    method, headers: { Authorization: `Bearer ${d.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(method === 'GET' ? TIMEOUT : 120000),
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) throw bad('Token refusé par l’appareil (lien périmé ?)', 401);
  if (!r.ok) throw bad(j.error || `Erreur ${r.status}`, 502);
  return j;
}

const pub = (d) => ({ id: d.id, name: d.name, url: d.url, token: MASK, addedAt: d.addedAt });

async function status(d) {
  try {
    const [info, apps] = await Promise.all([call(d, 'GET', '/api/info'), call(d, 'GET', '/api/apps')]);
    return {
      ...pub(d), online: true, version: info.version, uptime: info.uptime, system: info.system || null,
      apps: apps.map((a) => ({ name: a.name, status: a.busy ? 'busy' : a.installError ? 'failed' : a.status, kind: a.container ? 'ct' : a.lang || 'node', cpu: a.stats ? a.stats.cpu : null, mem: a.stats ? a.stats.rssMb : null, ports: (a.ports || []).map((p) => p.port), uptime: a.uptime || 0 })),
    };
  } catch (e) {
    return { ...pub(d), online: false, error: e.name === 'TimeoutError' || /fetch failed|ECONN|EHOST|ENETUNREACH/.test(`${e.message} ${e.cause && e.cause.code}`) ? 'Injoignable (éteint, autre réseau, ou StackDroid arrêté)' : e.message };
  }
}

async function list() { return Promise.all(all().map(status)); }

async function add({ name, link, token }) {
  const { url, token: t } = parseLink(link, token);
  if (all().some((x) => x.url === url)) throw bad('Cet appareil est déjà ajouté', 409);
  const d = { id: crypto.randomBytes(4).toString('hex'), name: String(name || '').trim().slice(0, 40) || url.replace(/^https?:\/\//, ''), url, token: t, addedAt: new Date().toISOString() };
  // vérification immédiate : un lien faux ne doit pas s'enregistrer en silence
  const info = await call(d, 'GET', '/api/info').catch((e) => { throw bad(`Appareil injoignable : ${e.message}`, e.status === 401 ? 401 : 502); });
  if (info.name !== 'droidnode') throw bad('Ce n’est pas un appareil StackDroid');
  save([...all(), d]);
  return status(d);
}
function rename(id, name) { const list = all(); const d = list.find((x) => x.id === id); if (!d) throw bad('Appareil inconnu', 404); d.name = String(name || '').trim().slice(0, 40) || d.name; save(list); return pub(d); }
function remove(id) { find(id); save(all().filter((x) => x.id !== id)); return { ok: true }; }

async function action(id, app, act) {
  if (!ACTIONS.includes(act)) throw bad('Action inconnue');
  return call(find(id), 'POST', `/api/apps/${encodeURIComponent(app)}/${act}`, {});
}
async function logs(id, app, lines = 200) { return call(find(id), 'GET', `/api/apps/${encodeURIComponent(app)}/logs?lines=${Number(lines) || 200}`); }
/** Lien pour ouvrir l'interface complète de l'appareil dans le navigateur. */
function openLink(id) { const d = find(id); return { url: `${d.url}/#token=${encodeURIComponent(d.token)}` }; }

module.exports = { list, add, rename, remove, action, logs, openLink, parseLink };
