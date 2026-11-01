'use strict';
// Bus d'événements du démon : changements d'état des apps, mises à jour, plantages, santé…
// - gardés en mémoire (les 200 derniers) et lus par l'app Android pour ses notifications (/api/events?after=id) ;
// - diffusés en direct à l'interface (Server-Sent Events, /api/stream) ;
// - les lignes de logs des apps passent aussi par ici (type « log »), sans être gardées.
const { EventEmitter } = require('events');

const MAX = 200;

class Bus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
    this.seq = 0;
    this.list = [];
  }

  /**
   * Événement notable. level : info | warn | error. notify : à afficher en notification Android.
   * @returns {object} l'événement enregistré
   */
  emitEvent(type, app, message, { level = 'info', notify = false, data } = {}) {
    const ev = { id: ++this.seq, at: new Date().toISOString(), type, app: app || null, level, message, notify: !!notify, ...(data ? { data } : {}) };
    this.list.push(ev);
    if (this.list.length > MAX) this.list.splice(0, this.list.length - MAX);
    this.emit('event', ev);
    return ev;
  }

  /** Changement d'état sans intérêt pour l'historique (l'interface se rafraîchit). */
  changed(app) { this.emit('change', app || null); }

  /** Sortie d'une app (pour les logs en direct). */
  appLog(app, text) { this.emit('log', app, text); }

  since(after = 0, limit = 100) {
    after = Number(after) || 0;
    return { last: this.seq, events: this.list.filter((e) => e.id > after).slice(-limit) };
  }
}

module.exports = new Bus();
