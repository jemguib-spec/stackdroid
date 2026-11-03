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
const UI_FILE = path.join(HOME, 'ui.json');
/** Port de l'interface (démon) : peu courant, pour ne pas gêner les apps et conteneurs (8080, 8090, 9000…). */
const DEFAULT_PORT = 18090;
const LEGACY_PORT = 8090;
const isAndroid = !!process.env.DROIDNODE_ANDROID;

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
  if (!cfg.port) { cfg.port = DEFAULT_PORT; changed = true; }
  // Ancien port par défaut (8090) : aussi pris par des serveurs lancés dans l'app (ex. EJBCA/WildFly),
  // qui partagent le réseau du téléphone. Dans l'app Android, on déménage une fois l'interface ailleurs.
  if (isAndroid && cfg.port === LEGACY_PORT && !cfg.portMoved) { cfg.port = DEFAULT_PORT; cfg.portMoved = true; changed = true; }
  if (changed) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }
  return cfg;
}

/** Port où écoute réellement l'interface (ui.json, écrit par le démon), sinon celui de config.json. */
function uiPort() {
  try { const p = JSON.parse(fs.readFileSync(UI_FILE, 'utf8')).port; if (p) return Number(p); } catch (_) { /* pas encore démarré */ }
  try { return Number(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).port) || DEFAULT_PORT; } catch (_) { return DEFAULT_PORT; }
}

module.exports = {
  HOME, APPS_DIR, LOGS_DIR, DB_FILE, CONFIG_FILE, PID_FILE, DAEMON_LOG, ROOT, UI_FILE, DEFAULT_PORT, LEGACY_PORT,
  ensureDirs, loadConfig, uiPort, isAndroid,
};
