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
const net = require('./net-type');
const { isAndroid, loadConfig } = require('./paths');
const log = require('./logger');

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
  if (direct && direct.pair) return { url: 'liaison directe', ticket: direct.ticket, pair: direct.pair };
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

// ---------- état des liaisons ----------
// Dès que StackDroid démarre, chaque appareil essaie de joindre ceux qui lui sont liés : le premier prêt
// établit la liaison, l'autre la voit arriver. Sans échange récent, elle est testée à nouveau.
const WATCH_MS = Number(process.env.DROIDNODE_LINK_CHECK_MS) || 30000;
const live = new Map(); // id → { up, by: 'me' | 'peer', since, rtt, at (dernier contact réussi), tried }
const liveOf = (id) => { if (!live.has(id)) live.set(id, { up: null, by: null, since: 0, rtt: null, at: 0, tried: 0 }); return live.get(id); };
/** Empreinte du token : l'autre appareil reconnaît qui l'appelle, sans que le token circule. */
const mark = (token) => crypto.createHash('sha256').update(`stackdroid-device ${token}`).digest('hex').slice(0, 24);
function reached(d, by, rtt = null) {
  const s = liveOf(d.id); s.at = Date.now(); if (rtt !== null) s.rtt = rtt;
  if (s.up) return;
  Object.assign(s, { up: true, by, since: Date.now() });
  log.info('liaison', `${d.name} : liaison établie par ${by === 'me' ? 'cet appareil' : 'l’autre appareil'}${rtt !== null ? ` (${rtt} ms)` : ''}`);
}
function lost(d) {
  const s = liveOf(d.id);
  // il vient de nous joindre lui-même : la liaison marche, au moins dans ce sens
  if (Date.now() - s.at < WATCH_MS) return;
  if (s.up !== false) log.info('liaison', `${d.name} : injoignable pour l’instant, nouvel essai automatique`);
  Object.assign(s, { up: false, by: null, rtt: null });
}
/** Requête reçue d'un appareil lié : rend son identifiant ici, ou null. */
function caller(req) {
  const h = req.headers['x-stackdroid-device']; if (!h) return null;
  const d = all().find((x) => mark(x.token) === h); if (!d) return null;
  reached(d, 'peer'); return d.id;
}
const linkState = (id) => { const s = live.get(id); return s && s.up !== null ? { up: s.up, by: s.by, since: s.since || null, rtt: s.rtt, at: s.at || null } : null; };
let watcher = null;
function watch() {
  const round = () => {
    // « Wi-Fi seulement » : sur le réseau mobile, la liaison n'est plus testée, seulement utilisée à la demande
    if (settings.get('syncNetwork') === 'wifi' && net.type() === 'mobile') return;
    for (const d of all()) { if (!d.ticket) continue; const s = liveOf(d.id); // premier essai lent (recherche de l'autre appareil) ou jamais mesuré dans ce sens : mesuré à nouveau
      const timed = s.rtt !== null && s.rtt < 1000;
      if (s.busy || (timed && Date.now() - s.at < WATCH_MS * 0.8)) continue; s.busy = true; ping(d.id).catch(() => {}).finally(() => { s.busy = false; }); }
  };
  round(); watcher = setInterval(round, WATCH_MS); watcher.unref?.();
}
function unwatch() { clearInterval(watcher); }
/** fetch vers un appareil, en notant s'il répond et en combien de temps. */
async function reach(d, p, opts) {
  try {
    const u = await baseUrl(d) + p; const t0 = Date.now();
    const r = await fetch(u, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${d.token}`, 'X-StackDroid-Device': mark(loadConfig().token) } });
    if (d.id && has(d.id)) reached(d, 'me', p === '/api/info' ? Date.now() - t0 : null);
    return r;
  } catch (e) { if (d.id && has(d.id)) lost(d); throw e; }
}
const has = (id) => all().some((x) => x.id === id);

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
  const r = await reach(d, p, { method, headers: { 'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' }, body: Buffer.isBuffer(body) ? body : JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
  const buf = Buffer.from(await r.arrayBuffer());
  if (r.ok) return /json/.test(r.headers.get('content-type') || '') ? JSON.parse(buf.toString('utf8')) : buf;
  let j = {}; try { j = JSON.parse(buf.toString('utf8')); } catch (_) { /* pas du JSON */ }
  if (r.status === 401) throw bad('Token refusé par l’appareil (lien périmé ?)', 401);
  if (r.status === 404 && j.error === 'Route inconnue') throw Object.assign(bad('StackDroid est trop ancien sur l’autre appareil : mettez-le à jour', 502), { code: 'OLD' });
  throw Object.assign(bad(j.error || `Erreur ${r.status}`, r.status), { code: j.code, answered: true });
}

async function call(d, method, p, body) {
  const r = await reach(d, p, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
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
      ...pub(d), linkState: linkState(d.id), online: true, version: info.version, uptime: info.uptime, system: info.system || null,
      apps: apps.map((a) => ({ name: a.name, status: a.busy ? 'busy' : a.installError ? 'failed' : a.status, kind: a.container ? 'ct' : a.lang || 'node', stack: a.stack || null, sync: a.sync ? a.sync.key : null, cpu: a.stats ? a.stats.cpu : null, mem: a.stats ? a.stats.rssMb : null, ports: (a.ports || []).map((p) => p.port), uptime: a.uptime || 0 })),
    };
  } catch (e) {
    return { ...pub(d), linkState: linkState(d.id), online: false, error: e.name === 'TimeoutError' || /fetch failed|ECONN|EHOST|ENETUNREACH/.test(`${e.message} ${e.cause && e.cause.code}`) ? 'Injoignable (éteint, autre réseau, ou StackDroid arrêté)' : e.message };
  }
}

async function list() { return Promise.all(all().map(status)); }

/**
 * QR code scanné ici : le code à usage unique est échangé contre le token de l'autre appareil, et le lien
 * de celui-ci lui est donné en retour. Un seul scan suffit donc pour que chacun puisse joindre l'autre.
 */
async function pairWith({ ticket, pair: code }) {
  if (link.ticket() === ticket) throw bad('C’est le QR code de cet appareil-ci : scannez celui de l’autre');
  const mine = await link.invite().catch((e) => { log.warn('liaison', e.message); return null; });
  let r;
  try {
    r = await fetch(`${await link.urlFor(ticket)}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: selfName(), link: mine && mine.link }), signal: AbortSignal.timeout(30000) });
  } catch (e) { if (!all().some((d) => d.ticket === ticket)) link.drop(ticket); throw e.status ? e : bad('Autre appareil injoignable : vérifiez que StackDroid y est ouvert et que les deux ont Internet ou le même Wi-Fi', 502); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (!all().some((d) => d.ticket === ticket)) link.drop(ticket); throw bad(r.status === 401 ? 'StackDroid est trop ancien sur l’autre appareil : mettez-le à jour' : j.error || `Erreur ${r.status}`, r.status === 410 ? 410 : 502); }
  return j;
}
/** L'autre appareil a scanné notre QR code : il reçoit notre token, et il est ajouté ici. */
function pairedBy({ code, name, link: text } = {}) {
  const back = text ? link.parse(text) : null;
  if (back && back.token === loadConfig().token) throw bad('C’est le QR code de cet appareil-ci : scannez celui de l’autre');
  const p = link.redeem(code, name);
  (async () => {
    if (!back || !back.token) { p.state = 'half'; return; }
    for (let i = 0; ; i++) {
      try { const d = await add({ link: text, name: p.name, known: true }); liveOf(d.id).by = 'peer'; p.state = 'done'; log.info('liaison', `Relié à ${p.name}`); return; } catch (e) {
        if (i >= 3) { p.state = 'half'; log.warn('liaison', `${p.name} peut joindre cet appareil, mais pas l'inverse : ${e.message}`); return; }
        await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
      }
    }
  })();
  return { token: loadConfig().token, name: selfName() };
}

