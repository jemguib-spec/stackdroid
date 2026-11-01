'use strict';
// Lecture d'un fichier .env (format de dotenv) : KEY=valeur, export KEY=…, guillemets, # commentaires,
// valeurs sur plusieurs lignes entre guillemets doubles, \n dans les guillemets doubles.
const fs = require('fs');

function parse(text) {
  const out = {};
  const s = String(text || '').replace(/\r\n?/g, '\n');
  const re = /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*('(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`|[^#\n]*)?[ \t]*(?:#.*)?$/gm;
  let m;
  while ((m = re.exec(s)) !== null) {
    let v = (m[2] || '').trim();
    const q = v[0];
    if ((q === '"' || q === "'" || q === '`') && v.endsWith(q) && v.length >= 2) {
      v = v.slice(1, -1);
      if (q === '"') v = v.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"');
    }
    out[m[1]] = v;
  }
  return out;
}

/** Variables du fichier .env d'un dossier ({} s'il n'existe pas). */
function load(dir) {
  try { return parse(fs.readFileSync(require('path').join(dir, '.env'), 'utf8')); } catch (_) { return {}; }
}

module.exports = { parse, load };
