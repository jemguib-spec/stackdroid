'use strict';
// Journal du démon : un fichier unique (~/.droidnode/logs/_daemon.log), une ligne par événement.
//   2026-11-01T10:00:00.000Z INFO  [api-meteo] Démarrage : npm start
const fs = require('fs');
const { DAEMON_LOG, ensureDirs } = require('./paths');

const MAX = 2 * 1024 * 1024;
const LEVELS = ['debug', 'info', 'warn', 'error'];

function write(level, scope, msg) {
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${scope ? `[${scope}] ` : ''}${String(msg).replace(/\n+/g, ' ⏎ ')}\n`;
  try {
    ensureDirs();
    if (fs.existsSync(DAEMON_LOG) && fs.statSync(DAEMON_LOG).size > MAX) fs.renameSync(DAEMON_LOG, DAEMON_LOG + '.1');
    fs.appendFileSync(DAEMON_LOG, line);
  } catch (_) { /* le journal ne doit jamais faire planter le démon */ }
  if (process.stdout.isTTY) process.stdout.write(line);
}

/** Lit les dernières lignes, filtrées par niveau minimal et/ou texte. */
function read({ lines = 300, level = 'debug', q = '' } = {}) {
  let text = '';
  try {
    const size = fs.statSync(DAEMON_LOG).size;
    const len = Math.min(size, 1024 * 1024);
    const fd = fs.openSync(DAEMON_LOG, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch (_) { return []; }
  const min = Math.max(0, LEVELS.indexOf(level));
  const needle = String(q || '').toLowerCase();
  return text.split('\n').filter(Boolean).filter((l) => {
    const lv = LEVELS.indexOf((l.split(/\s+/)[1] || '').toLowerCase());
    return (lv === -1 ? 1 : lv) >= min && (!needle || l.toLowerCase().includes(needle)); // ligne sans niveau (sortie brute) = info
  }).slice(-Math.max(1, lines));
}

function clear() { try { fs.writeFileSync(DAEMON_LOG, ''); } catch (_) { /* ignore */ } }

module.exports = {
  debug: (s, m) => write('debug', s, m), info: (s, m) => write('info', s, m),
  warn: (s, m) => write('warn', s, m), error: (s, m) => write('error', s, m),
  read, clear, FILE: DAEMON_LOG,
};
