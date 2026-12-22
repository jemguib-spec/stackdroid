'use strict';
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const HOME = process.env.DROIDNODE_HOME || path.join(os.homedir(), '.droidnode');
const APPS_DIR = path.join(HOME, 'apps');
const LOGS_DIR = path.join(HOME, 'logs');
const DB_FILE = path.join(HOME, 'apps.json');
const CONFIG_FILE = path.join(HOME, 'config.json');
const PID_FILE = path.join(HOME, 'daemon.pid');
const DAEMON_LOG = path.join(LOGS_DIR, '_daemon.log');
const ROOT = path.resolve(__dirname, '..');

function ensureDirs() {
  for (const d of [HOME, APPS_DIR, LOGS_DIR]) fs.mkdirSync(d, { recursive: true });
}

function loadConfig() {
  ensureDirs();
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (_) { /* first run */ }
  let changed = false;
  if (!cfg.token) { cfg.token = crypto.randomBytes(16).toString('hex'); changed = true; }
  if (!cfg.host) { cfg.host = '127.0.0.1'; changed = true; }
  if (!cfg.port) { cfg.port = 8090; changed = true; }
  if (changed) {
    writeJson(CONFIG_FILE, cfg);
  }
  return cfg;
}

/**
 * Écrit un fichier de réglages en entier ou pas du tout : téléphone éteint ou mémoire pleine au
 * milieu de l'écriture, l'ancien fichier reste intact.
 */
function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

const isAndroid = !!process.env.DROIDNODE_ANDROID;

module.exports = {
  HOME, APPS_DIR, LOGS_DIR, DB_FILE, CONFIG_FILE, PID_FILE, DAEMON_LOG, ROOT,
  ensureDirs, loadConfig, writeJson, isAndroid,
};
