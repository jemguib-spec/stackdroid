'use strict';
// Proxy inverse : un seul port (8088 par défaut) pour toutes les apps, chacune à son adresse :
//   http://téléphone:8088/blog/  → app « blog »          (règle « chemin », préfixe retiré ou gardé)
//   http://api.maison.lan:8088/  → app « api »           (règle « nom d'hôte »)
// WebSocket compris. Un seul partage Wi-Fi ou un seul tunnel Internet (adresse https) suffit alors pour
// tout publier. Mot de passe facultatif (HTTP Basic, comme les partages) et réseau local seulement par
// défaut. Les en-têtes X-Forwarded-* (Host, Proto, Prefix) sont transmis pour que les apps construisent
// des liens corrects.
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const settings = require('./settings');
const log = require('./logger');
const { isPrivate, hashPassword, checkAuth } = require('./network');

const DEFAULT_PORT = 8088;
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function conf() { return { enabled: false, port: DEFAULT_PORT, lanOnly: true, routes: [], ...(settings.get('proxy', {}) || {}) }; }

/** Règle qui correspond à la requête : nom d'hôte d'abord, puis le plus long préfixe de chemin. */
function match(routes, host, url) {
  const h = String(host || '').toLowerCase().replace(/:\d+$/, '');
  const byHost = routes.find((r) => r.match === 'host' && r.value === h);
  if (byHost) return { route: byHost, path: url };
  const p = url.split('?')[0];
  let best = null;
  for (const r of routes) {
    if (r.match !== 'path') continue;
    const pre = r.value === '/' ? '/' : r.value.replace(/\/+$/, '');
    if (pre === '/' || p === pre || p.startsWith(pre + '/')) if (!best || pre.length > best.pre.length) best = { route: r, pre };
  }
  if (!best) return null;
  let rest = url;
  if (best.route.strip !== false && best.pre !== '/') { rest = url.slice(best.pre.length) || '/'; if (!rest.startsWith('/')) rest = '/' + rest; }
  return { route: best.route, path: rest, prefix: best.pre !== '/' ? best.pre : '' };
}

class Proxy {
  /** @param {(app:string, port?:number)=>{host:string,port:number}} target cible locale d'une app */
  constructor(target) { this.target = target; this.server = null; this.error = null; this.stats = { requests: 0, errors: 0 }; this.authCache = new Set(); }

  view() {
    const { auth, ...c } = conf();
    return { ...c, protected: !!auth, user: auth && auth.user ? auth.user : null, listening: !!this.server, error: this.error, stats: this.stats };
  }

  update(body = {}) {
    const c = conf();
    if ('enabled' in body) c.enabled = !!body.enabled;
    if ('lanOnly' in body) c.lanOnly = !!body.lanOnly;
    if ('port' in body) {
      const p = Number(body.port);
      if (!(p >= 1024 && p < 65536)) throw bad('Port invalide (1024–65535 : Android refuse les ports < 1024 sans root)');
      c.port = p;
    }
    if ('password' in body) {
      if (body.password) c.auth = { ...hashPassword(body.password), ...(body.user ? { user: String(body.user) } : {}) };
      else delete c.auth;
      this.authCache = new Set();
    }
    if ('routes' in body) {
      if (!Array.isArray(body.routes)) throw bad('routes : liste attendue');
      const seen = new Set();
      c.routes = body.routes.map((r) => {
        const m = r.match === 'host' ? 'host' : 'path';
        let v = String(r.value || '').trim().toLowerCase();
        if (m === 'path') { if (!v.startsWith('/')) v = '/' + v; v = v.replace(/\/+$/, '') || '/'; if (!/^\/[\w./~%-]*$/.test(v)) throw bad(`Chemin invalide : ${v}`); }
        else if (!/^[a-z0-9.-]+$/.test(v)) throw bad(`Nom d’hôte invalide : ${v}`);
        const key = `${m}:${v}`;
        if (seen.has(key)) throw bad(`Règle en double : ${v}`);
        seen.add(key);
        if (!r.app) throw bad(`Règle ${v} : app manquante`);
        return { id: r.id || crypto.randomBytes(3).toString('hex'), match: m, value: v, app: String(r.app), ...(r.port ? { port: Number(r.port) } : {}), strip: r.strip !== false };
      });
    }
    settings.set('proxy', c);
    return this.apply().then(() => this.view());
  }

  async apply() {
    const c = conf();
    if (this.server && (!c.enabled || this.server.port !== c.port)) await this.close();
    if (c.enabled && !this.server) await this.listen(c.port);
  }

