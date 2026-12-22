'use strict';
// Accès depuis Internet : tunnels Cloudflare « rapides » (cloudflared, sans compte ni réglage de la box).
// Chaque tunnel donne une adresse https://<mots>.trycloudflare.com qui mène à une app du téléphone.
//
//   Internet ──https──▶ Cloudflare ──▶ cloudflared (téléphone) ──▶ relais 127.0.0.1:<port> ──▶ app
//
// Le relais local (le même que pour les partages Wi-Fi) suit le port de l'app et peut exiger un mot de
// passe. Un tunnel spécial « hooks » expose seulement le petit serveur des webhooks (mise à jour
// instantanée à chaque push). L'adresse change à chaque démarrage de cloudflared : les webhooks GitHub
// sont mis à jour tout seuls (voir webhooks.js).
//
// Adresse fixe : avec un tunnel Cloudflare « nommé » (compte Cloudflare gratuit + votre domaine), on colle
// son token ; l'adresse (ex. https://api.mondomaine.fr) ne change plus. Le relais local écoute alors sur un
// port fixe, à indiquer comme « service » (http://localhost:<port>) dans le tableau de bord Cloudflare.
//
// Binaire : DROIDNODE_CLOUDFLARED (app Android : libcloudflared.so, paquet Termux), sinon « cloudflared » du PATH.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { HOME, LOGS_DIR, writeJson } = require('./paths');
const log = require('./logger');
const bus = require('./events');
const { createRelay, hashPassword } = require('./network');

const FILE = path.join(HOME, 'tunnels.json');
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
// tunnel nommé : connecté quand cloudflared enregistre une connexion auprès de Cloudflare
const REGISTERED_RE = /Registered tunnel connection|Connection [\w-]+ registered/i;
const TOKEN_RE = /^[A-Za-z0-9+/=_-]{40,}$/;

/** https://hôte (sans chemin) à partir de ce que l'utilisateur colle. */
function normHost(h) {
  const s = String(h || '').trim().replace(/\/+$/, '');
  if (!s) return null;
  const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname)) throw Object.assign(new Error('Nom de domaine invalide (ex. api.mondomaine.fr)'), { status: 400 });
  return `https://${u.hostname.toLowerCase()}`;
}

function findBin() {
  const c = [process.env.DROIDNODE_CLOUDFLARED, ...(process.env.PATH || '').split(':').map((d) => d && path.join(d, 'cloudflared'))];
  return c.find((f) => { try { return f && fs.statSync(f).isFile(); } catch (_) { return false; } }) || null;
}

class Tunnels {
  /** @param {(key:string, conf:object)=>{host:string,port:number}} resolve cible locale d'un tunnel */
  constructor(resolve) {
    this.resolve = resolve;
    this.conf = {};
    this.rt = {};
    this.listeners = [];
    try { this.conf = JSON.parse(fs.readFileSync(FILE, 'utf8')).tunnels || {}; } catch (_) { /* aucun */ }
  }
  bin() { return findBin(); }
  available() { return !!this.bin(); }
  save() { writeJson(FILE, { tunnels: this.conf }); }
  /** Appelé avec (key, url) quand l'adresse publique d'un tunnel change. */
  onUrl(fn) { this.listeners.push(fn); }

  view(key) {
    const c = this.conf[key]; const rt = this.rt[key] || {};
    if (!c) return null;
    return {
      key, app: c.app || null, kind: c.kind || 'app', enabled: !!c.enabled, protected: !!c.auth,
      mode: c.token ? 'named' : 'quick', hostname: c.hostname || null, localPort: c.token ? c.localPort || null : null,
      url: rt.url || null, status: rt.url || rt.connected ? 'online' : rt.child ? 'starting' : c.enabled ? (rt.error ? 'error' : 'starting') : 'off',
      error: rt.error || null, since: rt.since || null,
      active: rt.relay ? rt.relay.conns.size : 0, total: rt.relay ? rt.relay.total : 0,
    };
  }
  list() { return { available: this.available(), tunnels: Object.keys(this.conf).map((k) => this.view(k)) }; }
  url(key) { return (this.rt[key] && this.rt[key].url) || null; }

