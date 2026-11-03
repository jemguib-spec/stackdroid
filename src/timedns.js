'use strict';
// DNS et heure (NTP) : serveurs publics proposés, ou ceux de la maison / de l'entreprise.
// - DNS : utilisés par les conteneurs (/etc/resolv.conf), Android n'en fournissant pas d'utilisable ;
//   un test mesure la réponse de chaque serveur.
// - NTP : sans root, une app Android ne peut pas régler l'horloge du téléphone. StackDroid interroge
//   donc les serveurs choisis (SNTP) et prévient si l'horloge est décalée (certificats, TOTP, jetons…).
// Réglages dans settings.json (clé « timedns »).
const dgram = require('dgram');
const dns = require('dns');
const net = require('net');
const settings = require('./settings');
const bus = require('./events');
const log = require('./logger');

const DNS_PRESETS = {
  cloudflare: { label: 'Cloudflare', servers: ['1.1.1.1', '1.0.0.1'] },
  google: { label: 'Google', servers: ['8.8.8.8', '8.8.4.4'] },
  quad9: { label: 'Quad9 (bloque les sites malveillants)', servers: ['9.9.9.9', '149.112.112.112'] },
  adguard: { label: 'AdGuard (bloque les publicités)', servers: ['94.140.14.14', '94.140.15.15'] },
  fdn: { label: 'FDN (associatif, France)', servers: ['80.67.169.12', '80.67.169.40'] },
};
const NTP_PRESETS = {
  pool: { label: 'pool.ntp.org (mondial)', servers: ['pool.ntp.org'] },
  fr: { label: 'fr.pool.ntp.org (France)', servers: ['fr.pool.ntp.org'] },
  cloudflare: { label: 'Cloudflare', servers: ['time.cloudflare.com'] },
  google: { label: 'Google', servers: ['time.google.com'] },
  apple: { label: 'Apple', servers: ['time.apple.com'] },
};
const DEFAULT = { dns: { preset: 'cloudflare', servers: [], search: '' }, ntp: { preset: 'pool', servers: [], maxDrift: 2 } };
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function err(msg, status = 400) { return Object.assign(new Error(msg), { status }); }

function conf() {
  const c = settings.get('timedns', {}) || {};
  return { dns: { ...DEFAULT.dns, ...(c.dns || {}) }, ntp: { ...DEFAULT.ntp, ...(c.ntp || {}) } };
}

/** « 10.0.0.53, 10.0.0.54 » ou tableau → liste nettoyée. */
function list(v) { return (Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean); }

/** Serveurs DNS en vigueur. DROIDNODE_DNS (variable d'environnement) garde la priorité. */
function dnsServers() {
  if (process.env.DROIDNODE_DNS) return list(process.env.DROIDNODE_DNS);
  const d = conf().dns;
  if (d.preset === 'custom' && d.servers.length) return d.servers;
  return (DNS_PRESETS[d.preset] || DNS_PRESETS.cloudflare).servers;
}

/** Contenu de /etc/resolv.conf des conteneurs. */
function resolvConf() {
  const d = conf().dns;
  const search = !process.env.DROIDNODE_DNS && d.search ? `search ${d.search}\n` : '';
  return search + dnsServers().map((s) => `nameserver ${s}`).join('\n') + '\n';
}

function ntpServers() {
  const n = conf().ntp;
  if (n.preset === 'custom' && n.servers.length) return n.servers;
  return (NTP_PRESETS[n.preset] || NTP_PRESETS.pool).servers;
}

function update(body = {}) {
  const c = conf();
  if (body.dns) {
    const preset = String(body.dns.preset || c.dns.preset);
    if (preset !== 'custom' && !DNS_PRESETS[preset]) throw err('DNS inconnu');
    const servers = body.dns.servers !== undefined ? list(body.dns.servers).slice(0, 3) : c.dns.servers;
    for (const s of servers) if (!net.isIP(s)) throw err(`« ${s} » n'est pas une adresse IP (ex. 192.168.1.1 ou 10.0.0.53)`);
    if (preset === 'custom' && !servers.length) throw err('Indiquez au moins un serveur DNS (adresse IP)');
    const search = body.dns.search !== undefined ? list(body.dns.search).slice(0, 6) : list(c.dns.search);
    for (const s of search) if (!HOST_RE.test(s)) throw err(`Domaine de recherche invalide : « ${s} »`);
    c.dns = { preset, servers, search: search.join(' ') };
  }
  if (body.ntp) {
    const preset = String(body.ntp.preset || c.ntp.preset);
    if (preset !== 'custom' && !NTP_PRESETS[preset]) throw err('Serveur de temps inconnu');
    const servers = body.ntp.servers !== undefined ? list(body.ntp.servers).slice(0, 4) : c.ntp.servers;
    for (const s of servers) if (!net.isIP(s) && !HOST_RE.test(s)) throw err(`« ${s} » n'est ni une adresse IP ni un nom de serveur`);
    if (preset === 'custom' && !servers.length) throw err('Indiquez au moins un serveur de temps (ex. ntp.entreprise.fr)');
    const maxDrift = body.ntp.maxDrift !== undefined ? Number(body.ntp.maxDrift) : c.ntp.maxDrift;
    if (!(maxDrift >= 0.5 && maxDrift <= 3600)) throw err('Décalage toléré : entre 0,5 et 3600 secondes');
    c.ntp = { preset, servers, maxDrift };
  }
  settings.set('timedns', c);
  return view();
}

