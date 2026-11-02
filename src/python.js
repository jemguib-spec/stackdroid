'use strict';
// Python sans conteneur : l'interpréteur compilé pour Android par Termux est livré dans l'APK
// (voir scripts/termux-python.py), avec pip. Une app Python est traitée comme une app Node.js :
// Git, archive, dossier ou modèle → environnement virtuel (.venv) + pip install → lancement
// supervisé, ports relevés par src/python/sitecustomize.py (comme preload.js pour Node.js).
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK_DIR = path.join(__dirname, 'python');
const VENV = '.venv';
const PROJECT_FILES = ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py'];
const ENTRY_FILES = ['app.py', 'main.py', 'server.py', 'bot.py', 'run.py', 'wsgi.py', 'asgi.py', '__main__.py'];
// pilotes PostgreSQL Python : base de l'app créée d'office, comme pour pg/Prisma en Node.js
const PG_RE = /^\s*(psycopg2?(-binary)?|psycopg\[|asyncpg|pg8000|databases\[postgresql)/im;

let cached;
/** Interpréteur Python : celui de l'APK (DROIDNODE_PYTHON), sinon python3 du système. */
function python() {
  if (cached !== undefined) return cached;
  cached = null;
  const cands = [process.env.DROIDNODE_PYTHON, 'python3', 'python'].filter(Boolean);
  for (const c of cands) {
    const r = spawnSync(c, ['-c', 'import sys,venv;print(sys.version.split()[0])'], { encoding: 'utf8', timeout: 15000 });
    if (r.status === 0) { cached = { bin: c, version: r.stdout.trim() }; break; }
  }
  return cached;
}
const available = () => !!python();

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return ''; } };

/** Projet Python ? (pas de package.json, et un fichier de dépendances ou un .py à la racine) */
function isProject(dir) {
  if (!dir || !fs.existsSync(dir) || fs.existsSync(path.join(dir, 'package.json'))) return false;
  if (PROJECT_FILES.some((f) => fs.existsSync(path.join(dir, f)))) return true;
  try { return fs.readdirSync(dir).some((f) => f.endsWith('.py')); } catch (_) { return false; }
}

/** Dépendances déclarées (texte brut de requirements.txt + pyproject.toml), pour la détection. */
function deps(dir) { return `${read(path.join(dir, 'requirements.txt'))}\n${read(path.join(dir, 'pyproject.toml'))}\n${read(path.join(dir, 'Pipfile'))}`; }

/**
 * Commande de lancement, comme on le ferait à la main :
 * Procfile (web:), Django (manage.py), FastAPI (uvicorn), Flask, sinon le fichier principal.
 */
function detectScript(dir) {
  const proc = read(path.join(dir, 'Procfile')).match(/^web:\s*(.+)$/m);
  if (proc) return proc[1].trim();
  if (fs.existsSync(path.join(dir, 'manage.py'))) return 'python3 manage.py runserver 0.0.0.0:${PORT:-8000} --noreload';
  const d = deps(dir).toLowerCase();
  const entry = ENTRY_FILES.find((f) => fs.existsSync(path.join(dir, f)));
  const src = entry ? read(path.join(dir, entry)) : '';
  const mod = entry ? entry.replace(/\.py$/, '') : 'main';
  // le fichier lance lui-même son serveur : on le lance tel quel
  if (entry && /if\s+__name__\s*==\s*['"]__main__['"]/.test(src)) return `python3 ${entry}`;
  if (/\bfastapi\b/.test(d) || /FastAPI\(/.test(src)) return `python3 -m uvicorn ${mod}:app --host 0.0.0.0 --port \${PORT:-8000}`;
  if (/\bflask\b/.test(d) || /Flask\(/.test(src)) return `python3 -m flask --app ${mod} run --host 0.0.0.0 --port \${PORT:-5000}`;
  if (entry) return `python3 ${entry}`;
  if (fs.existsSync(path.join(dir, 'pyproject.toml'))) return 'python3 -m ' + path.basename(dir).replace(/[^\w]/g, '_');
  return 'python3 main.py';
}

/** Environnement virtuel + dépendances (pip). Retourne la commande shell, ou null si rien à faire. */
function installCommand(dir) {
  const py = python();
  const base = py ? py.bin : 'python3';
  const steps = [];
  // sans ensurepip (certaines versions empaquetées) : environnement qui réutilise le pip de l'interpréteur
  if (!fs.existsSync(path.join(dir, VENV, 'bin', 'python'))) steps.push(`(${base} -m venv ${VENV} || ${base} -m venv --without-pip --system-site-packages ${VENV})`);
  const pip = `${VENV}/bin/python -m pip install --disable-pip-version-check --no-input`;
  if (fs.existsSync(path.join(dir, 'requirements.txt'))) steps.push(`${pip} -r requirements.txt`);
  else if (fs.existsSync(path.join(dir, 'pyproject.toml')) || fs.existsSync(path.join(dir, 'setup.py'))) steps.push(`${pip} .`);
  return steps.length ? steps.join(' && ') : null;
}

/** Dépendances à installer avant le premier lancement ? */
function needsInstall(dir) {
  const hasDeps = ['requirements.txt', 'pyproject.toml', 'setup.py'].some((f) => fs.existsSync(path.join(dir, f)));
  return hasDeps && !fs.existsSync(path.join(dir, VENV, 'bin', 'python'));
}

/** Variables d'une app Python : son environnement virtuel, sorties immédiates, relevé des ports. */
function env(dir, base = {}) {
  const out = { PYTHONUNBUFFERED: '1', PYTHONPATH: [HOOK_DIR, base.PYTHONPATH].filter(Boolean).join(':') };
  const venv = path.join(dir, VENV);
  if (fs.existsSync(path.join(venv, 'bin'))) {
    out.VIRTUAL_ENV = venv;
    out.PATH = `${path.join(venv, 'bin')}:${base.PATH || process.env.PATH || ''}`;
  }
  return out;
}

const wantsPostgres = (dir) => PG_RE.test(deps(dir));

module.exports = { python, available, isProject, detectScript, installCommand, needsInstall, env, wantsPostgres, HOOK_DIR, VENV };
