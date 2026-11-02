'use strict';
// Langages installables à la demande (paquets Termux, voir termux_install.py) et détection des
// projets correspondants : une app Rust, Go, PHP, Ruby ou Java est traitée comme une app Node.js
// (Git, dossier, archive → dépendances → build → lancement supervisé), sans conteneur.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { HOME } = require('./paths');
const log = require('./logger');

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return ''; } };
const has = (dir, f) => fs.existsSync(path.join(dir, f));

/** Dossier où sont installés les paquets (files/ de l'app Android ; DROIDNODE_PREFIX ailleurs). */
function prefix() {
  if (process.env.DROIDNODE_PREFIX) return process.env.DROIDNODE_PREFIX;
  if (process.env.DROIDNODE_PG_BIN) return path.dirname(process.env.DROIDNODE_PG_BIN);
  return null;
}
const STATE = () => path.join(HOME, 'toolchains.json');
const TERMUX_ARCH = { arm64: 'aarch64', arm: 'arm', x64: 'x86_64', ia32: 'i686' };

/** Nom du binaire d'un projet Cargo ([package] name ou premier [[bin]]). */
function cargoBin(dir) {
  const t = read(path.join(dir, 'Cargo.toml'));
  const bin = t.match(/\[\[bin\]\][^[]*?name\s*=\s*"([^"]+)"/);
  if (bin) return bin[1];
  const pkg = t.match(/\[package\][^[]*?name\s*=\s*"([^"]+)"/);
  return pkg ? pkg[1] : path.basename(dir);
}

const LANGS = {
  rust: {
    // libunwind (édition de liens de la bibliothèque standard Rust sur Android) : selon les versions de
    // Termux, dans ndk-sysroot, libcompiler-rt ou libunwind ; trouvée et passée au linker par envFor()
    label: 'Rust', packages: ['rust', '?ndk-sysroot', '?libcompiler-rt', '?libunwind'], bin: 'cargo', version: ['rustc', '--version'],
    detect: (d) => has(d, 'Cargo.toml'),
    install: () => 'cargo fetch',
    build: () => 'cargo build --release',
    script: (d) => `./target/release/${cargoBin(d)}`,
    built: (d) => has(d, `target/release/${cargoBin(d)}`),
    env: (h) => ({ CARGO_HOME: path.join(h, '.cargo'), CARGO_TERM_COLOR: 'never' }),
  },
  go: {
    label: 'Go', packages: ['golang'], bin: 'go', version: ['go', 'version'],
    detect: (d) => has(d, 'go.mod'),
    install: () => 'go mod download',
    build: () => 'go build -o .droidnode-app .',
    script: () => './.droidnode-app',
    built: (d) => has(d, '.droidnode-app'),
    env: (h) => ({ GOPATH: path.join(h, 'go'), GOCACHE: path.join(h, '.cache', 'go-build'), GOFLAGS: '-buildvcs=false', CGO_ENABLED: '1' }),
  },
  php: {
    label: 'PHP', packages: ['php', 'composer'], bin: 'php', version: ['php', '--version'],
    detect: (d) => has(d, 'composer.json') || has(d, 'index.php') || has(d, 'public/index.php') || has(d, 'artisan'),
    install: (d) => (has(d, 'composer.json') ? 'composer install --no-interaction --no-progress' : null),
    build: () => '',
    script: (d) => (has(d, 'artisan') ? 'php artisan serve --host=0.0.0.0 --port=${PORT:-8000}'
      : `php -S 0.0.0.0:\${PORT:-8000} -t ${has(d, 'public/index.php') ? 'public' : '.'}`),
    built: () => true,
    env: (h) => ({ COMPOSER_HOME: path.join(h, '.composer') }),
  },
  ruby: {
    label: 'Ruby', packages: ['ruby'], bin: 'ruby', version: ['ruby', '--version'],
    detect: (d) => has(d, 'Gemfile') || has(d, 'config.ru'),
    install: (d) => (has(d, 'Gemfile') ? 'bundle config set --local path vendor/bundle && bundle install' : null),
    build: () => '',
    script: (d) => (has(d, 'bin/rails') ? 'bin/rails server -b 0.0.0.0 -p ${PORT:-3000}'
      : has(d, 'config.ru') ? `${has(d, 'Gemfile') ? 'bundle exec ' : ''}rackup -o 0.0.0.0 -p \${PORT:-9292}`
        : `ruby ${['app.rb', 'main.rb', 'server.rb'].find((f) => has(d, f)) || 'app.rb'}`),
    built: () => true,
    env: (h) => ({ GEM_HOME: path.join(h, '.gem') }),
  },
  java: {
    label: 'Java', packages: ['openjdk-21', 'maven'], bin: 'java', version: ['java', '-version'],
    detect: (d) => has(d, 'pom.xml'),
    install: () => null,
    build: () => 'mvn -q -B -DskipTests package',
    script: () => 'java -jar $(ls target/*.jar | grep -v -e original -e sources | head -1)',
    built: (d) => { try { return fs.readdirSync(path.join(d, 'target')).some((f) => f.endsWith('.jar')); } catch (_) { return false; } },
    env: (h) => ({ MAVEN_OPTS: `-Dmaven.repo.local=${path.join(h, '.m2', 'repository')}` }),
  },
  c: {
    label: 'C / C++', packages: ['clang', 'make', 'cmake', 'pkg-config'], bin: 'clang', version: ['clang', '--version'],
    detect: () => false, // outils pour les autres langages (crates natives, extensions…) et le Terminal
  },
};