function view() {
  const c = conf();
  return {
    dns: { ...c.dns, effective: dnsServers(), forced: !!process.env.DROIDNODE_DNS },
    ntp: { ...c.ntp, effective: ntpServers(), last: state.last },
    presets: {
      dns: Object.entries(DNS_PRESETS).map(([id, p]) => ({ id, ...p })),
      ntp: Object.entries(NTP_PRESETS).map(([id, p]) => ({ id, ...p })),
    },
  };
}

// ---------- DNS : test ----------
async function testDns(host = 'example.com') {
  if (!HOST_RE.test(host)) throw err('Nom à résoudre invalide');
  return Promise.all(dnsServers().map((server) => new Promise((resolve) => {
    const r = new dns.Resolver({ timeout: 3000, tries: 1 });
    try { r.setServers([server]); } catch (e) { return resolve({ server, ok: false, error: e.message }); }
    const t = Date.now();
    r.resolve4(host, (e, addrs) => resolve(e ? { server, ok: false, error: e.code || e.message } : { server, ok: true, ms: Date.now() - t, answer: addrs[0] }));
  })));
}

// ---------- NTP (SNTP, RFC 4330) ----------
const NTP_EPOCH = 2208988800; // secondes entre 1900 et 1970
function readTs(buf, off) { return (buf.readUInt32BE(off) - NTP_EPOCH) * 1000 + (buf.readUInt32BE(off + 4) / 0x100000000) * 1000; }

/** Une requête SNTP : { server, offset (ms, + = horloge du téléphone en retard), delay (ms) }. */
function queryNtp(server, { timeout = 3000, port = 123 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(net.isIPv6(server) ? 'udp6' : 'udp4');
    const pkt = Buffer.alloc(48); pkt[0] = 0x23; // LI 0, version 4, mode 3 (client)
    let t0;
    const done = (e, v) => { clearTimeout(timer); try { sock.close(); } catch (_) { /* déjà fermé */ } if (e) reject(e); else resolve(v); };
    const timer = setTimeout(() => done(err(`${server} : pas de réponse (port UDP 123 bloqué ?)`, 504)), timeout);
    sock.on('error', (e) => done(e));
    sock.on('message', (m) => {
      const t3 = Date.now();
      if (m.length < 48 || (m[0] & 0x07) !== 4) return done(err(`${server} : réponse invalide`, 502));
      if (m[1] === 0) return done(err(`${server} : refuse de répondre (kiss-of-death)`, 502));
      const t1 = readTs(m, 32); const t2 = readTs(m, 40);
      done(null, { server, offset: Math.round(((t1 - t0) + (t2 - t3)) / 2), delay: Math.max(0, (t3 - t0) - (t2 - t1)), stratum: m[1] });
    });
    t0 = Date.now();
    sock.send(pkt, port, server, (e) => { if (e) done(e); });
  });
}

const state = { last: null, timer: null, warned: false };

/** Interroge les serveurs choisis (le premier qui répond) et prévient si l'horloge dérive. */
async function checkClock({ servers = ntpServers(), port } = {}) {
  const errors = [];
  for (const s of servers) {
    try {
      const r = await queryNtp(s, { port });
      const max = conf().ntp.maxDrift * 1000;
      state.last = { ...r, at: new Date().toISOString(), ok: Math.abs(r.offset) <= max };
      if (!state.last.ok && !state.warned) {
        state.warned = true;
        const sec = Math.round(Math.abs(r.offset) / 100) / 10;
        bus.emitEvent('clock', null, `Horloge du téléphone ${r.offset > 0 ? 'en retard' : 'en avance'} de ${sec} s (selon ${s}) : activez « Date et heure automatiques » dans les paramètres d'Android (certificats, codes 2FA, jetons peuvent échouer)`, { level: 'warn', notify: true });
      } else if (state.last.ok) state.warned = false;
      return state.last;
    } catch (e) { errors.push(e.message); }
  }
  state.last = { ok: null, at: new Date().toISOString(), error: errors.join(' ; ') || 'aucun serveur' };
  log.warn('heure', state.last.error);
  return state.last;
}

function start(everyMs = Number(process.env.DROIDNODE_NTP_MS) || 6 * 3600e3) {
  stop();
  state.timer = setTimeout(function tick() { checkClock().catch(() => {}); state.timer = setTimeout(tick, everyMs); state.timer.unref(); }, 30e3);
  state.timer.unref();
}
function stop() { clearTimeout(state.timer); state.timer = null; }

module.exports = { view, update, dnsServers, resolvConf, ntpServers, testDns, queryNtp, checkClock, start, stop, DNS_PRESETS, NTP_PRESETS };
