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
const { HOME, APPS_DIR, writeJson } = require('./paths');
const log = require('./logger');
const bus = require('./events');
const containers = require('./containers');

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
  // où vit un volume nommé : partagé dans la stack (via), ou dans le conteneur qui l'utilise (via null)
  const sharedDir = (src) => path.join(root, 'volumes', src.replace(/[^\w.-]/g, '_'));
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
    const volumes = []; const named = [];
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
      else if (useCount[src] > 1) { volumes.push(`${sharedDir(src)}:${dst}`); named.push({ src, dst, via: sharedDir(src) }); }
      else { volumes.push(dst); named.push({ src, dst, via: null }); }
    }
    const aliases = [svcName, s.hostname, s.container_name].filter((x) => x && /^[\w.-]+$/.test(x));
    allNames.push(...aliases);
    const hosts = [];
    for (const h of Array.isArray(s.extra_hosts) ? s.extra_hosts : Object.entries(s.extra_hosts || {}).map(([k, v]) => `${k}:${v}`)) {
      const m = String(h).match(/^([\w.-]+)[:=]([\w.:-]+)$/); if (m) hosts.push(`${m[2] === 'host-gateway' ? '127.0.0.1' : m[2]} ${m[1]}`);
    }
    services[svcName] = {
      service: svcName, image: s.image ? String(s.image) : null, build, port: ports[0] ? ports[0].target : null, ports: ports.map((p) => p.target),
      env: envOf(s.environment, vars), volumes, named, cmd: joinArgs(s.command), entrypoint: joinArgs(s.entrypoint),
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
// champs d'un service dont un changement demande de le modifier (les noms des voisins s'appliquent à chaud)
const FIELDS = { image: 'image', build: 'construction', port: 'port', env: 'variables', volumes: 'volumes', cmd: 'commande', entrypoint: 'commande', user: 'utilisateur', workdir: 'dossier', hosts: 'hôtes', autorestart: 'redémarrage' };
const stable = (v) => JSON.stringify(v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v ?? null);
const filled = (d) => { try { return fs.readdirSync(d).length > 0; } catch (_) { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Stacks {
  constructor(manager) {
    this.manager = manager;
    this.stacks = {};
    try { this.stacks = JSON.parse(fs.readFileSync(FILE, 'utf8')).stacks || {}; } catch (_) { /* aucune */ }
    this.busy = {};
    this.at = {}; // service en cours pendant une création ou une mise à jour : { i, n, app }
    this.work = {}; // opération de fond en cours, par stack
  }
  save() { fs.mkdirSync(HOME, { recursive: true }); writeJson(FILE, { stacks: this.stacks }); }
  get(name) {
    const s = this.stacks[name];
    if (!s) throw Object.assign(new Error(`Stack inconnue : ${name}`), { status: 404 });
    return s;
  }

  /** Avancement d'ensemble (0 à 99) : services finis, plus la part faite de celui en cours. null si inconnu. */
  progress(name) {
    const at = this.busy[name] && this.at[name]; if (!at) return null;
    const rt = this.manager.rt[at.app];
    return Math.min(99, Math.floor((100 * (at.i + ((rt && rt.busy && rt.progress) || 0) / 100)) / at.n));
  }
  view(name) {
    const s = this.get(name); const m = this.manager;
    const services = s.order.map((svc) => {
      const app = appName(name, svc);
      if (!m.apps[app]) return { service: svc, app, missing: true };
      const v = m.view(app);
      return { service: svc, app, status: v.busy ? 'busy' : v.installError ? 'failed' : v.status, busy: v.busy || null, progress: v.progress, image: v.container ? v.container.ref : null, ports: v.ports, error: v.installError || null, stats: v.stats };
    });
    const running = services.filter((x) => x.status === 'running').length;
    return {
      name, createdAt: s.createdAt, services, running, total: services.length, state: this.busy[name] || s.state || 'ready', progress: this.progress(name), error: s.error || null,
      warnings: s.warnings || [], git: s.git ? { repo: s.git.repo, branch: s.git.branch, file: s.git.file, commit: s.git.commit } : null, variables: Object.fromEntries(Object.keys(s.variables || {}).map((k) => [k, MASK])), compose: s.compose, catalog: s.catalog || null, last: s.last || null, note: s.note || null,
    };
  }
  list() { return Object.keys(this.stacks).sort().map((n) => this.view(n)); }
  /** Données laissées par une stack supprimée sous ce nom ? */
  leftovers(name) {
    if (!NAME_RE.test(name) || this.stacks[name]) return false;
    const shared = path.join(STACKS_DIR, name, 'volumes');
    if (filled(shared) && fs.readdirSync(shared).some((x) => filled(path.join(shared, x)))) return true;
    try { return fs.readdirSync(APPS_DIR).some((d) => d.startsWith(`${name}-`) && this.manager.leftovers(d)); } catch (_) { return false; }
  }
  /** Stack d'une app (ou null). */
  of(app) { const a = this.manager.apps[app]; return a && a.stack && this.stacks[a.stack] ? a.stack : null; }

  /**
   * Nouvelle stack : { name, compose, variables, start }. Création des conteneurs en arrière-plan.
   * repo (+ branch, file) : le dépôt Git est cloné dans stacks/<nom>/src, son fichier compose est lu et
   * les services « build: » sont construits sur le téléphone à partir de leur Dockerfile.
   */
  async create({ name, compose, variables = {}, start = true, catalog = null, repo = null, branch = null, file = null, fresh = false } = {}) {
    if (!NAME_RE.test(name || '')) throw bad('Nom de stack invalide (lettres, chiffres, . _ -, 41 caractères au plus)');
    // une stack dont tous les conteneurs ont été supprimés un par un ne garde pas son nom
    const old = this.stacks[name];
    if (old && (this.busy[name] || Object.values(this.manager.apps).some((a) => a.stack === name))) throw Object.assign(new Error(`La stack « ${name} » existe déjà`), { status: 409 });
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
        const a = this.manager.apps[app];
        // conteneur resté d'une stack supprimée du même nom : remplacé (ses données sont gardées)
        if (a && a.stack === name && !this.stacks[name]) { log.info('stacks', `Reste de l'ancienne stack « ${name} » : ${app} remplacé`); await this.manager.remove(app, false); continue; }
        if (a) throw Object.assign(new Error(`Une app « ${app} » existe déjà : choisissez un autre nom de stack`), { status: 409 });
      }
      if (fresh && filled(path.join(dir, 'volumes'))) this.manager.stashDir(`${name}-volumes`, path.join(dir, 'volumes'));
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
    const st = this.stacks[name]; st.applied = {};
    this.busy[name] = 'création';
    const gone = () => this.stacks[name] !== st; // supprimée pendant sa création : on s'arrête là
    const work = this.creating = this.work[name] = (async () => {
      try {
        for (const [i, svc] of plan.order.entries()) {
          if (gone()) return;
          const p = plan.services[svc]; this.at[name] = { i, n: plan.order.length, app: appName(name, svc) };
          this.busy[name] = `création de ${svc}`; bus.changed('*');
          await this.addService(name, p, fresh);
          if (gone()) return;
          st.applied[svc] = p; this.save();
        }
        delete this.busy[name]; delete this.at[name];
        st.state = 'ready'; delete st.error; this.save();
        delete this.work[name]; // créée : on peut déjà l'arrêter pendant qu'elle démarre
        if (start) await this.start(name);
      } catch (e) {
        if (gone()) return;
        delete this.busy[name]; delete this.at[name];
        st.state = 'error'; st.error = e.message; this.save();
        log.error('stacks', `Stack « ${name} » : ${e.message}`);
      }
      bus.changed('*');
    })().finally(() => { if (this.work[name] === work) delete this.work[name]; });
    return this.view(name);
  }
  addService(name, p, fresh = false) {
    return this.manager.add({
      name: appName(name, p.service), ...(p.build ? { containerBuild: p.build } : { image: p.image }), port: p.port, env: { ...p.env }, volumes: [...p.volumes], cmd: p.cmd, entrypoint: p.entrypoint, user: p.user,
      autostart: true, autorestart: p.autorestart, start: false, stack: name, service: p.service, aliases: p.aliases, hosts: p.hosts, workdir: p.workdir, fresh,
    });
  }

  // ---------- modification du fichier compose ----------
  /** Ce qui est réellement en place, service par service (stack d'avant la 1.10 : d'après son fichier). */
  appliedOf(name) {
    const s = this.get(name);
    if (s.applied) return s.applied;
    let plan; try { plan = parse(s.compose, { vars: s.variables, name, dir: s.dir || null }); } catch (_) { return {}; }
    return Object.fromEntries(Object.entries(plan.services).filter(([svc]) => this.manager.apps[appName(name, svc)]));
  }
  /** Compare un fichier compose à ce qui est en place : { plan, vars, added, changed: {service: [champs]}, removed }. */
  diff(name, compose, variables = {}) {
    const s = this.get(name); const m = this.manager;
    const vars = { ...(s.variables || {}) };
    for (const [k, v] of Object.entries(variables)) if (v !== MASK) vars[k] = String(v ?? '');
    const plan = parse(compose, { vars, name, dir: s.dir || null });
    const applied = this.appliedOf(name);
    const added = []; const changed = {}; const seen = {};
    for (const svc of plan.order) {
      const app = appName(name, svc); const a = m.apps[app];
      if (seen[app]) throw bad(`« ${seen[app]} » et « ${svc} » donnent le même nom de conteneur (trop long) : raccourcissez-les`);
      seen[app] = svc;
      if (!a) { added.push(svc); continue; }
      if (a.stack !== name) throw Object.assign(new Error(`Une app « ${app} » existe déjà : renommez le service « ${svc} »`), { status: 409 });
      const p = plan.services[svc]; const o = applied[svc];
      const f = Object.keys(FIELDS).filter((k) => !o || stable(o[k]) !== stable(p[k]));
      if (a.installError || !a.container.image) f.push('install');
      if (f.length) changed[svc] = f;
    }
    const removed = Object.values(m.apps).filter((a) => a.stack === name && !seen[a.name]).map((a) => a.service || a.name);
    return { plan, vars, added, changed, removed };
  }
  /** Aperçu d'une modification, sans rien toucher. */
  preview(name, { compose, variables = {} } = {}) {
    const { plan, added, changed, removed } = this.diff(name, compose, variables);
    return {
      missing: plan.missing, warnings: plan.warnings, removed,
      services: plan.order.map((svc) => ({
        service: svc, image: plan.services[svc].image, state: added.includes(svc) ? 'added' : changed[svc] ? 'changed' : 'same',
        what: [...new Set((changed[svc] || []).map((k) => FIELDS[k] || 'installation à refaire'))],
      })),
    };
  }
  /** Tâche de fond sur une stack : une seule à la fois, résultat gardé dans last. */
  background(name, label, fn) {
    const s = this.get(name);
    this.busy[name] = label; s.pending = true; delete s.error; delete s.last; delete s.note; this.save(); bus.changed('*');
    const gone = () => this.stacks[name] !== s;
    const work = this.work[name] = (async () => {
      const results = {};
      let error = null;
      try { await fn(results, gone); } catch (e) { error = e.message; }
      if (gone()) return;
      delete this.busy[name]; delete this.at[name]; delete s.pending;
      const failed = Object.entries(results).filter(([, r]) => r.error);
      if (!error && failed.length) error = failed.map(([k, r]) => `${k} : ${r.error}`).join('\n');
      if (error) { s.error = error; log.error('stacks', `Stack « ${name} » : ${error}`); }
      s.state = 'ready'; s.last = { at: new Date().toISOString(), label, results };
      this.save(); bus.changed('*');
    })().finally(() => { if (this.work[name] === work) delete this.work[name]; });
    return this.view(name);
  }
  free(name) { this.get(name); if (this.busy[name] || this.work[name]) throw Object.assign(new Error(`Opération déjà en cours : ${this.busy[name] || 'stack occupée'}`), { status: 409 }); }

  /**
   * Nouveau docker-compose.yml : seuls les services ajoutés, modifiés ou retirés sont touchés. Les volumes
   * sont toujours gardés. Les images nouvelles sont vérifiées avant : une faute de frappe ne casse rien.
   */
  async edit(name, { compose, variables = {}, removeApp = null } = {}) {
    this.free(name);
    if (!String(compose || '').trim()) throw bad('Fichier docker-compose vide');
    const s = this.get(name);
    const d = this.diff(name, compose, variables);
    if (d.plan.missing.length) throw bad(`Variable(s) à renseigner : ${d.plan.missing.join(', ')}`);
    const check = [...d.added, ...Object.keys(d.changed).filter((svc) => d.changed[svc].includes('image'))].filter((svc) => !d.plan.services[svc].build);
    this.busy[name] = 'vérification des images'; bus.changed('*');
    try {
      await Promise.all(check.map((svc) => containers.inspect(d.plan.services[svc].image).catch((e) => { throw bad(`« ${svc} » : ${e.message}`); })));
    } finally { delete this.busy[name]; bus.changed('*'); }
    if (this.stacks[name] !== s) throw Object.assign(new Error(`Stack inconnue : ${name}`), { status: 404 });
    const edited = String(compose) !== s.compose;
    this.setCompose(name, compose, d);
    if (s.git && edited) s.edited = true;
    log.info('stacks', `Stack « ${name} » : fichier modifié (${d.added.length} ajouté(s), ${Object.keys(d.changed).length} modifié(s), ${d.removed.length} retiré(s))`);
    return this.background(name, 'application du fichier', (results, gone) => this.apply(name, d, { results, gone, removeApp }));
  }
  setCompose(name, compose, d) {
    const s = this.get(name);
    s.applied = this.appliedOf(name);
    Object.assign(s, { compose: String(compose), variables: d.vars, order: d.plan.order, warnings: d.plan.warnings });
    fs.mkdirSync(path.join(STACKS_DIR, name), { recursive: true });
    fs.writeFileSync(path.join(STACKS_DIR, name, 'docker-compose.yml'), String(compose));
    this.save();
  }

  /** Met en place les différences calculées par diff(). */
  async apply(name, d, { results, gone, removeApp }) {
    const s = this.get(name); const m = this.manager; const { plan } = d;
    const step = (t) => { this.busy[name] = t; bus.changed('*'); };
    const status = (svc) => { const a = appName(name, svc); return m.apps[a] ? m.view(a).status : null; };
    const wasOn = Object.fromEntries([...Object.keys(d.changed), ...d.removed].map((svc) => [svc, status(svc)]));
    // stack arrêtée exprès : on n'allume rien
    const up = s.state === 'error' || Object.values(m.apps).some((a) => a.stack === name && m.view(a.name).status !== 'stopped');
    const start = new Set();
    // un même volume nommé change de place (partagé ou non, autre chemin, service renommé) : ses données suivent
    const at = (svc, v) => v.via || path.join(APPS_DIR, appName(name, svc), 'volumes', containers.volumeSlug(v.dst));
    const from = {};
    for (const [svc, p] of Object.entries(s.applied)) for (const v of p.named || []) from[v.src] = from[v.src] || at(svc, v);
    const moves = [];
    for (const svc of plan.order) for (const v of plan.services[svc].named) {
      const to = at(svc, v); const o = from[v.src];
      if (o && o !== to && !moves.some((x) => x.to === to) && filled(o)) moves.push({ src: v.src, from: o, to });
    }
    for (const svc of [...d.removed, ...Object.keys(d.changed).filter((x) => d.changed[x].includes('volumes'))]) {
      if (!m.apps[appName(name, svc)]) continue;
      step(`arrêt de ${svc}`); await m.stop(appName(name, svc));
    }
    for (const v of moves) {
      if (filled(v.to)) { log.warn('stacks', `Volume ${v.src} : ${v.to} contient déjà des données, laissé tel quel`); continue; }
      fs.rmSync(v.to, { recursive: true, force: true }); fs.mkdirSync(path.dirname(v.to), { recursive: true });
      fs.renameSync(v.from, v.to);
      log.info('stacks', `Volume ${v.src} déplacé avec ses données`);
    }
    for (const svc of d.removed) {
      if (gone()) return;
      step(`suppression de ${svc}`);
      const app = appName(name, svc);
      await (removeApp ? removeApp(app, false) : m.remove(app, false));
      delete s.applied[svc]; results[svc] = { removed: true }; this.save();
    }
    for (const svc of plan.order) {
      if (gone()) return;
      const app = appName(name, svc); const p = plan.services[svc];
      if (m.apps[app]) { m.apps[app].container.aliases = p.aliases; try { containers.writeHosts(m.apps[app]); } catch (_) { /* pas encore créé */ } }
      try {
        if (d.added.includes(svc)) {
          step(`création de ${svc}`);
          await this.addService(name, p);
          results[svc] = { added: true }; if (up) start.add(svc);
        } else if (d.changed[svc]) {
          step(`modification de ${svc}`);
          await this.change(name, svc, p, d.changed[svc]);
          results[svc] = { updated: true };
          if (up && (wasOn[svc] !== 'stopped' || d.changed[svc].includes('install'))) start.add(svc);
        } else continue;
        s.applied[svc] = p; this.save();
      } catch (e) {
        results[svc] = { error: e.message };
        if (m.apps[app] && up && wasOn[svc] && wasOn[svc] !== 'stopped' && !m.apps[app].installError) start.add(svc);
      }
    }
    m.save();
    if (start.size && !gone()) await this.startServices(name, start);
  }
  /** Applique les champs modifiés à un service. Les réglages faits à la main sur ce conteneur restent. */
  async change(name, svc, p, fields) {
    const m = this.manager; const s = this.get(name); const app = m.apps[appName(name, svc)]; const c = app.container;
    const o = s.applied[svc] || { env: {}, volumes: [] };
    const before = { app: { env: app.env, autorestart: app.autorestart }, c: { ...c } };
    const has = (k) => fields.includes(k);
    if (has('env')) {
      const env = { ...(app.env || {}) };
      for (const k of Object.keys(o.env)) if (!(k in p.env)) delete env[k];
      for (const [k, v] of Object.entries(p.env)) if (o.env[k] !== v || !(k in env)) env[k] = v;
      app.env = env;
    }
    if (has('volumes')) c.volumes = [...p.volumes, ...(c.volumes || []).filter((v) => !o.volumes.includes(v) && !p.volumes.includes(v))];
    if (has('port')) c.mainPort = p.port || null;
    for (const k of ['cmd', 'entrypoint', 'user', 'workdir']) if (has(k)) c[k] = p[k] || null;
    if (has('hosts')) c.hosts = p.hosts;
    if (has('autorestart')) app.autorestart = p.autorestart;
    if (has('image') || has('build') || has('install')) {
      if (p.build) { c.build = m.normalizeBuild(p.build); c.ref = m.buildRef(c.build); } else { delete c.build; c.ref = containers.parseRef(p.image).name; }
      const digest = c.image && c.image.digest;
      try { await m.updateContainer(app.name, { force: true }); } catch (e) {
        // image non installée : l'ancienne est toujours là, on remet ses réglages (les volumes ont pu bouger : gardés)
        if ((c.image && c.image.digest) === digest && digest) {
          for (const k of ['ref', 'build', 'cmd', 'entrypoint', 'user', 'workdir', 'hosts', 'mainPort']) { if (before.c[k] === undefined) delete c[k]; else c[k] = before.c[k]; }
          Object.assign(app, before.app);
          if (containers.ready(app)) delete app.installError;
          if (s.applied[svc]) s.applied[svc] = { ...o, volumes: p.volumes, named: p.named };
        }
        m.save(); this.save();
        throw e;
      }
    } else {
      await m.stop(app.name);
      if (has('volumes')) containers.seedVolumes(app, containers.rootfsOf(app));
    }
    m.save(); bus.changed(app.name);
  }

  /** Démarre les services dans l'ordre ; chacun attend que ses dépendances aient ouvert un port. */
  async start(name) {
    this.get(name); if (this.work[name]) this.free(name);
    this.busy[name] = 'démarrage'; bus.changed('*');
    try { await this.startServices(name); } finally { delete this.busy[name]; bus.changed('*'); }
    return this.view(name);
  }
  async startServices(name, only = null) {
    const s = this.get(name); const m = this.manager;
    for (const svc of s.order) {
      if (this.stacks[name] !== s) return;
      const app = appName(name, svc);
      if (!m.apps[app] || (only && !only.has(svc))) continue;
      const deps = (parse(s.compose, { vars: s.variables, name, dir: s.dir || null }).services[svc] || { dependsOn: [] }).dependsOn;
      for (const d of deps) await this.waitReady(appName(name, d));
      this.busy[name] = `démarrage de ${svc}`; bus.changed('*');
      if (m.apps[app]) await m.start(app).catch((e) => m.sys(app, `Démarrage échoué : ${e.message}`));
    }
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
    const s = this.get(name); if (this.work[name]) this.free(name);
    this.busy[name] = 'arrêt'; bus.changed('*');
    try { for (const svc of [...s.order].reverse()) { const app = appName(name, svc); if (this.manager.apps[app]) await this.manager.stop(app).catch(() => {}); } }
    finally { delete this.busy[name]; bus.changed('*'); }
    return this.view(name);
  }
  async restart(name) { await this.stop(name); return this.start(name); }
  /**
   * Met à jour la stack en arrière-plan (volumes et réglages gardés) : fichier compose relu (git pull si
   * elle vient d'un dépôt), images retéléchargées si une nouvelle version est publiée, services construits
   * sur le téléphone reconstruits. force : tout est recréé, même sans nouvelle version.
   */
  async update(name, { force = false, removeApp = null } = {}) {
    this.free(name);
    const s = this.get(name); const m = this.manager;
    return this.background(name, 'mise à jour', async (results, gone) => {
      let compose = s.compose;
      if (s.git) {
        const gitm = require('./git');
        const src = path.join(STACKS_DIR, name, 'src');
        const file = path.join(src, s.git.file);
        this.busy[name] = 'git pull'; bus.changed('*');
        try {
          const was = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
          await gitm.pull(src);
          s.git.commit = await gitm.head(src); this.save();
          const now = fs.readFileSync(file, 'utf8');
          if (!s.edited) compose = now;
          else if (was !== now) s.note = 'Le docker-compose.yml du dépôt a changé, mais vous avez modifié le vôtre : c’est le vôtre qui est gardé.';
        } catch (e) { results['dépôt Git'] = { error: e.message }; }
      }
      if (gone()) return;
      // le fichier d'abord : services ajoutés, modifiés, retirés, ou jamais installés
      const d = this.diff(name, compose);
      if (d.plan.missing.length) throw new Error(`Variable(s) à renseigner : ${d.plan.missing.join(', ')} (Modifier le fichier)`);
      this.setCompose(name, compose, d);
      await this.apply(name, d, { results, gone, removeApp });
      for (const [i, svc] of s.order.entries()) {
        if (gone()) return;
        const app = appName(name, svc); const a = m.apps[app]; this.at[name] = { i, n: s.order.length, app };
        // déjà fait à l'instant : nouvelle image installée, ou erreur
        if (!a || (results[svc] && (results[svc].error || results[svc].added || ['image', 'build', 'install'].some((k) => (d.changed[svc] || []).includes(k))))) continue;
        const built = !!a.container.build;
        this.busy[name] = `${built ? 'reconstruction' : 'mise à jour'} de ${svc}`; bus.changed('*');
        try {
          const r = await m.updateContainer(app, { force: force || built });
          if (r.updated || !results[svc]) results[svc] = r.updated ? { updated: true } : { same: true };
        } catch (e) { results[svc] = { error: e.message }; }
      }
    });
  }
  /** Supprime la stack et ses conteneurs (files : leurs données aussi). remove(app, files) fourni par le démon. */
  async remove(name, { files = false, removeApp } = {}) {
    const s = this.get(name); const m = this.manager;
    // oubliée d'abord : une création ou une modification en cours s'arrête au lieu d'ajouter d'autres services
    delete this.stacks[name]; delete this.busy[name]; delete this.at[name];
    this.save();
    const errors = [];
    const sweep = async () => {
      const mine = Object.values(m.apps).filter((a) => a.stack === name).map((a) => a.name);
      const rank = (n) => s.order.findIndex((svc) => appName(name, svc) === n);
      for (const app of mine.sort((a, b) => rank(b) - rank(a))) {
        try { await (removeApp ? removeApp(app, files) : m.remove(app, files)); } catch (e) { if (m.apps[app]) errors.push(`${app} : ${e.message}`); else log.warn('stacks', `${app} : ${e.message}`); }
      }
    };
    await sweep();
    // le téléchargement en cours finit seul ; ce qu'il aurait ajouté entre-temps est retiré
    if (this.work[name]) this.work[name].then(() => { if (!this.stacks[name]) return sweep(); }).catch(() => {});
    if (errors.length) { this.stacks[name] = s; this.save(); throw new Error(`Suppression incomplète : ${errors.join(' ; ')}`); }
    if (files) fs.rmSync(path.join(STACKS_DIR, name), { recursive: true, force: true });
    log.info('stacks', `Stack « ${name} » supprimée${files ? ' avec ses données' : ''}`);
    bus.changed('*');
    return { ok: true };
  }
  async boot() {
    // une opération interrompue (démon arrêté pendant un téléchargement) est signalée, pas relancée
    for (const s of Object.values(this.stacks))
      if (s.state === 'creating') { s.state = 'error'; s.error = 'Création interrompue : touchez « Mettre à jour » pour la terminer'; }
      else if (s.pending) { s.error = 'Modification interrompue : touchez « Mettre à jour » pour la terminer'; }
    for (const s of Object.values(this.stacks)) delete s.pending;
    this.save();
  }
}

module.exports = { Stacks, MASK, parse, interpolate, joinArgs, portOf, appName, STACKS_DIR };
