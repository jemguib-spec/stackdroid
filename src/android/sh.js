'use strict';
// « dnsh » : shell utilisé par StackDroid et npm dans l'app Android.
//
// Android interdit d'exécuter des fichiers stockés dans les données de l'app (règle W^X) :
// node_modules/.bin/nodemon, next, vite… ne peuvent donc pas être lancés directement.
// dnsh définit pour chacun une fonction shell qui l'exécute via node, puis passe la commande
// à /system/bin/sh. Appelé comme `dnsh -c "<commande>"` (même interface que sh).
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SH = fs.existsSync('/system/bin/sh') ? '/system/bin/sh' : '/bin/sh';
const args = process.argv.slice(2);
const i = args.indexOf('-c');
if (i === -1) {
  // pas de -c : on passe la main tel quel
  process.exit(spawnSync(SH, args, { stdio: 'inherit' }).status ?? 1);
}
const command = args[i + 1] || '';

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const defs = [];
const seen = new Set();
// tous les node_modules/.bin du dossier courant jusqu'à la racine (le plus proche gagne)
for (let dir = process.cwd(); ; dir = path.dirname(dir)) {
  const bin = path.join(dir, 'node_modules', '.bin');
  let entries = [];
  try { entries = fs.readdirSync(bin); } catch (_) { /* aucun */ }
  for (const name of entries) {
    if (seen.has(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    let target;
    try { target = fs.realpathSync(path.join(bin, name)); } catch (_) { continue; }
    let head = '';
    try { const fd = fs.openSync(target, 'r'); const b = Buffer.alloc(128); fs.readSync(fd, b, 0, 128, 0); fs.closeSync(fd); head = b.toString(); } catch (_) { continue; }
    seen.add(name);
    // script JS (shebang node ou sans shebang) → node ; script shell → sh
    defs.push(head.startsWith('#!') && !/node/.test(head.split('\n')[0])
      ? `${name}() { ${SH} ${quote(target)} "$@"; }`
      : `${name}() { node ${quote(target)} "$@"; }`);
  }
  if (path.dirname(dir) === dir) break;
}

const r = spawnSync(SH, ['-c', `${defs.join('\n')}\n${command}`], { stdio: 'inherit', env: process.env });
if (r.signal) process.kill(process.pid, r.signal);
process.exit(r.status ?? 1);
