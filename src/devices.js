'use strict';
// Plusieurs téléphones : voir et piloter d'autres appareils StackDroid (un vieux téléphone qui sert de
// serveur dans un tiroir, celui d'un proche…) depuis un seul écran. Chaque appareil est ajouté avec le
// lien « Piloter StackDroid depuis un autre appareil » de l'autre téléphone (http://ip:port/#token=…).
//
// Le démon interroge lui-même les autres appareils (pas le navigateur) : pas de problème de CORS et le
// token ne sort jamais du téléphone. Réglages dans settings.json (clé « devices », tokens masqués).
const crypto = require('crypto');
const os = require('os');
const { execFileSync } = require('child_process');
const settings = require('./settings');
const link = require('./link');
const { isAndroid } = require('./paths');

const MASK = '••••••';
const TIMEOUT = 5000;
const LINK_TIMEOUT = 12000; // liaison directe : l'autre appareil est d'abord cherché, parfois par un relais
const ACTIONS = ['start', 'stop', 'restart', 'update'];
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

function all() { return settings.get('devices', []) || []; }
function save(list) { settings.set('devices', list.length ? list : null); }
function find(id) { const d = all().find((x) => x.id === id); if (!d) throw bad('Appareil inconnu', 404); return d; }

/** « http://192.168.1.20:8091/#token=abc », ou adresse + token séparés. */
function parseLink(text, token) {
  let s = String(text || '').trim();
  const direct = link.parse(s);
  if (direct) return { url: 'liaison directe', ticket: direct.ticket, token: direct.token };
  if (!s) throw bad('Adresse de l’appareil manquante');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  let u; try { u = new URL(s); } catch (_) { throw bad('Adresse invalide (ex. http://192.168.1.20:8091)'); }
  const t = String(token || new URLSearchParams(u.hash.slice(1)).get('token') || u.searchParams.get('token') || '').trim();
  if (!t) throw bad('Token manquant : collez le lien complet « …#token=… » donné par l’autre appareil');
  return { url: `${u.protocol}//${u.host}`, token: t };
}

/** Nom de cet appareil : réglé à la main, sinon le modèle du téléphone, sinon le nom de la machine. */
let model = null;
function selfName() {
  const custom = settings.get('deviceName'); if (custom) return custom;
  if (model === null) {
    model = '';
    if (isAndroid) for (const k of ['ro.product.marketname', 'ro.config.marketing_name', 'ro.product.model']) { try { model = execFileSync('/system/bin/getprop', [k], { encoding: 'utf8', timeout: 2000 }).trim(); } catch (_) { /* absent */ } if (model) break; }
    if (!model) model = isAndroid ? 'Appareil Android' : os.hostname();
  }
  return model.slice(0, 40);
}

const baseUrl = (d) => (d.ticket ? link.urlFor(d.ticket) : d.url);
/** L'appareil répond-il ? (rapide : une adresse éteinte peut mettre longtemps à échouer) */
async function ping(id) {
  const d = find(id); const info = await call(d, 'GET', '/api/info');
  // son lien porte aussi ses dernières adresses connues : gardé à jour, il sert même sans Internet
  if (d.ticket && info.ticket && info.ticket !== d.ticket) { const l = all(); const x = l.find((y) => y.id === id); if (x) { link.drop(d.ticket); x.ticket = info.ticket; save(l); } }
  return info;
}

