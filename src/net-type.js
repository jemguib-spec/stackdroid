'use strict';
// Wi-Fi ou réseau mobile ? L'app Android écrit le réseau utilisé dans net.json (NodeService.kt).
// Ailleurs (ordinateur, Termux), on ne sait pas : rien n'est bloqué.
const fs = require('fs');
const path = require('path');
const { HOME } = require('./paths');

const FILE = path.join(HOME, 'net.json');
/** 'wifi' (ou câble), 'mobile', 'none' ou null (inconnu). */
function type() {
  try { const t = JSON.parse(fs.readFileSync(FILE, 'utf8')).type; return ['wifi', 'mobile', 'none'].includes(t) ? t : null; } catch (_) { return null; }
}
/** true : Wi-Fi ou câble ; false : réseau mobile ou aucun réseau ; null : inconnu. */
const wifi = () => { const t = type(); return t === null ? null : t === 'wifi'; };

module.exports = { type, wifi };
