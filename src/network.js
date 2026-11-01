'use strict';
// Partages réseau : relais TCP intégré au démon.
// Chaque partage écoute sur 0.0.0.0:<port> et relaie vers une app DroidNode (127.0.0.1:<port de l'app>)
// ou vers n'importe quel hôte:port (ex. un autre appareil du réseau).
// Par défaut seuls les appareils du réseau local (IP privées) sont acceptés.
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { HOME } = require('./paths');
const log = require('./logger');

const FILE = path.join(HOME, 'network.json');

function isPrivate(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  if (ip === '::1' || ip.startsWith('127.')) return true;
  if (/^(10\.|192\.168\.|169\.254\.)/.test(ip)) return true;
  const m = ip.match(/^172\.(\d+)\./); if (m && +m[1] >= 16 && +m[1] <= 31) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true; // CGNAT / Tailscale
  if (/^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip)) return true;
  return false;
}

/** Adresses IPv4 du téléphone (fichier de l'app Android, sinon os.networkInterfaces(), sinon ifconfig / ip). */
function addresses() {
  // App Android : le service Kotlin écrit les IP du Wi-Fi dans ce fichier à chaque changement de réseau
  // (os.networkInterfaces() est bloqué pour les apps depuis Android 11).
  try {
    const list = JSON.parse(fs.readFileSync(path.join(HOME, 'ips.json'), 'utf8'));
    if (Array.isArray(list) && list.length) return list.filter((a) => a && a.ip);
  } catch (_) { /* pas d'app Android */ }
  const out = [];
  try {
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, ip: a.address });
    }
  } catch (_) { /* Android : EACCES */ }
  if (!out.length) {
    for (const [cmd, args] of [['ifconfig', []], ['ip', ['-4', 'addr']]]) {
      try {
        const txt = execFileSync(cmd, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
        let iface = '?';
        for (const line of txt.split('\n')) {
          const h = line.match(/^(?:\d+:\s+)?([\w@.-]+):?\s/); if (h && !/^\s/.test(line)) iface = h[1].replace(/@.*$/, '');
          const m = line.match(/inet (?:addr:)?(\d+\.\d+\.\d+\.\d+)/);
          if (m && !m[1].startsWith('127.')) out.push({ iface, ip: m[1] });
        }
        if (out.length) break;
      } catch (_) { /* commande absente */ }
    }
  }
  // Wi-Fi d'abord
  return out.sort((a, b) => (/^wlan|^en|^wl/.test(b.iface) ? 1 : 0) - (/^wlan|^en|^wl/.test(a.iface) ? 1 : 0));
}

class Network {
  /** @param {(name:string)=>{port:number}|null} getApp résout une app en port local */
  constructor(getApp) {
    this.getApp = getApp;
    this.shares = [];
    this.rt = {}; // id -> { server, conns:Set, total, bytesIn, bytesOut, error, peers:Map }
    try { this.shares = JSON.parse(fs.readFileSync(FILE, 'utf8')).shares || []; } catch (_) { /* aucun */ }
  }
  save() { fs.writeFileSync(FILE, JSON.stringify({ shares: this.shares }, null, 2)); }

  target(s) {
    if (s.app) {
      const app = this.getApp(s.app);
      if (!app) throw new Error(`App inconnue : ${s.app}`);
      // port réglé, sinon le premier port ouvert par l'app (détecté automatiquement)
      const port = app.port || (app.ports && app.ports[0] && app.ports[0].port);
      if (!port) throw new Error(`L'app « ${s.app} » n'a pas encore ouvert de port (démarrez-la)`);
      return { host: '127.0.0.1', port };
    }
    return { host: s.host, port: s.targetPort };
  }

  view(s) {
    const rt = this.rt[s.id] || {};
    let target = null; try { const t = this.target(s); target = `${t.host}:${t.port}`; } catch (e) { target = null; }
    return {
      ...s, target, listening: !!rt.listening, error: rt.error || null,
      active: rt.conns ? rt.conns.size : 0, total: rt.total || 0, bytesIn: rt.bytesIn || 0, bytesOut: rt.bytesOut || 0,
      peers: rt.conns ? [...rt.conns].map((c) => ({ ip: c.ip, since: c.since })) : [],
      urls: addresses().map((a) => `${a.ip}:${s.port}`),
    };
  }
  list() { return { addresses: addresses(), shares: this.shares.map((s) => this.view(s)) }; }
  find(idOrApp) {
    const s = this.shares.find((x) => x.id === idOrApp) || this.shares.find((x) => x.app === idOrApp);
    if (!s) throw Object.assign(new Error(`Partage introuvable : ${idOrApp}`), { status: 404 });
    return s;
  }

