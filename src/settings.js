'use strict';
// Réglages globaux de StackDroid (hors apps) : identité Git des commits, alertes externes…
// Fichier <DROIDNODE_HOME>/settings.json (0600 : il peut contenir des tokens d'alerte).
const fs = require('fs');
const path = require('path');
const { HOME } = require('./paths');

const FILE = path.join(HOME, 'settings.json');

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { return {}; }
}
function save(data) {
  fs.mkdirSync(HOME, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
function get(key, def) { const v = load()[key]; return v === undefined ? def : v; }
function set(key, value) { const d = load(); if (value === undefined || value === null) delete d[key]; else d[key] = value; save(d); return value; }

module.exports = { load, save, get, set, FILE };