  /** Nouvelle requête : contrôle d'accès, règle, cible. Renvoie { t, path, prefix } ou écrit la réponse d'erreur. */
  route(req, reply) {
    const c = conf();
    const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (c.lanOnly && !isPrivate(ip)) { log.warn('proxy', `Connexion refusée depuis ${ip} (hors réseau local)`); reply(403, 'Accès réservé au réseau local'); return null; }
    if (c.auth) {
      const h = req.headers.authorization;
      if (!checkAuth(c.auth, h, this.authCache)) { reply(401, 'Mot de passe requis', { 'WWW-Authenticate': 'Basic realm="StackDroid", charset="UTF-8"' }); return null; }
    }
    const m = match(c.routes, req.headers.host, req.url || '/');
    if (!m) { reply(404, c.routes.length ? `Aucune app à cette adresse. Adresses : ${c.routes.map((r) => (r.match === 'host' ? r.value : r.value + '/')).join(', ')}` : 'Aucune règle : ajoutez-en dans StackDroid → Proxy'); return null; }
    let t;
    try { t = this.target(m.route.app, m.route.port); } catch (e) { reply(502, e.message); return null; }
    return { t, path: m.path, prefix: m.prefix || '', route: m.route };
  }

  headers(req, r) {
    const out = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.includes(k.toLowerCase())) out[k] = v;
    const proto = req.headers['x-forwarded-proto'] || (req.headers['cf-visitor'] && /https/.test(req.headers['cf-visitor']) ? 'https' : 'http');
    out['x-forwarded-for'] = [req.headers['x-forwarded-for'], (req.socket.remoteAddress || '').replace(/^::ffff:/, '')].filter(Boolean).join(', ');
    out['x-forwarded-host'] = req.headers['x-forwarded-host'] || req.headers.host || '';
    out['x-forwarded-proto'] = proto;
    if (r.prefix) out['x-forwarded-prefix'] = r.prefix;
    if (c().auth) delete out.authorization; // le mot de passe du proxy ne part pas vers l'app
    return out;
  }

  listen(port) {
    return new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        const reply = (status, text, extra = {}) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...extra }); res.end(text); };
        const r = this.route(req, reply); if (!r) return;
        this.stats.requests++;
        const up = http.request({ host: r.t.host, port: r.t.port, method: req.method, path: r.path, headers: this.headers(req, r) }, (ur) => {
          const h = { ...ur.headers };
          // redirection vers « / » d'une app montée sous /blog : on garde le préfixe
          if (r.prefix && h.location && h.location.startsWith('/') && !h.location.startsWith(r.prefix + '/')) h.location = r.prefix + h.location;
          res.writeHead(ur.statusCode, h);
          ur.on('error', () => res.destroy()); // app arrêtée en pleine réponse
          ur.pipe(res);
        });
        up.on('error', (e) => {
          this.stats.errors++;
          if (!res.headersSent) reply(502, e.code === 'ECONNREFUSED' ? `« ${r.route.app} » ne répond pas (arrêtée ?)` : `Erreur : ${e.message}`);
          else res.destroy();
        });
        res.on('close', () => up.destroy()); // navigateur parti
        req.pipe(up);
      });
      // WebSocket (et tout « Upgrade ») : relais brut des octets après la poignée de main
      srv.on('upgrade', (req, sock, head) => {
        const reply = (status, text, extra = {}) => { sock.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n${Object.entries({ 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close', ...extra }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${text}`); };
        const r = this.route(req, reply); if (!r) return;
        const up = net.connect(r.t.port, r.t.host, () => {
          const hs = this.headers(req, r);
          hs.connection = 'Upgrade'; hs.upgrade = req.headers.upgrade;
          up.write(`${req.method} ${r.path} HTTP/1.1\r\n${Object.entries(hs).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
          if (head && head.length) up.write(head);
          sock.pipe(up); up.pipe(sock);
        });
        const end = () => { sock.destroy(); up.destroy(); };
        up.on('error', end); sock.on('error', end); up.on('close', end); sock.on('close', end);
      });
      // toutes les connexions (WebSocket compris) : fermées à l'arrêt du proxy
      srv.conns = new Set();
      srv.on('connection', (c) => { srv.conns.add(c); c.on('close', () => srv.conns.delete(c)); });
      srv.once('error', (e) => { this.error = e.code === 'EADDRINUSE' ? `Port ${port} déjà utilisé` : e.code === 'EACCES' ? `Port ${port} interdit` : e.message; log.error('proxy', this.error); resolve(); });
      srv.listen(port, '0.0.0.0', () => { srv.port = port; this.server = srv; this.error = null; log.info('proxy', `Proxy en écoute sur 0.0.0.0:${port}`); resolve(); });
    });
  }
  close() {
    const s = this.server; this.server = null;
    if (!s) return Promise.resolve();
    return new Promise((r) => { s.close(() => r()); for (const c of s.conns) c.destroy(); });
  }
  port() { return this.server ? this.server.port : conf().port; }
}
const c = conf;

module.exports = { Proxy, match };