  async add({ app, host, targetPort, port, lanOnly = true, name }) {
    port = Number(port);
    const s = { id: crypto.randomBytes(4).toString('hex'), name: name || app || `${host}:${targetPort}`, enabled: true, lanOnly: lanOnly !== false };
    if (app) {
      s.app = app;
      const a = this.getApp(app);
      if (!a) throw Object.assign(new Error(`App inconnue : ${app}`), { status: 404 });
      const appPort = a.port || (a.ports && a.ports[0] && a.ports[0].port);
      if (!appPort) throw Object.assign(new Error(`Démarrez d'abord « ${app} » : son port sera détecté automatiquement`), { status: 400 });
      if (this.shares.some((x) => x.app === app)) throw Object.assign(new Error(`« ${app} » est déjà partagée`), { status: 409 });
      if (!port) port = appPort + 10000 > 65535 ? appPort + 1 : appPort + 10000;
    } else {
      if (!host || !/^[\w.:-]+$/.test(host)) throw Object.assign(new Error('Hôte cible invalide'), { status: 400 });
      s.host = host; s.targetPort = Number(targetPort);
      if (!(s.targetPort > 0 && s.targetPort < 65536)) throw Object.assign(new Error('Port cible invalide'), { status: 400 });
    }
    if (!(port > 0 && port < 65536)) throw Object.assign(new Error('Port d’écoute invalide'), { status: 400 });
    if (port < 1024) throw Object.assign(new Error('Android interdit les ports < 1024 sans root : choisissez ≥ 1024'), { status: 400 });
    if (this.shares.some((x) => x.port === port)) throw Object.assign(new Error(`Le port ${port} est déjà utilisé par un partage`), { status: 409 });
    s.port = port;
    this.shares.push(s);
    this.save();
    await this.open(s).catch(() => {});
    log.info('réseau', `Partage ajouté : ${s.name} → 0.0.0.0:${port}`);
    return this.view(s);
  }

  async update(id, patch) {
    const s = this.find(id);
    if ('lanOnly' in patch) s.lanOnly = !!patch.lanOnly;
    if ('port' in patch && Number(patch.port) !== s.port) {
      const p = Number(patch.port);
      if (!(p >= 1024 && p < 65536)) throw Object.assign(new Error('Port invalide (1024–65535)'), { status: 400 });
      await this.close(s); s.port = p;
    }
    if ('enabled' in patch) s.enabled = !!patch.enabled;
    this.save();
    if (s.enabled) await this.open(s).catch(() => {}); else await this.close(s);
    return this.view(s);
  }

  async remove(id) {
    const s = this.find(id);
    await this.close(s);
    this.shares = this.shares.filter((x) => x !== s);
    delete this.rt[s.id];
    this.save();
    log.info('réseau', `Partage supprimé : ${s.name}`);
  }

  open(s) {
    if (!s.enabled) return Promise.resolve();
    const rt = this.rt[s.id] = this.rt[s.id] || { conns: new Set(), total: 0, bytesIn: 0, bytesOut: 0 };
    if (rt.server) return Promise.resolve();
    rt.error = null;
    const server = net.createServer((sock) => {
      const ip = (sock.remoteAddress || '').replace(/^::ffff:/, '');
      if (s.lanOnly && !isPrivate(ip)) {
        log.warn('réseau', `${s.name} : connexion refusée depuis ${ip} (hors réseau local)`);
        return sock.destroy();
      }
      let t; try { t = this.target(s); } catch (e) { log.warn('réseau', `${s.name} : ${e.message}`); return sock.destroy(); }
      const up = net.connect(t.port, t.host);
      const conn = { ip, since: Date.now(), sock, up };
      rt.conns.add(conn); rt.total++;
      sock.on('data', (d) => { rt.bytesIn += d.length; });
      up.on('data', (d) => { rt.bytesOut += d.length; });
      sock.pipe(up); up.pipe(sock);
      const end = () => { if (rt.conns.delete(conn)) { sock.destroy(); up.destroy(); } };
      up.on('error', (e) => { if (e.code === 'ECONNREFUSED') log.warn('réseau', `${s.name} : cible ${t.host}:${t.port} injoignable (app arrêtée ?)`); end(); });
      sock.on('error', end); sock.on('close', end); up.on('close', end);
    });
    rt.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', (e) => {
        rt.error = e.code === 'EADDRINUSE' ? `Port ${s.port} déjà utilisé` : e.code === 'EACCES' ? `Port ${s.port} interdit` : e.message;
        rt.server = null; rt.listening = false;
        log.error('réseau', `${s.name} : impossible d'écouter sur ${s.port} (${rt.error})`);
        reject(new Error(rt.error));
      });
      server.listen(s.port, '0.0.0.0', () => { rt.listening = true; log.info('réseau', `${s.name} : en écoute sur 0.0.0.0:${s.port}`); resolve(); });
    });
  }

  close(s) {
    const rt = this.rt[s.id];
    if (!rt || !rt.server) return Promise.resolve();
    return new Promise((resolve) => {
      rt.server.close(() => resolve());
      for (const c of rt.conns) { c.sock.destroy(); c.up.destroy(); }
      rt.conns.clear();
      rt.server = null; rt.listening = false;
      log.info('réseau', `${s.name} : partage fermé`);
    });
  }

  async boot() { for (const s of this.shares) await this.open(s).catch(() => {}); }
  async shutdown() { for (const s of this.shares) await this.close(s); }
  /** Appelé quand une app est supprimée. */
  async forgetApp(name) { for (const s of this.shares.filter((x) => x.app === name)) await this.remove(s.id); }
}

module.exports = { Network, addresses, isPrivate };
