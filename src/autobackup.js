'use strict';
// Sauvegarde complète automatique (fullbackup.js), une fois par semaine :
//   - la nuit (de 1 h à 6 h) et seulement sur secteur : chaque app s'arrête le temps de sa copie ;
//   - les deux dernières sont gardées, sur l'appareil comme dans le stockage en ligne ;
//   - envoi facultatif (cloud.js : NAS en WebDAV, S3…), en Wi-Fi seulement ou aussi en réseau mobile. Il est
//     séparé de la copie : sans réseau, il part plus tard, de jour comme de nuit.
// Une seule tentative de copie par nuit ; un échec, ou des nuits passées sans chargeur, est signalé une fois.
// Réglages et état dans settings.json (« autoFull », « autoFullState »).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { HOME } = require('./paths');
const settings = require('./settings');
const cloud = require('./cloud');
const bus = require('./events');
const log = require('./logger');
const { addresses } = require('./network');

const DAY = 24 * 3600e3;
const WEEK = 7 * DAY;
const KEEP = 2;
const NIGHT = [1, 6];
const LATE = 3 * DAY;       // retard toléré avant de prévenir
const RETRY = 6 * 3600e3;   // entre deux essais d'envoi
const DIR = path.join(HOME, 'backups');
const NETWORKS = ['wifi', 'any'];

/** Branché ? Inconnu (ordinateur sans batterie) : oui. Le fichier d'Android ne bouge plus quand il est plein : son âge ne compte pas. */
function plugged() {
  try { const b = JSON.parse(fs.readFileSync(path.join(HOME, 'battery.json'), 'utf8')); return !!(b.plugged || b.charging); } catch (_) { const b = require('./power').battery(); return !b || b.plugged; }
}
/** Wi-Fi ou câble (net-type.js, s'il est là, le demande à Android ; sinon d'après le nom des interfaces). */
function wifi() {
  try { const r = require('./net-type').wifi(); if (r != null) return r; } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') log.warn('sauvegarde', e.message); }
  return addresses().some((a) => /^(wlan|wl|eth|en)/.test(a.iface));
}

class AutoBackup {
  constructor({ full, now = Date.now, env = { plugged, wifi } }) { Object.assign(this, { full, now, env }); }
  conf() { return { on: false, send: true, network: 'wifi', ...settings.get('autoFull', {}) }; }
  state() { return settings.get('autoFullState', {}); }
  note(patch) { settings.set('autoFullState', { ...this.state(), ...patch }); }
  /** Propre à cet appareil : deux appareils peuvent partager le même stockage sans effacer les copies de l'autre. */
  prefix() { return `complete-auto-${this.conf().id}-`; }

  view() {
    const { id, ...c } = this.conf(); const s = this.state();
    const next = c.on ? Math.max(this.now(), s.last ? Date.parse(s.last.at) + WEEK : 0) : null;
    return { ...c, last: s.last || null, error: s.error || null, sent: s.sent || null, sendError: s.sendError || null, late: !!s.late, cloud: cloud.view().configured, sending: !!this.sending,
      waiting: !!(c.on && c.send && cloud.view().configured && this.pending()), due: next && new Date(next).toISOString() };
  }
  /** Quelque chose à montrer dès l'écran Réglages ? */
  problem() { const s = this.state(); return !!(this.conf().on && (s.error || s.sendError || s.late)); }
  update(body = {}) {
    const c = { ...settings.get('autoFull', {}) };
    if (body.network !== undefined) { if (!NETWORKS.includes(body.network)) throw Object.assign(new Error('Réseau invalide (wifi ou any)'), { status: 400 }); c.network = body.network; }
    if (body.send !== undefined) c.send = !!body.send;
    if (body.on !== undefined) {
      if (body.on && !c.on) this.note({ since: new Date(this.now()).toISOString(), tried: null, late: false, error: null });
      c.on = !!body.on;
    }
    if (!c.id) c.id = crypto.randomBytes(3).toString('hex');
    settings.set('autoFull', c);
    return this.view();
  }

  warn(message) { bus.emitEvent('backup-failed', null, message, { level: 'error', notify: true }); log.warn('sauvegarde', message); }