async function add({ name, link: text, token, known = false }) {
  const parsed = parseLink(text, token);
  if (parsed.pair) {
    const r = await pairWith(parsed); if (!r.token || typeof r.token !== 'string') throw bad('Réponse inattendue de l’autre appareil', 502);
    parsed.token = r.token; known = true; if (!name) name = r.name;
  }
  const { url, token: t, ticket = null } = parsed;
  if (known) { const same = all().find((x) => x.token === t && x.url === url && (x.ticket || null) === ticket); if (same) return status(same); }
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
function remove(id) { const d = find(id); live.delete(id); if (d.ticket) link.drop(d.ticket); save(all().filter((x) => x.id !== id)); return { ok: true }; }

async function action(id, app, act) {
  if (!ACTIONS.includes(act)) throw bad('Action inconnue');
  return call(find(id), 'POST', `/api/apps/${encodeURIComponent(app)}/${act}`, {});
}
async function logs(id, app, lines = 200) { return call(find(id), 'GET', `/api/apps/${encodeURIComponent(app)}/logs?lines=${Number(lines) || 200}`); }
/** Lien pour ouvrir l'interface complète de l'appareil dans le navigateur. */
async function openLink(id) { const d = find(id); return { url: `${await baseUrl(d)}/#token=${encodeURIComponent(d.token)}` }; }

module.exports = { list, add, pairedBy, rename, remove, action, logs, openLink, parseLink, raw, ping, names: () => all().map((d) => ({ id: d.id, name: d.name })), selfName, get: find, has, links: () => all().filter((d) => d.ticket).map((d) => ({ id: d.id, name: d.name, ...(linkState(d.id) || { up: null }) })), caller, linkState, watch, unwatch };