/** Langage d'un projet (null : Node.js ou Python, gérés ailleurs). */
function detect(dir) {
  if (!dir || !fs.existsSync(dir) || has(dir, 'package.json')) return null;
  return Object.keys(LANGS).find((k) => LANGS[k].detect(dir)) || null;
}

function binPath(name) {
  const p = prefix();
  if (p && fs.existsSync(path.join(p, 'bin', name))) return path.join(p, 'bin', name);
  const r = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}
const installed = (id) => !!(LANGS[id] && binPath(LANGS[id].bin));

const versionCache = {};
function version(id) {
  const l = LANGS[id];
  if (!installed(id)) return null;
  if (versionCache[id]) return versionCache[id];
  const r = spawnSync(l.version[0], l.version.slice(1), { encoding: 'utf8', timeout: 20000, env: { ...process.env, ...envFor(id) } });
  const out = `${r.stdout || ''}${r.stderr || ''}`.split('\n').find((x) => /\d+\.\d+/.test(x));
  versionCache[id] = out ? out.trim().slice(0, 80) : 'installé';
  return versionCache[id];
}

const toolHome = () => path.join(HOME, 'toolchains');
/** Dossiers (sous le préfixe) contenant un fichier de ce nom : recherche bornée, mise en cache. */
const findCache = {};
function findDirs(names, maxDepth = 7) {
  const key = names.join(',');
  if (findCache[key]) return findCache[key];
  const root = prefix(); const out = new Set();
  if (!root) return [];
  const walk = (dir, depth) => {
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (names.includes(e.name)) out.add(dir);
      else if (e.isDirectory() && depth < maxDepth) walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(path.join(root, 'lib'), 0);
  return (findCache[key] = [...out]);
}

function envFor(id) {
  const l = LANGS[id]; if (!l || !l.env) return {};
  const env = l.env(toolHome());
  if (id === 'rust' && prefix()) {
    // -lunwind : dossier(s) où Termux a mis libunwind (selon l'architecture et la version de clang)
    const arch = { arm64: 'aarch64', arm: 'arm', x64: 'x86_64' }[process.arch] || '';
    const dirs = findDirs(['libunwind.a', 'libunwind.so']).sort((a, b) => (b.includes(arch) ? 1 : 0) - (a.includes(arch) ? 1 : 0));
    if (dirs.length) env.RUSTFLAGS = [process.env.RUSTFLAGS, ...dirs.map((d) => `-L ${d}`)].filter(Boolean).join(' ');
  }
  return env;
}

function list() {
  return Object.entries(LANGS).map(([id, l]) => ({
    id, label: l.label, packages: l.packages, installed: installed(id), version: version(id),
    installable: !!prefix(), job: currentJob(id),
  }));
}

// ---------- installation (tâche suivie par l'interface) ----------
const jobs = {};
function currentJob(id) {
  const j = Object.values(jobs).find((x) => x.lang === id && !x.done);
  return j ? j.id : null;
}

function install(id) {
  const l = LANGS[id];
  if (!l) throw Object.assign(new Error(`Langage inconnu : ${id}`), { status: 404 });
  const running = currentJob(id);
  if (running) return jobs[running];
  const pre = prefix();
  if (!pre) throw Object.assign(new Error('Installation de langages disponible dans l\'app Android seulement'), { status: 501 });
  const py = process.env.DROIDNODE_PYTHON || 'python3';
  const arch = TERMUX_ARCH[process.arch] || process.arch;
  const job = { id: crypto.randomBytes(6).toString('hex'), lang: id, out: '', done: false, code: null, startedAt: Date.now() };
  job.promise = new Promise((resolve) => {
    const p = spawn(py, [path.join(__dirname, 'termux_install.py'), '--prefix', pre, '--arch', arch, '--state', STATE(), ...l.packages],
      { env: { ...process.env, PYTHONUNBUFFERED: '1' } });
    const add = (d) => { job.out += d.toString(); if (job.out.length > 200000) job.out = job.out.slice(-200000); };
    p.stdout.on('data', add); p.stderr.on('data', add);
    p.on('error', (e) => add(`\n${e.message}\n`));
    p.on('close', (code) => {
      job.done = true; job.code = code; delete versionCache[id]; for (const k of Object.keys(findCache)) delete findCache[k];
      if (code === 0 && installed(id)) log.info('langages', `${l.label} installé : ${version(id)}`);
      else log.error('langages', `Installation de ${l.label} échouée (code ${code})`);
      setTimeout(() => { delete jobs[job.id]; }, 30 * 60_000).unref();
      resolve(job);
    });
  });
  jobs[job.id] = job;
  log.info('langages', `Installation de ${l.label} (${l.packages.join(', ')})`);
  return job;
}

function jobOutput(jobId, from = 0) {
  const j = jobs[jobId];
  if (!j) throw Object.assign(new Error('Installation inconnue ou expirée'), { status: 404 });
  return { id: j.id, lang: j.lang, out: j.out.slice(Number(from) || 0), next: j.out.length, done: j.done, code: j.code };
}

/** Installe le langage s'il manque (sortie relayée dans les logs de l'app) ; lève une erreur si échec. */
async function ensure(id, onOut) {
  if (installed(id)) return;
  const l = LANGS[id];
  onOut && onOut(`${l.label} n'est pas encore installé : téléchargement (une seule fois)…`);
  const job = install(id);
  let sent = 0;
  const t = setInterval(() => { if (onOut && job.out.length > sent) { onOut(job.out.slice(sent).trimEnd()); sent = job.out.length; } }, 1000);
  await job.promise; clearInterval(t);
  if (onOut && job.out.length > sent) onOut(job.out.slice(sent).trimEnd());
  if (job.code !== 0 || !installed(id)) throw new Error(`Installation de ${l.label} échouée : ${job.out.trim().split('\n').slice(-2).join(' ')}`);
}

/** Pilote PostgreSQL dans les dépendances (base de l'app créée d'office, comme en Node.js / Python). */
function wantsPostgres(dir) {
  const txt = ['Cargo.toml', 'go.mod', 'composer.json', 'Gemfile', 'pom.xml'].map((f) => read(path.join(dir, f))).join('\n');
  return /\b(tokio-postgres|postgres\s*=|sqlx[^\n]*postgres|diesel[^\n]*postgres|jackc\/pgx|lib\/pq|pdo[_-]pgsql|gem\s+['"]pg['"]|org\.postgresql)/i.test(txt);
}

module.exports = { wantsPostgres, LANGS, detect, list, install, jobOutput, ensure, installed, envFor, prefix, cargoBin, binPath };
