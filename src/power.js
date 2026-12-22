'use strict';
// Batterie : chaque app peut être mise en pause quand la batterie descend sous un seuil, ou quand le
// téléphone n'est pas branché, puis relancée toute seule quand ça va mieux (seuil + 5 % ou chargeur).
//
// Niveau et charge : écrits par l'app Android dans <DROIDNODE_HOME>/battery.json (le démon n'a pas le
// droit de les lire lui-même) ; sur ordinateur, lus dans /sys/class/power_supply. Sans batterie connue,
// rien n'est jamais mis en pause.
//
// Réglage par app : app.power = { minBattery: 0-95, chargingOnly: bool }.
const fs = require('fs');
const path = require('path');
const { HOME } = require('./paths');
const log = require('./logger');
const bus = require('./events');

const FILE = path.join(HOME, 'battery.json');
const HYSTERESIS = 5;
const STALE_MS = 3 * 3600 * 1000; // Android ne prévient qu'aux changements (branché à 100 % : rarement)

function readSys() {
  const base = process.env.DROIDNODE_POWER_SUPPLY || '/sys/class/power_supply';
  let dirs = []; try { dirs = fs.readdirSync(base); } catch (_) { return null; }
  let level = null; let charging = null; let ac = false;
  for (const d of dirs) {
    const rd = (f) => { try { return fs.readFileSync(path.join(base, d, f), 'utf8').trim(); } catch (_) { return null; } };
    const type = rd('type');
    if (type === 'Battery') {
      const cap = Number(rd('capacity'));
      if (Number.isFinite(cap)) level = cap;
      const st = rd('status');
      if (st) charging = /Charging|Full/i.test(st);
    } else if (type === 'Mains' || type === 'USB') { if (rd('online') === '1') ac = true; }
  }
  if (level == null) return null;
  return { level, charging: charging || ac, plugged: ac || !!charging, source: 'system' };
}

/** { level: 0-100, charging: bool, plugged: bool, at } ou null si inconnu. */
function battery() {
  try {
    const b = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Number.isFinite(b.level) && (!b.at || Date.now() - Date.parse(b.at) < STALE_MS || process.env.DROIDNODE_POWER_STALE_OK)) {
      return { level: b.level, charging: !!b.charging, plugged: !!(b.plugged || b.charging), at: b.at || null, saver: !!b.saver, source: 'android' };
    }
  } catch (_) { /* pas d'app Android */ }
  return readSys();
}

function normalize(v) {
  if (!v || typeof v !== 'object') return null;
  const minBattery = Math.max(0, Math.min(95, Math.round(Number(v.minBattery) || 0)));
  const chargingOnly = !!v.chargingOnly;
  return minBattery || chargingOnly ? { minBattery, chargingOnly } : null;
}

/** L'app peut-elle tourner ? resume : seuil relevé de 5 % pour ne pas alterner sans cesse. */
function allowed(policy, b, resume = false) {
  if (!policy || !b) return { ok: true };
  if (policy.chargingOnly && !b.plugged) return { ok: false, why: 'téléphone débranché' };
  if (policy.minBattery && !b.plugged && b.level < policy.minBattery + (resume ? HYSTERESIS : 0)) return { ok: false, why: `batterie à ${b.level} % (seuil ${policy.minBattery} %)` };
  return { ok: true };
}

class Power {
  constructor(manager) { this.manager = manager; this.paused = {}; this.override = new Set(); }

  /** Démarrage à la main pendant une pause : respecté jusqu'à ce que la batterie le permette à nouveau. */
  manualStart(name) {
    const app = this.manager.apps[name];
    if (this.paused[name]) { this.unpause(name); this.override.add(name); bus.changed(name); } else if (app && !allowed(app.power, battery()).ok) this.override.add(name);
  }
  unpause(name) { delete this.paused[name]; if (this.manager.rt[name]) delete this.manager.rt[name].powerPaused; }

  async tick() {
    const m = this.manager; const b = battery();
    for (const [name, app] of Object.entries(m.apps)) {
      const policy = app.power;
      if (!policy) { if (this.paused[name]) { this.unpause(name); bus.changed(name); } this.override.delete(name); continue; }
      const rt = m.rt[name] || {};
      const running = !!rt.child;
      if (this.paused[name]) {
        if (allowed(policy, b, true).ok) {
          this.unpause(name);
          m.sys(name, 'Batterie suffisante : reprise de l’app');
          await m.start(name).catch((e) => m.sys(name, `Reprise impossible : ${e.message}`));
        }
        continue;
      }
      const a = allowed(policy, b);
      if (a.ok) { this.override.delete(name); continue; }
      if (!running || this.override.has(name) || rt.busy) continue;
      this.paused[name] = { why: a.why, at: new Date().toISOString() };
      m.runtime(name).powerPaused = a.why;
      m.sys(name, `Mise en pause pour économiser la batterie (${a.why})`);
      log.info('batterie', `${name} en pause : ${a.why}`);
      await m.stop(name).catch(() => {});
      bus.changed(name);
    }
  }

  view() {
    return { battery: battery(), paused: this.paused, apps: Object.values(this.manager.apps).filter((a) => a.power).map((a) => ({ name: a.name, ...a.power, paused: this.paused[a.name] || null })) };
  }

  start() {
    const run = () => this.tick().catch((e) => log.warn('batterie', e.message));
    this.timer = setInterval(run, Number(process.env.DROIDNODE_POWER_MS) || 30000); this.timer.unref?.();
    // l'app Android réécrit battery.json à chaque changement : on réagit aussitôt
    try { fs.watchFile(FILE, { interval: 5000 }, run); } catch (_) { /* ignore */ }
    setTimeout(run, 5000).unref?.();
  }
  stop() { clearInterval(this.timer); try { fs.unwatchFile(FILE); } catch (_) { /* ignore */ } }
}

module.exports = { Power, battery, allowed, normalize, FILE };
