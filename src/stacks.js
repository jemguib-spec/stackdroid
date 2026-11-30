'use strict';
// Stacks : plusieurs services lancés et gérés ensemble, à partir d'un fichier docker-compose.yml.
//
// Chaque service devient un conteneur StackDroid (une app comme les autres : logs, santé, terminal…)
// rangé dans la stack. Sur le téléphone, tous les conteneurs partagent le réseau du téléphone (proot,
// sans réseau virtuel) : le nom de chaque service (« db », « redis »…) est ajouté au /etc/hosts de tous
// les conteneurs de la stack et pointe sur 127.0.0.1, ce qui fait fonctionner « DB_HOST=db » sans rien
// changer. Démarrage dans l'ordre de depends_on : un service attend que ceux dont il dépend aient ouvert
// leur port (60 s au plus).
//
// Pris en charge : image, ports, environment (liste ou objet), volumes (nommés, ./dossier, /chemin),
// command, entrypoint, user, working_dir, depends_on, restart, hostname, container_name, extra_hosts,
// variables ${VAR}, ${VAR:-défaut}. Ignorés (avec un avertissement) : build, networks, healthcheck,
// deploy, cap_add, privileged…
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');
const { HOME } = require('./paths');
const log = require('./logger');
const bus = require('./events');

const FILE = path.join(HOME, 'stacks.json');
const STACKS_DIR = path.join(HOME, 'stacks');
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,40}$/;
const SERVICE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,40}$/;
const MASK = '••••••';
const IGNORED = ['networks', 'healthcheck', 'deploy', 'cap_add', 'cap_drop', 'privileged', 'logging', 'labels', 'ulimits', 'security_opt', 'devices', 'network_mode', 'stop_grace_period', 'tty', 'stdin_open', 'init', 'pid', 'ipc', 'shm_size', 'expose', 'profiles', 'platform', 'pull_policy', 'mem_limit', 'cpus', 'sysctls', 'tmpfs'];
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

