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
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }
  return cfg;
}

function saveConfig(cfg) {
  ensureDirs();
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}

const isTermux = !!process.env.PREFIX && process.env.PREFIX.includes('com.termux');
// Lancé par l'app Android autonome (service Java + Node.js embarqué)
const isApp = process.env.DROIDNODE_APP === '1';

module.exports = {
  HOME, APPS_DIR, LOGS_DIR, DB_FILE, CONFIG_FILE, PID_FILE, DAEMON_LOG, ROOT,
  ensureDirs, loadConfig, saveConfig, isTermux, isApp,
};