  /** Dernière copie automatique pas encore envoyée (chemin), ou null. */
  pending() {
    const s = this.state();
    if (!s.last || (s.sent && s.sent.file === s.last.file)) return null;
    const f = path.join(DIR, s.last.file); return fs.existsSync(f) ? f : null;
  }

  async tick() {
    if (this.busy) return; this.busy = true;
    try { await this.copy(); await this.send(); } finally { this.busy = false; }
  }
  async copy() {
    const c = this.conf(); const s = this.state(); const now = this.now();
    if (!c.on) return;
    const due = s.last ? Date.parse(s.last.at) + WEEK : Date.parse(s.since || 0);
    if (now < due - DAY / 4) return; // l'heure de fin varie d'une semaine à l'autre : pas un jour de plus à chaque fois
    const d = new Date(now); const h = d.getHours(); const day = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    if (!s.late && now - due > LATE) {
      this.note({ late: true });
      if (!s.error) this.warn('Sauvegarde complète en retard : laissez l’appareil branché cette nuit');
    }
    if (h < NIGHT[0] || h >= NIGHT[1] || s.tried === day || !this.env.plugged()) return;
    try { this.full.create({ auto: this.prefix() }); } catch (e) { if (e.status === 409) return; throw e; } // app en cours d'installation : au prochain passage
    this.note({ tried: day });
    const job = this.full.job; await this.full.running;
    if (job.state !== 'done') {
      // annulée à la main, ou arrêt de StackDroid : pas une panne
      if (!job.cancelled) { if (!s.error) this.warn(`Sauvegarde complète de la semaine non faite : ${job.error}`); this.note({ error: { at: new Date(now).toISOString(), message: job.error } }); }
      return;
    }
    const { file, size, warnings } = job.result;
    this.note({ last: { at: new Date(this.now()).toISOString(), file, size, warnings }, error: null, late: false, sendTry: null, sendError: null });
    // les plus anciennes ne partent qu'une fois la nouvelle relue et déclarée bonne
    const mine = fs.readdirSync(DIR).filter((f) => f.startsWith(this.prefix()) && f.endsWith('.dnbackup')).sort().reverse();
    for (const f of mine.slice(KEEP)) fs.rmSync(path.join(DIR, f), { force: true });
  }
  async send() {
    const c = this.conf(); const file = c.on && c.send && cloud.view().configured ? this.pending() : null; const s = this.state();
    if (!file || (s.sendTry && this.now() - Date.parse(s.sendTry) < RETRY)) return;
    if (c.network !== 'any' && !this.env.wifi()) return;
    this.note({ sendTry: new Date(this.now()).toISOString() });
    this.sending = true;
    try {
      await cloud.afterBackup(path.basename(file), file);
      this.note({ sent: { file: path.basename(file), at: new Date(this.now()).toISOString() }, sendError: null });
    } catch (e) {
      // hors de chez soi, le NAS est souvent injoignable : on ne prévient que si cela dure
      const warned = this.state().sendWarned === s.last.file;
      if (!warned && this.now() - Date.parse(s.last.at) > DAY) { this.warn(`Sauvegarde de la semaine non envoyée : ${e.message}`); this.note({ sendWarned: s.last.file }); }
      this.note({ sendError: e.message });
      return;
    } finally { this.sending = false; }
    await cloud.prunePrefix(this.prefix(), KEEP).catch((e) => log.warn('sauvegarde', `Ménage en ligne : ${e.message}`));
  }
  /** Nouvel essai tout de suite (stockage réparé, réseau revenu…). */
  retry() { this.note({ sendTry: null }); this.tick().catch((e) => log.warn('sauvegarde', e.message)); return this.view(); }

  start() {
    const run = () => this.tick().catch((e) => log.warn('sauvegarde', `Sauvegarde automatique : ${e.message}`));
    this.first = setTimeout(run, 3 * 60e3); this.first.unref?.();
    this.timer = setInterval(run, 10 * 60e3); this.timer.unref?.();
  }
  stop() { clearTimeout(this.first); clearInterval(this.timer); }
}

module.exports = { AutoBackup, plugged, wifi };