/** ${VAR}, ${VAR:-défaut}, ${VAR-défaut}, ${VAR:?msg}, $VAR, $$ → valeur (missing reçoit les absentes). */
function interpolate(s, vars, missing) {
  return String(s).replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-?])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, name, colon, op, def, bare) => {
    if (m === '$$') return '$';
    const k = name || bare;
    const v = vars[k];
    const empty = v === undefined || (colon && v === '');
    if (!empty) return String(v);
    if (op === '-') return def;
    missing.add(k);
    return '';
  });
}
function walk(v, fn) {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return v.map((x) => walk(x, fn));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, fn)]));
  return v;
}
/** Commande en tableau → texte relu à l'identique par containers.splitArgs. */
function joinArgs(a) {
  if (!Array.isArray(a)) return a == null ? null : String(a);
  return a.map((x) => { const s = String(x); return s && !/[\s"'\\]/.test(s) ? s : `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`; }).join(' ');
}
function envOf(e, vars) {
  const out = {};
  if (Array.isArray(e)) {
    for (const x of e) {
      const s = String(x); const i = s.indexOf('=');
      if (i > 0) out[s.slice(0, i)] = s.slice(i + 1);
      else if (vars[s] !== undefined) out[s] = String(vars[s]);
    }
  } else if (e && typeof e === 'object') {
    for (const [k, v] of Object.entries(e)) out[k] = v == null ? (vars[k] !== undefined ? String(vars[k]) : '') : String(v);
  }
  return out;
}
/** « 8080:80 », « 127.0.0.1:8080:80/tcp », « 80 », { target, published } → { target, published } */
function portOf(p) {
  if (p && typeof p === 'object') return { target: Number(p.target) || null, published: Number(p.published) || null, udp: p.protocol === 'udp' };
  const s = String(p); const udp = /\/udp$/i.test(s);
  const parts = s.replace(/\/\w+$/, '').split(':');
  const target = Number(String(parts[parts.length - 1]).split('-')[0]);
  const published = parts.length > 1 ? Number(String(parts[parts.length - 2]).split('-')[0]) : null;
  return { target: target || null, published: published || null, udp };
}
function dependsOf(d) {
  if (Array.isArray(d)) return d.map(String);
  if (d && typeof d === 'object') return Object.keys(d);
  return [];
}

/** Ordre de démarrage (depends_on d'abord) ; erreur si cycle ou dépendance inconnue. */
function order(services) {
  const names = Object.keys(services); const out = []; const state = {};
  const visit = (n, trail) => {
    if (state[n] === 2) return;
    if (state[n] === 1) throw bad(`Dépendances circulaires : ${[...trail, n].join(' → ')}`);
    state[n] = 1;
    for (const d of services[n].dependsOn) {
      if (!services[d]) throw bad(`« ${n} » dépend de « ${d} », qui n'est pas dans le fichier`);
      visit(d, [...trail, n]);
    }
    state[n] = 2; out.push(n);
  };
  for (const n of names) visit(n, []);
  return out;
}

/**
 * Lit un docker-compose.yml. vars : variables (${VAR}). Renvoie { services: {nom: plan}, order, warnings,
 * missing: [variables absentes], volumes: [volumes nommés partagés] } sans rien créer.
 */
function parse(text, { vars = {}, name = 'stack', dir = null } = {}) {
  let doc;
  try { doc = YAML.parse(String(text || '')); } catch (e) { throw bad(`Fichier docker-compose illisible : ${e.message.split('\n')[0]}`); }
  if (!doc || typeof doc !== 'object' || !doc.services || typeof doc.services !== 'object') throw bad('Aucun service trouvé (clé « services: » attendue)');
  const missing = new Set(); const warnings = [];
  doc = walk(doc, (s) => interpolate(s, vars, missing));
  const root = dir || path.join(STACKS_DIR, name);
  // un volume nommé utilisé par plusieurs services est partagé : dossier de la stack ; sinon il reste
  // dans le conteneur (sauvegardé avec lui)
  const useCount = {};
  for (const svc of Object.values(doc.services)) {
    for (const v of (svc && svc.volumes) || []) {
      const src = typeof v === 'object' ? v.source : String(v).split(':')[0];
      if (src && !/^[./~]/.test(src) && String(v).includes(':')) useCount[src] = (useCount[src] || 0) + 1;
    }
  }
  const services = {}; const allNames = [];
  for (const [svcName, raw] of Object.entries(doc.services)) {
    if (!SERVICE_RE.test(svcName)) throw bad(`Nom de service invalide : ${svcName}`);
    const s = raw || {};
    const ignored = Object.keys(s).filter((k) => IGNORED.includes(k));
    if (ignored.length) warnings.push(`${svcName} : ${ignored.join(', ')} ignoré(s) sur le téléphone`);
    // build: construit sur le téléphone quand le code est là (stack créée depuis un dépôt Git)
    let build = null;
    if (s.build) {
      const b = typeof s.build === 'string' ? { context: s.build } : s.build;
      const ctx = path.resolve(root, String(b.context || '.'));
      const inside = ctx === root || ctx.startsWith(root + path.sep);
      if (dir && inside && fs.existsSync(ctx)) {
        if (b.dockerfile_inline) throw bad(`« ${svcName} » : dockerfile_inline non pris en charge (mettez-le dans un fichier Dockerfile)`);
        const rel = (p) => path.relative(root, p).split(path.sep).join('/') || '.';
        build = { dir: root, context: rel(ctx), dockerfile: rel(path.resolve(ctx, String(b.dockerfile || 'Dockerfile'))), target: b.target || null, args: envOf(b.args, vars) };
      } else if (!s.image) {
        throw bad(dir ? `« ${svcName} » : dossier de build ${b.context || '.'} introuvable dans le dépôt`
          : `« ${svcName} » doit être construit (build:) : créez la stack depuis son dépôt Git (le Dockerfile est alors construit sur le téléphone), ou indiquez une image publiée avec « image: »`);
      } else warnings.push(`${svcName} : build ignoré, l'image ${s.image} est téléchargée`);
    }
    if (!s.image && !build) throw bad(`« ${svcName} » n'a pas d'image`);
    if (s.env_file) warnings.push(`${svcName} : env_file non lu (collez ces variables dans « environment » ou dans les variables de la stack)`);
    const ports = (s.ports || []).map(portOf).filter((p) => p.target && !p.udp);
    if ((s.ports || []).map(portOf).some((p) => p.udp)) warnings.push(`${svcName} : ports UDP non relayés`);
    for (const p of ports) if (p.published && p.published !== p.target) warnings.push(`${svcName} : le port ${p.published} publié n'existe pas sur le téléphone (réseau partagé) : le service écoute directement sur ${p.target}${p.target < 1024 ? ` (${p.target + 2000} sur Android)` : ''}`);
    const volumes = [];
    for (const v of s.volumes || []) {
      let src; let dst;
      if (typeof v === 'object') { src = v.source || null; dst = v.target; } else {
        const parts = String(v).split(':');
        if (parts.length === 1) dst = parts[0]; else { src = parts[0]; dst = parts[1]; }
      }
      if (!dst || !String(dst).startsWith('/')) { warnings.push(`${svcName} : volume ignoré (${typeof v === 'object' ? JSON.stringify(v) : v})`); continue; }
      if (!src) volumes.push(dst);
      else if (/^\.{1,2}(\/|$)/.test(src)) volumes.push(`${path.resolve(root, src)}:${dst}`);
      else if (src.startsWith('/')) volumes.push(`${src}:${dst}`);
      else if (src.startsWith('~')) warnings.push(`${svcName} : volume ${src} ignoré (dossier personnel)`);
      else if (useCount[src] > 1) volumes.push(`${path.join(root, 'volumes', src.replace(/[^\w.-]/g, '_'))}:${dst}`);
      else volumes.push(dst);
    }
    const aliases = [svcName, s.hostname, s.container_name].filter((x) => x && /^[\w.-]+$/.test(x));
    allNames.push(...aliases);
    const hosts = [];
    for (const h of Array.isArray(s.extra_hosts) ? s.extra_hosts : Object.entries(s.extra_hosts || {}).map(([k, v]) => `${k}:${v}`)) {
      const m = String(h).match(/^([\w.-]+)[:=]([\w.:-]+)$/); if (m) hosts.push(`${m[2] === 'host-gateway' ? '127.0.0.1' : m[2]} ${m[1]}`);
    }
    services[svcName] = {
      service: svcName, image: s.image ? String(s.image) : null, build, port: ports[0] ? ports[0].target : null, ports: ports.map((p) => p.target),
      env: envOf(s.environment, vars), volumes, cmd: joinArgs(s.command), entrypoint: joinArgs(s.entrypoint),
      user: s.user != null ? String(s.user) : null, workdir: s.working_dir || null, dependsOn: dependsOf(s.depends_on),
      autorestart: !(s.restart === 'no' || s.restart === false), hosts,
    };
  }
  for (const svc of Object.values(services)) svc.aliases = [...new Set(allNames)];
  // deux services sur le même port : impossible sans réseau virtuel
  const seen = {};
  for (const svc of Object.values(services)) for (const p of svc.ports) {
    if (seen[p]) warnings.push(`${seen[p]} et ${svc.service} utilisent tous deux le port ${p} : un seul pourra l'ouvrir (réglez l'un d'eux sur un autre port)`);
    else seen[p] = svc.service;
  }
  return { services, order: order(services), warnings, missing: [...missing].filter((k) => vars[k] === undefined), volumes: Object.keys(useCount).filter((k) => useCount[k] > 1) };
}

const appName = (stack, svc) => `${stack}-${svc}`.slice(0, 64);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Stacks {
  constructor(manager) {
    this.manager = manager;
    this.stacks = {};
    try { this.stacks = JSON.parse(fs.readFileSync(FILE, 'utf8')).stacks || {}; } catch (_) { /* aucune */ }
    this.busy = {};
  }
  save() { fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify({ stacks: this.stacks }, null, 2), { mode: 0o600 }); }
  get(name) {
    const s = this.stacks[name];
    if (!s) throw Object.assign(new Error(`Stack inconnue : ${name}`), { status: 404 });
    return s;
  }

  view(name) {
    const s = this.get(name); const m = this.manager;
    const services = s.order.map((svc) => {
      const app = appName(name, svc);
      if (!m.apps[app]) return { service: svc, app, missing: true };
      const v = m.view(app);
      return { service: svc, app, status: v.busy ? 'busy' : v.installError ? 'failed' : v.status, busy: v.busy || null, image: v.container ? v.container.ref : null, ports: v.ports, error: v.installError || null, stats: v.stats };
    });
    const running = services.filter((x) => x.status === 'running').length;
    return {
      name, createdAt: s.createdAt, services, running, total: services.length, state: this.busy[name] || s.state || 'ready', error: s.error || null,
      warnings: s.warnings || [], git: s.git ? { repo: s.git.repo, branch: s.git.branch, file: s.git.file, commit: s.git.commit } : null, variables: Object.fromEntries(Object.keys(s.variables || {}).map((k) => [k, MASK])), compose: s.compose, catalog: s.catalog || null,
    };
  }
  list() { return Object.keys(this.stacks).sort().map((n) => this.view(n)); }
  /** Stack d'une app (ou null). */
  of(app) { const a = this.manager.apps[app]; return a && a.stack && this.stacks[a.stack] ? a.stack : null; }

  /**
   * Nouvelle stack : { name, compose, variables, start }. Création des conteneurs en arrière-plan.
   * repo (+ branch, file) : le dépôt Git est cloné dans stacks/<nom>/src, son fichier compose est lu et
   * les services « build: » sont construits sur le téléphone à partir de leur Dockerfile.
   */
  async create({ name, compose, variables = {}, start = true, catalog = null, repo = null, branch = null, file = null } = {}) {
    if (!NAME_RE.test(name || '')) throw bad('Nom de stack invalide (lettres, chiffres, . _ -, 41 caractères au plus)');
    if (this.stacks[name]) throw Object.assign(new Error(`La stack « ${name} » existe déjà`), { status: 409 });
    const vars = Object.fromEntries(Object.entries(variables || {}).map(([k, v]) => [k, String(v)]));
    const dir = path.join(STACKS_DIR, name);
    let composeDir = null; let git = null;
    if (repo) {
      const gitm = require('./git');
      const url = gitm.normalizeUrl(repo);
      const src = path.join(dir, 'src');
      fs.rmSync(src, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      log.info('stacks', `Stack « ${name} » : git clone ${url}${branch ? ` (branche ${branch})` : ''}`);
      await gitm.clone(url, src, branch || undefined);
      const { detect, listFiles } = require('./dockerfile');
      const rel = file ? path.posix.normalize(String(file)).replace(/^\/+/, '') : detect(listFiles(src)).composes[0];
      if (!rel || rel.startsWith('..') || !fs.existsSync(path.join(src, rel))) {
        fs.rmSync(src, { recursive: true, force: true });
        throw bad(file ? `Fichier ${file} absent du dépôt` : 'Aucun fichier docker-compose.yml / compose.yaml dans ce dépôt');
      }
      compose = fs.readFileSync(path.join(src, rel), 'utf8');
      composeDir = path.dirname(path.join(src, rel));
      git = { repo: url, branch: branch || await gitm.currentBranch(src), file: rel, commit: await gitm.head(src) };
    }
    let plan;
    try {
      plan = parse(compose, { vars, name, dir: composeDir });
      if (plan.missing.length) throw bad(`Variable(s) à renseigner : ${plan.missing.join(', ')}`);
      for (const svc of plan.order) {
        const app = appName(name, svc);
        if (this.manager.apps[app]) throw Object.assign(new Error(`Une app « ${app} » existe déjà : choisissez un autre nom de stack`), { status: 409 });
      }
    } catch (e) {
      if (git) fs.rmSync(path.join(dir, 'src'), { recursive: true, force: true });
      throw e;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), String(compose));
    this.stacks[name] = { name, compose: String(compose), variables: vars, order: plan.order, createdAt: new Date().toISOString(), state: 'creating', warnings: plan.warnings, ...(catalog ? { catalog } : {}), ...(git ? { git, dir: composeDir } : {}) };
    this.save();
    log.info('stacks', `Stack « ${name} » : ${plan.order.length} service(s) (${plan.order.join(', ')})`);
    bus.changed('*');
    // téléchargement des images et création des conteneurs : en arrière-plan (peut prendre des minutes)
    this.creating = (async () => {
      const st = this.stacks[name];
      try {
        for (const svc of plan.order) {
          const p = plan.services[svc];
          this.busy[name] = `création de ${svc}`; bus.changed('*');
          await this.manager.add({
            name: appName(name, svc), ...(p.build ? { containerBuild: p.build } : { image: p.image }), port: p.port, env: p.env, volumes: p.volumes, cmd: p.cmd, entrypoint: p.entrypoint, user: p.user,
            autostart: true, autorestart: p.autorestart, start: false, stack: name, service: svc, aliases: p.aliases, hosts: p.hosts, workdir: p.workdir,
          });
        }
        delete this.busy[name];
        st.state = 'ready'; delete st.error; this.save();
        if (start) await this.start(name);
      } catch (e) {
        delete this.busy[name];
        st.state = 'error'; st.error = e.message; this.save();
        log.error('stacks', `Stack « ${name} » : ${e.message}`);
      }
      bus.changed('*');
    })();
    return this.view(name);
  }

  /** Démarre les services dans l'ordre ; chacun attend que ses dépendances aient ouvert un port. */
  async start(name) {
    const s = this.get(name); const m = this.manager;
    this.busy[name] = 'démarrage'; bus.changed('*');
    try {
      for (const svc of s.order) {
        const app = appName(name, svc);
        if (!m.apps[app]) continue;
        const deps = (parse(s.compose, { vars: s.variables, name, dir: s.dir || null }).services[svc] || { dependsOn: [] }).dependsOn;
        for (const d of deps) await this.waitReady(appName(name, d));
        this.busy[name] = `démarrage de ${svc}`; bus.changed('*');
        await m.start(app).catch((e) => m.sys(app, `Démarrage échoué : ${e.message}`));
      }
    } finally { delete this.busy[name]; bus.changed('*'); }
    return this.view(name);
  }
  /** Un service est prêt quand il a ouvert un port (ou au bout de 60 s, ou s'il n'en déclare aucun). */
  async waitReady(app, timeout = Number(process.env.DROIDNODE_STACK_WAIT_MS) || 60000) {
    const m = this.manager; const a = m.apps[app]; if (!a) return;
    const declared = a.container ? require('./containers').ports(a).length : 0;
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const rt = m.rt[app];
      if (!rt || !rt.child) return; // arrêté ou planté : inutile d'attendre
      if (m.ports(app).length || (!declared && Date.now() - t0 > 3000)) return;
      await sleep(500);
    }
  }
  async stop(name) {
    const s = this.get(name);
    this.busy[name] = 'arrêt'; bus.changed('*');
    try { for (const svc of [...s.order].reverse()) { const app = appName(name, svc); if (this.manager.apps[app]) await this.manager.stop(app).catch(() => {}); } }
    finally { delete this.busy[name]; bus.changed('*'); }
    return this.view(name);
  }
  async restart(name) { await this.stop(name); return this.start(name); }
  /**
   * Met à jour les images de tous les services (conteneurs recréés, volumes gardés). Stack créée depuis
   * Git : git pull d'abord, et les services construits sont reconstruits s'il y a un nouveau commit.
   */
  async update(name) {
    const s = this.get(name); const out = {};
    let changed = false;
    if (s.git) {
      const gitm = require('./git');
      const src = path.join(STACKS_DIR, name, 'src');
      try {
        await gitm.pull(src);
        const head = await gitm.head(src);
        changed = head !== s.git.commit;
        if (changed) { log.info('stacks', `Stack « ${name} » : nouveau commit ${head.slice(0, 7)}`); s.git.commit = head; this.save(); }
      } catch (e) { out._git = { error: e.message }; }
    }
    for (const svc of s.order) {
      const app = appName(name, svc);
      const a = this.manager.apps[app];
      if (!a) continue;
      const built = a.container && a.container.build;
      try { out[svc] = built && !changed ? { updated: false } : await this.manager.updateContainer(app, { force: !!built }); } catch (e) { out[svc] = { error: e.message }; }
    }
    return out;
  }
  /** Supprime la stack et ses conteneurs (files : leurs données aussi). remove(app, files) fourni par le démon. */
  async remove(name, { files = false, removeApp } = {}) {
    const s = this.get(name);
    for (const svc of [...s.order].reverse()) {
      const app = appName(name, svc);
      if (this.manager.apps[app]) await (removeApp ? removeApp(app, files) : this.manager.remove(app, files));
    }
    delete this.stacks[name]; delete this.busy[name];
    this.save();
    if (files) fs.rmSync(path.join(STACKS_DIR, name), { recursive: true, force: true });
    log.info('stacks', `Stack « ${name} » supprimée${files ? ' avec ses données' : ''}`);
    bus.changed('*');
    return { ok: true };
  }
  async boot() {
    // une création interrompue (démon arrêté pendant un téléchargement) est signalée, pas relancée
    for (const s of Object.values(this.stacks)) if (s.state === 'creating') { s.state = 'error'; s.error = 'Création interrompue : supprimez la stack et recommencez'; }
    this.save();
  }
}

module.exports = { Stacks, parse, interpolate, joinArgs, portOf, appName, STACKS_DIR };
