'use strict';
// Ports peu utilisés pour les apps : plage 20000–29999, à l'écart des ports courants (3000, 5000, 8000,
// 8080, 8090, 9000…) et des ports éphémères d'Android/Linux (32768+). Le port d'une app est stable
// (dérivé de son nom) tant qu'il est libre, pour garder les mêmes adresses d'un démarrage à l'autre.
const fs = require('fs');

const MIN = 20000; const MAX = 29999;
// dans la plage, quelques ports pris par des logiciels connus
const KNOWN = new Set([20000, 21025, 22000, 22222, 23000, 24800, 25565, 25575, 26257, 27015, 27017, 27018, 27019, 28015, 28017, 29418]);

/** Ports en écoute sur l'appareil (lus dans /proc/net : sans dépendre des droits sur les processus). */
function listeningPorts() {
  const out = new Set();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let lines = [];
    try { lines = fs.readFileSync(f, 'utf8').trim().split('\n').slice(1); } catch (_) { continue; }
    for (const l of lines) {
      const c = l.trim().split(/\s+/);
      if (c[3] === '0A') out.add(parseInt(c[1].split(':')[1], 16));
    }
  }
  return out;
}

function hash(s) { let h = 2166136261; for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }

/**
 * Port libre et peu utilisé. taken : ports déjà promis (autres apps), name : rend le choix stable.
 */
function pick({ taken = [], name = '' } = {}) {
  const busy = listeningPorts(); const no = new Set(taken.map(Number));
  const span = MAX - MIN + 1;
  const start = name ? hash(name) % span : Math.floor(Math.random() * span);
  for (let i = 0; i < span; i++) {
    const p = MIN + ((start + i * 7) % span); // pas de 7 : voisins espacés, plage parcourue entière (7 et 10000 premiers entre eux)
    if (!busy.has(p) && !no.has(p) && !KNOWN.has(p)) return p;
  }
  throw Object.assign(new Error('Aucun port libre entre 20000 et 29999'), { status: 503 });
}

module.exports = { pick, listeningPorts, MIN, MAX };
