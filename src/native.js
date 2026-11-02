'use strict';
// Modules natifs (compilés en C/C++ par node-gyp) : impossibles à compiler sur le téléphone.
// Quand une installation échoue à cause d'eux, StackDroid propose un remplaçant en JavaScript/WASM.
// Si le remplaçant a la même API, il est installé sous le même nom grâce aux alias npm
// ("bcrypt": "npm:bcryptjs@^2.4.3") : le code de l'app (require('bcrypt')) marche sans modification.
const fs = require('fs');
const path = require('path');

const KNOWN = {
  bcrypt: { to: 'bcryptjs', version: '^2.4.3', alias: true, why: 'même API, en JavaScript pur' },
  'bcrypt-nodejs': { to: 'bcryptjs', version: '^2.4.3', alias: true, why: 'même API, en JavaScript pur' },
  argon2: { to: '@node-rs/argon2', version: '^2.0.2', alias: false, why: 'binaire précompilé pour Android ; API proche (hash, verify)' },
  sqlite3: { to: 'sql.js', version: '^1.12.0', alias: false, why: 'SQLite compilé en WASM (API différente), ou PostgreSQL intégré à StackDroid' },
  'better-sqlite3': { to: 'node:sqlite', version: null, alias: false, why: 'module SQLite intégré à Node.js 22+ (require(\'node:sqlite\'), API proche, synchrone), ou sql.js' },
  canvas: { to: '@napi-rs/canvas', version: '^0.1.65', alias: false, why: 'binaire précompilé pour Android ; API proche de canvas' },
  sharp: { to: 'jimp', version: '^1.6.0', alias: false, why: 'traitement d’images en JavaScript pur (API différente)' },
  'node-sass': { to: 'sass', version: '^1.80.0', alias: true, why: 'Dart Sass, en JavaScript pur, remplace node-sass' },
  fibers: { to: null, version: null, alias: false, why: 'abandonné et incompatible avec les Node.js récents : à retirer du projet' },
  'utf-8-validate': { to: null, version: null, alias: false, optional: true, why: 'facultatif pour ws : peut être retiré' },
  bufferutil: { to: null, version: null, alias: false, optional: true, why: 'facultatif pour ws : peut être retiré' },
  'cpu-features': { to: null, version: null, alias: false, optional: true, why: 'facultatif pour ssh2 : peut être retiré' },
};

const GYP = /node-gyp|gyp ERR!|prebuild-install|node-pre-gyp|make: \*\*\*|g\+\+|cc1plus|Python is not set|binding\.gyp|No prebuilt binaries/i;

function readPkg(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch (_) { return null; } }

/**
 * Analyse un échec d'installation : modules natifs en cause et remplaçants proposés.
 * @returns {{ native: boolean, suggestions: Array<{from,to,version,alias,why,canApply}> }}
 */
function analyze(dir, logs = '') {
  const pkg = readPkg(dir);
  const deps = pkg ? { ...pkg.dependencies, ...pkg.devDependencies } : {};
  const native = GYP.test(logs);
  const names = new Set();
  // dépendances directes connues pour être natives
  for (const d of Object.keys(deps)) if (KNOWN[d] && !String(deps[d]).startsWith('npm:')) names.add(d);
  // module nommé dans l'erreur (dépendance indirecte)
  for (const m of logs.matchAll(/npm (?:ERR!|error) (?:path|command).*node_modules\/((?:@[\w.-]+\/)?[\w.-]+)/g)) if (KNOWN[m[1]]) names.add(m[1]);
  for (const m of logs.matchAll(/gyp (?:ERR!|info) cwd .*node_modules\/((?:@[\w.-]+\/)?[\w.-]+)/g)) if (KNOWN[m[1]]) names.add(m[1]);
  if (!native && !names.size) return { native: false, suggestions: [] };
  const suggestions = [...names].map((from) => {
    const k = KNOWN[from];
    return { from, to: k.to, version: k.version, alias: k.alias, why: k.why, direct: from in deps, canApply: !!(from in deps && (k.alias || (!k.to && k.optional))) };
  });
  return { native, suggestions };
}

/** Applique un remplacement dans package.json : alias npm, ou retrait d'un module facultatif. */
function apply(dir, from) {
  const k = KNOWN[from];
  if (!k) throw Object.assign(new Error(`Pas de remplaçant connu pour ${from}`), { status: 400 });
  const file = path.join(dir, 'package.json');
  const pkg = readPkg(dir);
  if (!pkg) throw Object.assign(new Error('package.json introuvable'), { status: 400 });
  let done = false;
  for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    if (!pkg[sec] || !(from in pkg[sec])) continue;
    if (k.alias) pkg[sec][from] = `npm:${k.to}@${k.version}`;
    else if (!k.to && k.optional) delete pkg[sec][from];
    else throw Object.assign(new Error(`${from} → ${k.to} : API différente, à changer dans le code (${k.why})`), { status: 400 });
    done = true;
  }
  if (!done) throw Object.assign(new Error(`${from} n’est pas une dépendance directe du projet`), { status: 400 });
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
  // le lockfile référence l'ancien module : npm le refera
  fs.rmSync(path.join(dir, 'package-lock.json'), { force: true });
  return { from, to: k.alias ? `${k.to} (alias ${from})` : null, removed: !k.alias };
}

module.exports = { analyze, apply, KNOWN };