  /** Crée / modifie un tunnel puis le démarre. key : nom de l'app, ou « hooks ». */
  async set(key, { app = null, kind = 'app', password, enabled = true, mode, token, hostname } = {}) {
    if (!this.available()) {
      throw Object.assign(new Error('cloudflared n’est pas disponible sur cet appareil (installez-le ou utilisez l’APK StackDroid)'), { status: 501 });
    }
    const c = { ...(this.conf[key] || { app, kind }) };
    if (password !== undefined) { if (password) c.auth = hashPassword(password); else delete c.auth; }
    if (mode === 'quick') { delete c.token; delete c.hostname; delete c.localPort; }
    if (mode === 'named' || token) {
      if (token !== undefined && token !== '••••••') {
        const t = String(token || '').trim().replace(/^.*--token\s+/, '').replace(/^.*TUNNEL_TOKEN=/, '').trim();
        if (!TOKEN_RE.test(t)) throw Object.assign(new Error('Token de tunnel Cloudflare invalide : copiez la commande d’installation du tunnel (elle contient le token)'), { status: 400 });
        c.token = t;
      }
      if (!c.token) throw Object.assign(new Error('Token du tunnel Cloudflare manquant'), { status: 400 });
      if (hostname !== undefined) c.hostname = normHost(hostname);
      if (!c.localPort) c.localPort = await freePort();
    }
    c.enabled = !!enabled;
    this.conf[key] = c;
    this.save();
    await this.stop(key, { keep: true });
    if (c.enabled) await this.start(key);
    return this.view(key);
  }

  async remove(key) {
    await this.stop(key, { keep: true });
    delete this.conf[key]; delete this.rt[key];
    this.save();
    bus.changed(null);
  }