/** Requête binaire vers un appareil (morceaux de la synchronisation). */
async function raw(id, method, p, body, timeout = 120000) {
  const d = find(id);
  const r = await fetch(await baseUrl(d) + p, { method, headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' }, body: Buffer.isBuffer(body) ? body : JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
  const buf = Buffer.from(await r.arrayBuffer());
  if (r.ok) return /json/.test(r.headers.get('content-type') || '') ? JSON.parse(buf.toString('utf8')) : buf;
  let j = {}; try { j = JSON.parse(buf.toString('utf8')); } catch (_) { /* pas du JSON */ }
  if (r.status === 401) throw bad('Token refusé par l’appareil (lien périmé ?)', 401);
  if (r.status === 404 && j.error === 'Route inconnue') throw Object.assign(bad('StackDroid est trop ancien sur l’autre appareil : mettez-le à jour', 502), { code: 'OLD' });
  throw Object.assign(bad(j.error || `Erreur ${r.status}`, r.status), { code: j.code, answered: true });
}

async function call(d, method, p, body) {
  const r = await fetch(await baseUrl(d) + p, {
    method, headers: { Authorization: `Bearer ${d.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(method === 'GET' ? (d.ticket ? LINK_TIMEOUT : TIMEOUT) : 120000),
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) throw bad('Token refusé par l’appareil (lien périmé ?)', 401);
  if (!r.ok) throw bad(j.error || `Erreur ${r.status}`, 502);
  return j;
}

const pub = (d) => ({ id: d.id, name: d.name, url: d.url, direct: !!d.ticket, token: MASK, addedAt: d.addedAt });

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

async function add({ name, link: text, token }) {
  const { url, token: t, ticket = null } = parseLink(text, token);
  // même appareil à une nouvelle adresse, ou lié autrement : le lien est mis à jour
  const moved = all().find((x) => x.token === t && (x.url !== url || (x.ticket || null) !== ticket));
  if (moved) {
    await call({ url, ticket, token: t }, 'GET', '/api/info').catch((e) => { throw bad(`Appareil injoignable : ${e.message}`, 502); });
    if (moved.ticket && moved.ticket !== ticket) link.drop(moved.ticket);
    const l = all(); Object.assign(l.find((x) => x.id === moved.id), { url, ticket }); save(l);
    return status(l.find((x) => x.id === moved.id));
  }
  if (all().some((x) => x.url === url && (x.ticket || null) === ticket)) throw bad('Cet appareil est déjà ajouté', 409);
  const d = { id: crypto.randomBytes(4).toString('hex'), name: String(name || '').trim().slice(0, 40), url, ...(ticket ? { ticket } : {}), token: t, addedAt: new Date().toISOString() };
  // vérification immédiate : un lien faux ne doit pas s'enregistrer en silence
  const info = await call(d, 'GET', '/api/info').catch((e) => { if (ticket) link.drop(ticket); throw bad(`Appareil injoignable : ${e.message}`, e.status === 401 ? 401 : 502); });
  if (info.name !== 'droidnode') throw bad('Ce n’est pas un appareil StackDroid');
  if (!d.name) d.name = String(info.device || '').slice(0, 40) || url.replace(/^https?:\/\//, '');
  save([...all(), d]);
  return status(d);
}
function rename(id, name) { const list = all(); const d = list.find((x) => x.id === id); if (!d) throw bad('Appareil inconnu', 404); d.name = String(name || '').trim().slice(0, 40) || d.name; save(list); return pub(d); }
function remove(id) { const d = find(id); if (d.ticket) link.drop(d.ticket); save(all().filter((x) => x.id !== id)); return { ok: true }; }

async function action(id, app, act) {
  if (!ACTIONS.includes(act)) throw bad('Action inconnue');
  return call(find(id), 'POST', `/api/apps/${encodeURIComponent(app)}/${act}`, {});
}
async function logs(id, app, lines = 200) { return call(find(id), 'GET', `/api/apps/${encodeURIComponent(app)}/logs?lines=${Number(lines) || 200}`); }
/** Lien pour ouvrir l'interface complète de l'appareil dans le navigateur. */
async function openLink(id) { const d = find(id); return { url: `${await baseUrl(d)}/#token=${encodeURIComponent(d.token)}` }; }

module.exports = { list, add, rename, remove, action, logs, openLink, parseLink, raw, ping, names: () => all().map((d) => ({ id: d.id, name: d.name })), selfName, get: find, has: (id) => all().some((x) => x.id === id) };