  async start(key) {
    const c = this.conf[key];
    if (!c || !c.enabled) return;
    const rt = this.rt[key] || (this.rt[key] = { failures: 0 });
    if (rt.child) return;
    rt.stopping = false; rt.error = null; rt.url = null; rt.connected = false;
    // relais local : suit le port de l'app (qui peut changer) et vérifie le mot de passe
    if (!rt.server) {
      rt.relay = {};
      rt.server = createRelay({ name: `tunnel ${key}`, rt: rt.relay, target: () => this.resolve(key, c), auth: () => c.auth || null });
      // tunnel nommé : port fixe (renseigné une fois dans Cloudflare) ; rapide : port au hasard
      const want = c.token ? c.localPort || 0 : 0;
      await new Promise((resolve, reject) => { rt.server.once('error', reject); rt.server.listen(want, '127.0.0.1', resolve); }).catch((e) => {
        rt.server = null;
        rt.error = e.code === 'EADDRINUSE' ? `Port ${want} déjà utilisé : changez le port du tunnel` : e.message;
        throw e;
      });
    }
    const port = rt.server.address().port;
    const bin = this.bin();
    if (!bin) { rt.error = 'cloudflared introuvable'; throw new Error(rt.error); }
    const out = path.join(LOGS_DIR, `_tunnel-${key.replace(/[^\w.-]/g, '_')}.log`);
    const named = !!c.token;
    const args = named ? ['tunnel', '--no-autoupdate', 'run'] : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
    log.info('tunnel', `${key} : démarrage de cloudflared${named ? ` (tunnel nommé${c.hostname ? ' ' + c.hostname : ''}, service http://localhost:${port})` : ''}`);
    // le token passe par l'environnement : jamais visible dans la liste des processus
    const child = spawn(bin, args, { env: { ...process.env, HOME: process.env.HOME || HOME, ...(named ? { TUNNEL_TOKEN: c.token } : {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
    rt.child = child; rt.since = Date.now();
    let buf = '';
    const onOut = (d) => {
      const text = d.toString();
      try { fs.appendFileSync(out, text); } catch (_) { /* ignore */ }
      buf = (buf + text).slice(-4000);
      if (named && REGISTERED_RE.test(text) && !rt.connected) {
        rt.connected = true; rt.failures = 0; bus.changed(c.app || null);
        if (!c.hostname) log.info('tunnel', `${key} : tunnel nommé connecté`);
      }
      const m = named ? (rt.connected && c.hostname ? [c.hostname] : null) : (text.match(URL_RE) || buf.match(URL_RE));
      if (m && rt.url !== m[0]) {
        rt.url = m[0]; rt.failures = 0;
        log.info('tunnel', `${key} : en ligne sur ${rt.url}`);
        bus.emitEvent('tunnel', c.app || null, `Accès Internet ${c.app ? `à « ${c.app} »` : '(webhooks)'} : ${rt.url}`, { data: { key, url: rt.url } });
        bus.changed(c.app || null);
        for (const fn of this.listeners) Promise.resolve().then(() => fn(key, rt.url)).catch((e) => log.warn('tunnel', `${key} : ${e.message}`));
      }
    };
    child.stdout.on('data', onOut);
    child.stderr.on('data', onOut);
    child.on('error', (e) => { rt.error = e.message; if (!child.pid) rt.child = null; log.error('tunnel', `${key} : ${e.message}`); });
    child.on('exit', (code, signal) => {
      rt.child = null; rt.url = null; rt.connected = false;
      bus.changed(c.app || null);
      if (rt.stopping || !this.conf[key] || !this.conf[key].enabled) return;
      rt.failures++;
      const last = buf.trim().split('\n').filter((l) => /ERR|error|failed/i.test(l)).slice(-1)[0];
      rt.error = `cloudflared arrêté (${signal || 'code ' + code})${last ? ' : ' + last.replace(/^\S+\s+\S+\s+/, '').slice(0, 200) : ''}`;
      const delay = Math.min(60000, 2000 * 2 ** Math.min(rt.failures, 5));
      log.warn('tunnel', `${key} : ${rt.error} — relance dans ${delay / 1000} s`);
      rt.retry = setTimeout(() => this.start(key).catch(() => {}), delay);
      rt.retry.unref?.();
    });
  }

  async stop(key, { keep = false } = {}) {
    const rt = this.rt[key];
    if (!rt) return;
    rt.stopping = true;
    clearTimeout(rt.retry);
    const child = rt.child;
    if (child) {
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) { /* déjà arrêté */ } }, 5000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
        try { child.kill('SIGTERM'); } catch (_) { resolve(); }
      });
    }
    if (rt.server) {
      for (const cn of rt.relay.conns) { cn.sock.destroy(); cn.up.destroy(); }
      await new Promise((r) => rt.server.close(() => r()));
      rt.server = null;
    }
    rt.url = null;
    if (!keep) delete this.rt[key];
    log.info('tunnel', `${key} : arrêté`);
  }

  async boot() { for (const k of Object.keys(this.conf)) await this.start(k).catch((e) => log.warn('tunnel', `${k} : ${e.message}`)); }
  async shutdown() { for (const k of Object.keys(this.rt)) await this.stop(k); }
  async forgetApp(name) { if (this.conf[name]) await this.remove(name); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = require('net').createServer();
    // plage stable et peu utilisée
    const tryPort = (p, n) => {
      s.once('error', () => (n > 50 ? reject(new Error('Aucun port libre')) : tryPort(p + 1, n + 1)));
      s.listen(p, '127.0.0.1', () => { const got = s.address().port; s.close(() => resolve(got)); });
    };
    tryPort(17080 + Math.floor(Math.random() * 800), 0);
  });
}

module.exports = { Tunnels, URL_RE, normHost };
