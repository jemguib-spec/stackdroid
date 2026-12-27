#!/usr/bin/env node
'use strict';
// Démon StackDroid : API HTTP + interface web, supervise les apps.
// restauration complète en attente : les dossiers sont échangés avant que quoi que ce soit ne les lise
const { FullBackup, swap } = require('./fullbackup');
swap();
const { AutoBackup } = require('./autobackup');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { Manager } = require('./manager');
const { loadConfig, PID_FILE, ROOT, HOME, isAndroid } = require('./paths');
const git = require('./git');
const credentials = require('./credentials');
const log = require('./logger');
const { Network } = require('./network');
const { postgres } = require('./postgres');
const bus = require('./events');
const { Tunnels } = require('./tunnel');
const { Webhooks, HOOK_KEY } = require('./webhooks');
const { Backup } = require('./backup');
const files = require('./files');
const lint = require('./lint');
const { DbExplorer } = require('./dbexplorer');
const { Scheduler } = require('./scheduler');
const alerts = require('./alerts');
const settings = require('./settings');
const containers = require('./containers');
const dockerfile = require('./dockerfile');
const hostfs = require('./hostfs');
const { Terminals } = require('./terminals');
const pyrt = require('./python');
const catalog = require('./catalog');
const { Stacks, parse: parseCompose } = require('./stacks');
const cloud = require('./cloud');
const { Power } = require('./power');
const { History } = require('./history');
const { StatusPage } = require('./statuspage');
const sqlite = require('./sqlite');
const { Proxy } = require('./proxy');
const ai = require('./ai');
const devices = require('./devices');
const { Sync } = require('./sync');
const link = require('./link');
const { Updater } = require('./update');

const cfg = loadConfig();
const manager = new Manager();
const appTarget = (name) => (manager.apps[name] ? { ...manager.apps[name], ports: manager.ports(name) } : null);
const network = new Network(appTarget);
/** Port http d'une app pour un relais (tunnel, proxy) : une interface web en http d'abord (pas le port https d'EJBCA). */
function httpTarget(name, port) {
  const a = appTarget(name);
  if (!a) throw new Error(`App inconnue : ${name}`);
  if (port) return { host: '127.0.0.1', port: Number(port) };
  const pick = a.ports.find((x) => x.web && !x.https) || a.ports.find((x) => !x.https) || a.ports[0];
  const p = a.port || (pick && pick.port);
  if (!p) throw new Error(`« ${name} » n'a pas de port ouvert (démarrez-la)`);
  return { host: '127.0.0.1', port: p };
}
const STATUS_KEY = '_status';
const PROXY_KEY = '_proxy';
const tunnels = new Tunnels((key, conf) => {
  if (conf.kind === 'hooks') return { host: '127.0.0.1', port: webhooks.port };
  if (conf.kind === 'status') return { host: '127.0.0.1', port: statusPage.port() };
  if (conf.kind === 'proxy') return { host: '127.0.0.1', port: proxy.port() };
  return httpTarget(conf.app || key);
});
const webhooks = new Webhooks(manager, tunnels);
// auto-test (CI sur émulateur Android uniquement)
const selftest = process.env.DROIDNODE_SELFTEST ? require('./android/selftest') : null;
const pkg = require('../package.json');
const scheduler = new Scheduler(manager);
const terminals = new Terminals(manager);
const dbx = new DbExplorer({ url: (app) => postgres.url(app), ensure: (app) => manager.prepareDatabase(app) });
const stacks = new Stacks(manager);
const backup = new Backup({ manager, network, tunnels, stacks, version: pkg.version });
const power = new Power(manager);
const sync = new Sync({ manager, stacks });
const full = new FullBackup({ manager, stacks, sync, version: pkg.version, restart: () => shutdown('restauration', true) });
const updater = new Updater({ version: pkg.version, busy: () => (full.job && full.job.state === 'running' ? 'Une sauvegarde ou une restauration est en cours : attendez qu’elle se termine' : null) });
const autoFull = new AutoBackup({ full });
scheduler.skip = (name) => sync.passive(name) || manager.held.has(name);
const history = new History(manager);
const statusPage = new StatusPage(manager, history);
const proxy = new Proxy(httpTarget);
backup.onCreate = full.onCreate = (file, data, opts) => cloud.afterBackup(file, data, opts);

/** Supprime une app et tout ce qui la vise (partages, tunnel, terminaux, webhook, règles du proxy). */
async function removeApp(name, withFiles) {
  manager.get(name);
  // un partage ou un tunnel qui se ferme mal ne doit pas empêcher la suppression (le nom resterait pris)
  for (const f of [() => network.forgetApp(name), () => tunnels.forgetApp(name), () => terminals.closeApp(name), () => scheduler.forgetApp(name)]) {
    try { await f(); } catch (e) { log.warn(name, `Suppression : ${e.message}`); }
  }
  await sync.forgetApp(name).catch((e) => log.warn(name, `Suppression : ${e.message}`));
  if (manager.apps[name].webhook) await webhooks.disable(name).catch(() => {});
  const pc = settings.get('proxy', null);
  if (pc && (pc.routes || []).some((r) => r.app === name)) await proxy.update({ routes: pc.routes.filter((r) => r.app !== name) }).catch(() => {});
  await manager.remove(name, withFiles);
}
/** Lance une longue opération (téléchargement d'image…) et répond dès qu'elle a démarré (ou échoué tout de suite). */
async function background(p, quick) {
  p.catch(() => {});
  const early = await Promise.race([p.then(() => 'done', (e) => { throw e; }), new Promise((r) => setTimeout(() => r('later'), 400))]);
  return quick(early);
}
const NAME_OK = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const safeName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 40);
const UI = path.join(ROOT, 'public', 'index.html');
const NM = path.join(ROOT, 'node_modules');
const VENDOR = {
  '/vendor/xterm.js': [path.join(NM, '@xterm/xterm/lib/xterm.js'), 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': [path.join(NM, '@xterm/xterm/css/xterm.css'), 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': [path.join(NM, '@xterm/addon-fit/lib/addon-fit.js'), 'text/javascript; charset=utf-8'],
  // éditeur de code (CodeMirror 6), regroupé par scripts/build-editor.js
  '/vendor/editor.js': [path.join(ROOT, 'public', 'vendor', 'editor.js'), 'text/javascript; charset=utf-8'],
  // QR code entre deux appareils : dessin et lecture
  '/vendor/qrcode.js': [path.join(NM, 'qrcode-generator/dist/qrcode.js'), 'text/javascript; charset=utf-8'],
  '/vendor/jsqr.js': [path.join(NM, 'jsqr/dist/jsQR.js'), 'text/javascript; charset=utf-8'],
};
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = type.startsWith('application/json') ? JSON.stringify(body) : body;
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

function readRaw(req, limit, tooBig = 'Fichier trop gros') {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    // trop gros : la suite est ignorée mais lue, pour que la réponse (413) arrive bien au client
    req.on('data', (c) => { size += c.length; if (size > limit) { chunks.length = 0; reject(Object.assign(new Error(tooBig), { status: 413 })); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Notes de version (CHANGELOG.md) : [{ version, date, items: [texte] }] */
function changelog() {
  let text = ''; try { text = fs.readFileSync(CHANGELOG, 'utf8'); } catch (_) { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    const h = line.match(/^##\s+\[?v?([\d.]+)\]?\s*(?:[—–-]\s*(.+))?$/);
    if (h) { out.push({ version: h[1], date: (h[2] || '').trim() || null, items: [] }); continue; }
    const it = line.match(/^\s*[-*]\s+(.+)$/);
    if (it && out.length) out[out.length - 1].items.push(it[1].replace(/\*\*/g, ''));
  }
  return out;
}

function summary() {
  const apps = manager.list();
  return {
    running: apps.filter((a) => a.status === 'running').length, total: apps.length,
    apps: apps.map((a) => ({ name: a.name, status: a.busy ? 'busy' : a.installError ? 'failed' : a.status, cpu: a.stats ? a.stats.cpu : null, mem: a.stats ? a.stats.rssMb : null })),
    lastEvent: bus.seq,
  };
}

// 12 Mo : un fichier de 2 Mo (limite de l'éditeur) tient toujours, même une fois encodé en JSON
async function readBody(req) {
  const buf = await readRaw(req, 12 * 1024 * 1024, 'Requête trop grosse');
  if (!buf.length) return {};
  let body; try { body = JSON.parse(buf.toString('utf8')); } catch (_) { throw Object.assign(new Error('JSON invalide'), { status: 400 }); }
  return body && typeof body === 'object' ? body : {};
}

// EventSource ne peut pas poser d'en-tête : les flux en direct (GET) acceptent une « clé de flux »
// dans l'adresse. Ce n'est pas le token : elle en est dérivée (HMAC) et n'ouvre QUE les flux en lecture,
// donc si l'adresse fuit (historique, proxy, journaux), elle ne permet de rien piloter. Le token,
// lui, n'est accepté que dans l'en-tête Authorization: Bearer.
const STREAM_RE = /^\/api\/(stream|terminals\/[^/]+\/stream|apps\/[^/]+\/logs\/stream)$/;
const streamKey = () => crypto.createHmac('sha256', cfg.token).update('stackdroid-stream').digest('hex');
const same = (given, want) => { const a = Buffer.from(given); const b = Buffer.from(want); return a.length === b.length && crypto.timingSafeEqual(a, b); };
function authorized(req, url) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return same(h.slice(7), cfg.token);
  if (req.method === 'GET' && STREAM_RE.test(url.pathname)) return same(url.searchParams.get('key') || '', streamKey());
  return false;
}

// Trop de tokens refusés depuis un même client : on le bloque un moment (429), même s'il finit par
// donner le bon token, pour ne pas servir d'oracle à qui essaie des tokens au hasard.
// Derrière le tunnel ou le proxy (connexion locale), le client est l'adresse transmise par le relais.
const FAIL_MAX = 10; const FAIL_WINDOW = 10 * 60e3; const BLOCK_MS = 10 * 60e3;
const fails = new Map(); // client → { n, since, until }
function clientOf(req) {
  const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (ip !== '127.0.0.1' && ip !== '::1') return ip;
  const fwd = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || ip;
}
function blocked(client) {
  const f = fails.get(client); const now = Date.now();
  if (!f) return 0;
  if (f.until > now) return f.until - now;
  if (now - f.since > FAIL_WINDOW) fails.delete(client);
  return 0;
}
function failed(client) {
  const now = Date.now(); let f = fails.get(client);
  if (!f || now - f.since > FAIL_WINDOW) { f = { n: 0, since: now, until: 0 }; fails.set(client, f); }
  if (++f.n >= FAIL_MAX) { f.until = now + BLOCK_MS; log.warn('api', `Trop de tokens refusés : ${client} bloqué ${BLOCK_MS / 60e3} min`); }
  if (fails.size > 1000) for (const [k, v] of fails) if (v.until < now && now - v.since > FAIL_WINDOW) fails.delete(k);
}

const routes = [
  // clé des flux en direct (voir authorized) : demandée avec le token, jamais l'inverse
  ['GET', /^\/api\/stream-key$/, async () => ({ key: streamKey() })],
  ['GET', /^\/api\/info$/, async () => ({
    name: 'droidnode', version: pkg.version, device: devices.selfName(), ticket: link.ticket(), link: link.view(), port, android: !!process.env.DROIDNODE_ANDROID, node: process.version, pid: process.pid,
    uptime: Math.round(process.uptime()), platform: process.platform, apps: Object.keys(manager.apps).length,
    hooksPort: webhooks.port, cloudflared: tunnels.available(), postgres: postgres.available(), containers: containers.available(), terminal: terminals.available(), python: pyrt.python() ? pyrt.python().version : null, system: manager.stats.system(),
    battery: require('./power').battery(), backup: { auto: autoFull.conf().on, last: (backup.list().find((x) => x.full && !x.imported) || {}).at || null, problem: autoFull.problem() }, ai: ai.view().configured, cloud: cloud.view().configured, stacks: Object.keys(stacks.stacks).length, devices: (settings.get('devices', []) || []).length,
  })],
  // --- nouvelle version de StackDroid ---
  ['GET', /^\/api\/update$/, async (m, b, url) => { if (url.searchParams.has('screen')) updater.seenAt = Date.now(); return updater.view(); }],
  ['POST', /^\/api\/update\/check$/, async () => updater.check()],
  ['POST', /^\/api\/update\/download$/, async () => updater.download()],
  ['DELETE', /^\/api\/update\/download$/, async () => updater.cancel()],
  // --- catalogue d'apps en un geste ---
  ['GET', /^\/api\/catalog$/, async () => catalog.list()],
  ['POST', /^\/api\/catalog\/([\w-]+)\/install$/, async (m, b) => {
    // bureaux déjà installés : écran X et ports pris (un nouveau bureau en reçoit d'autres)
    const taken = { ports: [], displays: [] };
    for (const a of Object.values(manager.apps)) {
      const e = a.env || {};
      if (a.container && a.container.mainPort) taken.ports.push(a.container.mainPort);
      if ('VNC_PASSWORD' in e) taken.displays.push(Number(e.DISPLAY_NUM) || 1);
      if (e.AUDIO_PORT) taken.ports.push(Number(e.AUDIO_PORT), Number(e.AUDIO_PORT) + 1);
    }
    const plan = catalog.plan(m[1], { name: b.name ? String(b.name).trim() : catalog.get(m[1]).id, taken, env: b.env && typeof b.env === 'object' ? b.env : {} });
    if (plan.kind === 'stack') return { kind: 'stack', stack: await stacks.create({ name: plan.name, compose: plan.compose, variables: plan.variables, start: true, catalog: m[1], fresh: !!b.fresh }) };
    return background(manager.add({ ...plan, fresh: !!b.fresh }), () => ({ kind: 'container', app: manager.view(plan.name) }));
  }],
  // --- stacks (docker-compose) ---
  ['GET', /^\/api\/stacks$/, async () => stacks.list()],
  ['POST', /^\/api\/stacks\/parse$/, async (m, b) => {
    const r = parseCompose(b.compose, { vars: b.variables || {}, name: safeName(b.name) || 'stack' });
    return { order: r.order, warnings: r.warnings, missing: r.missing, services: r.order.map((n) => ({ service: n, image: r.services[n].image, port: r.services[n].port, dependsOn: r.services[n].dependsOn, volumes: r.services[n].volumes.length, env: Object.keys(r.services[n].env).length })) };
  }],
  ['POST', /^\/api\/stacks$/, async (m, b) => {
    let compose = b.compose;
    if (!compose && b.url) {
      const r = await fetch(String(b.url).replace(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\//, 'https://raw.githubusercontent.com/$1/$2/'), { signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw Object.assign(new Error(`Fichier inaccessible (HTTP ${r.status})`), { status: 400 });
      compose = await r.text();
    }
    return stacks.create({ name: b.name, compose, variables: b.variables || {}, start: b.start !== false, repo: b.repo || null, branch: b.branch || null, file: b.file || null, fresh: !!b.fresh });
  }],
  // données laissées par une app ou une stack supprimée sous ce nom (reprises, ou mises de côté avec fresh)
  ['GET', /^\/api\/leftovers$/, async (m, b, url) => ({ data: url.searchParams.get('stack') === '1' ? stacks.leftovers(url.searchParams.get('name') || '') : NAME_OK.test(url.searchParams.get('name') || '') && manager.leftovers(url.searchParams.get('name')) })],
  ['PUT', /^\/api\/stacks\/([^/]+)$/, async (m, b) => stacks.edit(m[1], { compose: b.compose, variables: b.variables || {}, removeApp })],
  ['POST', /^\/api\/stacks\/([^/]+)\/preview$/, async (m, b) => stacks.preview(m[1], { compose: b.compose, variables: b.variables || {} })],
  ['GET', /^\/api\/stacks\/([^/]+)$/, async (m) => stacks.view(m[1])],
  ['POST', /^\/api\/stacks\/([^/]+)\/(start|stop|restart|update)$/, async (m, b) => {
    if (m[2] === 'start' || m[2] === 'restart') { const wait = await sync.acquire(`stack:${m[1]}`, { network: b && b.network }); if (wait) return wait; }
    return stacks[m[2]](m[1], { force: !!(b && b.force), removeApp });
  }],
  ['DELETE', /^\/api\/stacks\/([^/]+)$/, async (m, b, url) => { await sync.forgetStack(m[1]); return stacks.remove(m[1], { files: url.searchParams.get('files') === '1', removeApp }); }],
  // --- synchronisation d'une app entre deux appareils (clé : app:<nom> ou stack:<nom>) ---
  ['GET', /^\/api\/sync$/, async () => sync.overview()],
  ['PUT', /^\/api\/sync$/, async (m, b) => sync.setNetwork(b.network)],
  ['POST', /^\/api\/sync\/pull$/, async (m, b) => sync.pull(b)],
  ['POST', /^\/api\/sync\/push$/, async (m, b, url, from) => sync.push(b, from)],
  ['POST', /^\/api\/sync\/units\/([^/]+)\/wake$/, async (m, b) => sync.wake(m[1], b)],
  ['POST', /^\/api\/sync$/, async (m, b) => sync.create(b)],
  ['POST', /^\/api\/sync\/accept$/, async (m, b) => sync.accept(b)],
  ['POST', /^\/api\/sync\/units\/([^/]+)\/leave$/, async (m, b) => sync.leave(m[1], b.id)],
  ['PATCH', /^\/api\/sync\/([^/]+)$/, async (m, b) => sync.settings(m[1], b)],
  ['DELETE', /^\/api\/sync\/([^/]+)$/, async (m) => sync.remove(m[1])],
  ['POST', /^\/api\/sync\/([^/]+)\/resolve$/, async (m, b) => sync.resolve(m[1], b.keep)],
  ['POST', /^\/api\/sync\/([^/]+)\/restore$/, async (m, b) => sync.restore(m[1], String(b.id || ''))],
  // --- sauvegardes en ligne (WebDAV, S3) ---
  ['GET', /^\/api\/cloud$/, async () => ({ ...cloud.view(), last: cloud.last() })],
  ['PUT', /^\/api\/cloud$/, async (m, b) => cloud.update(b)],
  ['DELETE', /^\/api\/cloud$/, async () => cloud.update(null)],
  ['POST', /^\/api\/cloud\/test$/, async () => cloud.test()],
  ['GET', /^\/api\/cloud\/files$/, async () => ({ files: await cloud.list() })],
  ['POST', /^\/api\/cloud\/files\/([^/]+)\/import$/, async (m) => backup.importFile((tmp) => cloud.getFile(m[1], tmp))],
  ['DELETE', /^\/api\/cloud\/files\/([^/]+)$/, async (m) => cloud.remove(m[1])],
  ['POST', /^\/api\/backups\/([^/]+)\/cloud$/, async (m) => cloud.put(m[1], backup.file(m[1]))],
  // --- batterie ---
  ['GET', /^\/api\/power$/, async () => power.view()],
  // --- page d'état publique ---
  ['GET', /^\/api\/status-page$/, async () => ({ ...statusPage.view(), tunnel: tunnels.view(STATUS_KEY), preview: statusPage.data() })],
  ['PUT', /^\/api\/status-page$/, async (m, b) => statusPage.update(b)],
  ['PUT', /^\/api\/status-page\/tunnel$/, async (m, b) => tunnels.set(STATUS_KEY, { kind: 'status', password: b.password, enabled: true })],
  ['DELETE', /^\/api\/status-page\/tunnel$/, async () => { await tunnels.remove(STATUS_KEY); return { ok: true }; }],
  // --- proxy inverse ---
  ['GET', /^\/api\/proxy$/, async () => ({ ...proxy.view(), tunnel: tunnels.view(PROXY_KEY), addresses: require('./network').addresses() })],
  ['PUT', /^\/api\/proxy$/, async (m, b) => proxy.update(b)],
  ['PUT', /^\/api\/proxy\/tunnel$/, async (m, b) => tunnels.set(PROXY_KEY, { kind: 'proxy', password: b.password, enabled: true })],
  ['DELETE', /^\/api\/proxy\/tunnel$/, async () => { await tunnels.remove(PROXY_KEY); return { ok: true }; }],
  // --- assistant IA (diagnostic des plantages) ---
  ['GET', /^\/api\/ai$/, async () => ai.view()],
  ['PUT', /^\/api\/ai$/, async (m, b) => ai.update(b)],
  // --- autres téléphones ---
  // liaison directe chiffrée : lien de cet appareil, à coller sur l'autre
  ['GET', /^\/api\/link$/, async () => link.view()],
  ['POST', /^\/api\/link$/, async () => link.invite()],
  ['DELETE', /^\/api\/link$/, async () => link.close()],
  ['POST', /^\/api\/link\/pair$/, async () => link.pair()],
  ['GET', /^\/api\/link\/pair$/, async () => link.pairStatus()],
  ['GET', /^\/api\/devices$/, async () => ({ devices: await devices.list() })],
  ['POST', /^\/api\/devices$/, async (m, b) => devices.add(b)],
  ['PATCH', /^\/api\/devices\/([a-f0-9]+)$/, async (m, b) => devices.rename(m[1], b.name)],
  ['DELETE', /^\/api\/devices\/([a-f0-9]+)$/, async (m) => devices.remove(m[1])],
  ['GET', /^\/api\/devices\/([a-f0-9]+)\/open$/, async (m) => devices.openLink(m[1])],
  ['POST', /^\/api\/devices\/([a-f0-9]+)\/apps\/([^/]+)\/(start|stop|restart|update)$/, async (m) => devices.action(m[1], decodeURIComponent(m[2]), m[3])],
  ['GET', /^\/api\/devices\/([a-f0-9]+)\/apps\/([^/]+)\/logs$/, async (m, b, url) => devices.logs(m[1], decodeURIComponent(m[2]), url.searchParams.get('lines'))],
  ['GET', /^\/api\/changelog$/, async () => changelog()],
  ['GET', /^\/api\/summary$/, async () => summary()],
  ['GET', /^\/api\/events$/, async (m, b, url) => bus.since(url.searchParams.get('after'), Number(url.searchParams.get('limit')) || 100)],
  ['GET', /^\/api\/templates$/, async () => manager.templates()],
  // conteneurs : état (proot, processeur), description d'une image avant de l'ajouter, nettoyage du cache
  ['GET', /^\/api\/containers$/, async () => ({ ...containers.status(), containers: Object.values(manager.apps).filter((a) => a.container).length })],
  ['GET', /^\/api\/containers\/inspect$/, async (m, b, url) => {
    const i = await containers.inspect(url.searchParams.get('image') || '');
    return { name: i.name, digest: i.digest, platform: i.platform, platforms: i.platforms, size: i.size, layers: i.layers.length, created: i.created, config: i.config,
      ports: containers.ports({ container: { image: { exposed: i.config.exposed } } }) };
  }],
  ['POST', /^\/api\/containers\/prune$/, async () => containers.prune(manager.apps)],
  // conteneur depuis un dépôt Git : Dockerfile(s) et fichiers compose trouvés, sans garder de clone
  ['POST', /^\/api\/containers\/git-scan$/, async (m, b) => {
    const tmp = path.join(HOME, 'tmp', `scan-${crypto.randomBytes(4).toString('hex')}`);
    const r = await git.scan(b.url, { branch: b.branch || null, tmp, read: (files) => dockerfile.detect(files).dockerfiles.slice(0, 5) });
    const found = dockerfile.detect(r.files);
    return {
      url: r.url, branch: r.branch, commit: r.commit,
      dockerfiles: found.dockerfiles.slice(0, 30).map((f) => {
        // dossier de build proposé : celui du Dockerfile (monorepo : api/Dockerfile), sauf dossiers « docker/ », « deploy/ »… (racine)
        const dir = path.posix.dirname(f);
        const context = dir === '.' || /^(\.?docker|dockerfiles|deploy|build|ci|infra|\.devcontainer|\.github)$/i.test(path.posix.basename(dir)) ? '.' : dir;
        return { path: f, context, ...(r.contents[f] != null ? dockerfile.summary(r.contents[f]) : {}) };
      }),
      composes: found.composes.slice(0, 30),
    };
  }],
  // dossiers du téléphone, pour en monter un dans un conteneur
  ['GET', /^\/api\/host\/dirs$/, async (m, b, url) => hostfs.list(url.searchParams.get('path'))],
  ['POST', /^\/api\/host\/dirs$/, async (m, b) => hostfs.mkdir(b.parent, b.name)],
  // terminal interactif (vrai pseudo-terminal) : téléphone, app ou conteneur
  ['GET', /^\/api\/terminals$/, async () => ({ available: terminals.available(), sessions: terminals.list() })],
  ['POST', /^\/api\/terminals$/, async (m, b) => terminals.create(b)],
  ['POST', /^\/api\/terminals\/([^/]+)\/input$/, async (m, b) => terminals.input(m[1], b.data)],
  ['POST', /^\/api\/terminals\/([^/]+)\/resize$/, async (m, b) => terminals.resize(m[1], b.cols, b.rows)],
  ['DELETE', /^\/api\/terminals\/([^/]+)$/, async (m) => terminals.close(m[1])],
  ['GET', /^\/api\/apps$/, async () => manager.list()],
  ['POST', /^\/api\/apps$/, async (m, b) => manager.add(b)],
  ['POST', /^\/api\/update-all$/, async () => {
    const out = {};
    for (const n of Object.keys(manager.apps)) {
      const a = manager.apps[n];
      if (!a.repo && !(a.source && a.source.type !== 'archive')) continue;
      try { out[n] = await manager.update(n); } catch (e) { out[n] = { error: e.message }; }
    }
    return out;
  }],
  ['GET', /^\/api\/languages$/, async () => require('./toolchains').list()],
  ['POST', /^\/api\/languages\/([a-z]+)\/install$/, async (m) => { const j = require('./toolchains').install(m[1]); return { id: j.id }; }],
  ['GET', /^\/api\/languages\/jobs\/([a-f0-9]+)$/, async (m, b, url) => require('./toolchains').jobOutput(m[1], url.searchParams.get('from') || 0)],
  ['GET', /^\/api\/postgres$/, async () => postgres.status()],
  ['POST', /^\/api\/postgres\/start$/, async () => { await postgres.ensure(); return postgres.status(); }],
  ['POST', /^\/api\/shutdown$/, async () => { setTimeout(() => shutdown('API'), 100); return { ok: true }; }],
  // --- connexion Git ---
  ['GET', /^\/api\/git\/accounts$/, async () => ({ accounts: credentials.publicAccounts() })],
  ['POST', /^\/api\/git\/accounts$/, async (m, b) => credentials.addAccount(b)],
  ['DELETE', /^\/api\/git\/accounts\/([^/]+)$/, async (m) => { credentials.removeAccount(m[1]); return { ok: true }; }],
  ['GET', /^\/api\/git\/repos$/, async () => credentials.githubRepos()],
  ['POST', /^\/api\/git\/probe$/, async (m, b) => git.probe(b.url)],
  // identité des commits faits depuis le téléphone
  ['GET', /^\/api\/git\/author$/, async () => ({ ...git.author(), custom: !!settings.get('gitAuthor') })],
  ['PUT', /^\/api\/git\/author$/, async (m, b) => {
    const name = String(b.name || '').trim(); const email = String(b.email || '').trim();
    if (!name && !email) { settings.set('gitAuthor', null); return { ...git.author(), custom: false }; }
    if (!name || !/^[^\s@<>]+@[^\s@<>]+$/.test(email)) throw Object.assign(new Error('Nom et adresse e-mail valides requis'), { status: 400 });
    settings.set('gitAuthor', { name: name.slice(0, 100), email: email.slice(0, 200) });
    return { ...git.author(), custom: true };
  }],
  // --- alertes externes (Telegram, Discord, ntfy, webhook) ---
  ['GET', /^\/api\/alerts$/, async () => alerts.view()],
  ['PUT', /^\/api\/alerts$/, async (m, b) => alerts.update(b)],
  ['POST', /^\/api\/alerts\/test$/, async () => alerts.test()],
  // --- journal du démon ---
  ['GET', /^\/api\/daemon\/logs$/, async (m, b, url) => ({
    lines: log.read({ lines: Number(url.searchParams.get('lines')) || 300, level: url.searchParams.get('level') || 'debug', q: url.searchParams.get('q') || '' }),
  })],
  ['DELETE', /^\/api\/daemon\/logs$/, async () => { log.clear(); log.info('démon', 'Journal vidé'); return { ok: true }; }],
  // --- réseau ---
  ['GET', /^\/api\/network$/, async () => network.list()],
  ['POST', /^\/api\/network\/shares$/, async (m, b) => network.add(b)],
  ['PATCH', /^\/api\/network\/shares\/([^/]+)$/, async (m, b) => network.update(m[1], b)],
  ['DELETE', /^\/api\/network\/shares\/([^/]+)$/, async (m) => { await network.remove(m[1]); return { ok: true }; }],
  ['GET', /^\/api\/apps\/([^/]+)$/, async (m) => manager.view(m[1])],
  ['PATCH', /^\/api\/apps\/([^/]+)$/, async (m, b) => manager.update_config(m[1], b)],
  ['DELETE', /^\/api\/apps\/([^/]+)$/, async (m, b, url) => { await removeApp(m[1], url.searchParams.get('files') === '1'); return { ok: true }; }],
  ['GET', /^\/api\/apps\/([^/]+)\/history$/, async (m, b, url) => { manager.get(m[1]); return history.series(m[1], url.searchParams.get('range') || '24h'); }],
  // --- bases SQLite de l'app (mêmes réponses que l'explorateur PostgreSQL) ---
  ['GET', /^\/api\/apps\/([^/]+)\/sqlite$/, async (m, b, url) => {
    const dir = manager.get(m[1]).dir;
    const list = sqlite.files(dir);
    if (!list.length) return { files: [], tables: [] };
    return sqlite.tables(dir, url.searchParams.get('file') || list[0].path);
  }],
  ['GET', /^\/api\/apps\/([^/]+)\/sqlite\/rows$/, async (m, b, url) => {
    const s = url.searchParams;
    return sqlite.rows(manager.get(m[1]).dir, s.get('file'), s.get('table'), { offset: s.get('offset'), limit: s.get('limit'), sort: s.get('sort'), desc: s.get('desc') === '1', q: s.get('q') });
  }],
  ['POST', /^\/api\/apps\/([^/]+)\/sqlite\/rows$/, async (m, b, url) => sqlite.insert(manager.get(m[1]).dir, url.searchParams.get('file') || b.file, b.table, b.values)],
  ['PATCH', /^\/api\/apps\/([^/]+)\/sqlite\/rows$/, async (m, b, url) => sqlite.update(manager.get(m[1]).dir, url.searchParams.get('file') || b.file, b.table, b.key, b.values)],
  ['DELETE', /^\/api\/apps\/([^/]+)\/sqlite\/rows$/, async (m, b, url) => sqlite.remove(manager.get(m[1]).dir, url.searchParams.get('file') || b.file, b.table, b.key)],
  ['POST', /^\/api\/apps\/([^/]+)\/sqlite\/query$/, async (m, b, url) => {
    const r = sqlite.query(manager.get(m[1]).dir, url.searchParams.get('file') || b.file, b.sql, { readOnly: !!b.readOnly });
    if (!b.readOnly && r.results.some((x) => !['SELECT', 'PRAGMA', 'EXPLAIN', 'WITH'].includes(x.command))) manager.sys(m[1], `SQL (SQLite) exécuté depuis la console : ${String(b.sql).replace(/\s+/g, ' ').slice(0, 200)}`);
    return r;
  }],
  // --- assistant IA ---
  ['GET', /^\/api\/apps\/([^/]+)\/ai\/context$/, async (m) => { const c = ai.context(manager, m[1]); return { info: c.info, files: c.files.map((f) => f.file), logChars: c.logs.length }; }],
  ['POST', /^\/api\/apps\/([^/]+)\/ai\/diagnose$/, async (m) => ai.diagnose(manager, m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/ai\/apply$/, async (m, b) => {
    const r = ai.apply(manager, m[1], b);
    if (b.restart && manager.runtime(m[1]).status === 'running') await manager.restart(m[1]);
    return r;
  }],
  ['POST', /^\/api\/apps\/([^/]+)\/rollback$/, async (m) => manager.rollback(m[1])],
  ['GET', /^\/api\/apps\/([^/]+)\/icon$/, async (m) => manager.icon(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/health$/, async (m) => { manager.get(m[1]); return manager.probeHealth(m[1]); }],
  ['GET', /^\/api\/apps\/([^/]+)\/webhook$/, async (m) => webhooks.info(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/webhook$/, async (m) => webhooks.enable(m[1])],
  ['DELETE', /^\/api\/apps\/([^/]+)\/webhook$/, async (m) => webhooks.disable(m[1])],
  // --- accès depuis Internet (tunnels Cloudflare) ---
  ['GET', /^\/api\/tunnels$/, async () => tunnels.list()],
  ['PUT', /^\/api\/tunnels\/([^/]+)$/, async (m, b) => {
    if (m[1] === HOOK_KEY) throw Object.assign(new Error('Tunnel réservé aux webhooks'), { status: 400 });
    manager.get(m[1]);
    return tunnels.set(m[1], { app: m[1], password: b.password, enabled: b.enabled !== false, mode: b.mode, token: b.token, hostname: b.hostname });
  }],
  ['DELETE', /^\/api\/tunnels\/([^/]+)$/, async (m) => { await tunnels.remove(m[1]); return { ok: true }; }],
  // --- sauvegardes ---
  ['GET', /^\/api\/backups$/, async () => ({ backups: backup.list(), cloud: cloud.view().configured, auto: autoFull.view(), ...full.view() })],
  // sauvegarde complète de la semaine : { on, send, network: wifi | any } ; POST : renvoyer tout de suite
  ['PUT', /^\/api\/backups\/auto$/, async (m, b) => autoFull.update(b)],
  ['POST', /^\/api\/backups\/auto$/, async () => autoFull.retry()],
  ['POST', /^\/api\/backups$/, async (m, b) => (b.full ? { job: full.create({ cloud: !!b.cloud }) } : backup.create({ secrets: b.secrets !== false, databases: b.databases !== false }))],
  // sauvegarde ou restauration complète en cours : suivie par GET /api/backups
  ['DELETE', /^\/api\/backups\/job$/, async () => full.cancel()],
  // état d'avant la dernière restauration : y revenir, ou l'effacer
  ['GET', /^\/api\/backups\/previous$/, async () => ({ size: full.previousSize() })],
  ['POST', /^\/api\/backups\/previous$/, async () => full.rollback()],
  ['DELETE', /^\/api\/backups\/previous$/, async (m, b, url) => full.forget({ previous: url.searchParams.get('files') === '1' })],
  ['GET', /^\/api\/backups\/([^/]+)$/, async (m) => (backup.isFull(m[1]) ? full.preview(backup.file(m[1])) : backup.preview(m[1]))],
  ['DELETE', /^\/api\/backups\/([^/]+)$/, async (m) => { backup.remove(m[1]); return { ok: true }; }],
  ['POST', /^\/api\/backups\/([^/]+)\/restore$/, async (m, b) => (backup.isFull(m[1]) ? { job: await full.restore(backup.file(m[1]), { mode: b.mode, clone: !!b.clone }) } : backup.restore(m[1], { overwriteDatabases: !!b.overwriteDatabases }))],
  ['POST', /^\/api\/apps\/([^/]+)\/start$/, async (m, b) => { power.manualStart(m[1]); return (await sync.acquire(sync.keyOf(m[1]), { network: b.network })) || manager.start(m[1]); }],
  ['POST', /^\/api\/apps\/([^/]+)\/stop$/, async (m) => manager.stop(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/restart$/, async (m, b) => (await sync.acquire(sync.keyOf(m[1]), { network: b.network })) || manager.restart(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/install$/, async (m) => { await manager.installDeps(m[1]); return { ok: true }; }],
  ['POST', /^\/api\/apps\/([^/]+)\/reinstall$/, async (m) => { await manager.reinstall(m[1]); return manager.view(m[1]); }],
  ['POST', /^\/api\/apps\/([^/]+)\/recreate$/, async (m) => { await manager.recreateContainer(m[1]); return manager.view(m[1]); }],
  ['POST', /^\/api\/apps\/([^/]+)\/update$/, async (m, b) => manager.update(m[1], { force: !!b.force, keepLocal: !!b.keepLocal, upload: b.upload || null })],
  // --- modules natifs : diagnostic et remplacement ---
  ['GET', /^\/api\/apps\/([^/]+)\/native$/, async (m) => manager.nativeInfo(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/native$/, async (m, b) => manager.nativeFix(m[1], b.from)],
  // --- Git en écriture ---
  ['GET', /^\/api\/apps\/([^/]+)\/git\/diff$/, async (m, b, url) => manager.gitDiff(m[1], url.searchParams.get('file'))],
  ['POST', /^\/api\/apps\/([^/]+)\/git\/commit$/, async (m, b) => manager.gitCommit(m[1], { message: b.message, files: b.files, push: !!b.push })],
  ['POST', /^\/api\/apps\/([^/]+)\/git\/push$/, async (m) => manager.gitPush(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/git\/sync$/, async (m) => manager.gitSync(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/git\/discard$/, async (m, b) => manager.gitDiscard(m[1], b.file)],
  ['POST', /^\/api\/apps\/([^/]+)\/git\/stash$/, async (m, b) => manager.gitStash(m[1], b.op || 'push', b.message)],
  ['POST', /^\/api\/apps\/([^/]+)\/git\/init$/, async (m) => manager.gitInit(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/git\/publish$/, async (m, b) => manager.gitPublish(m[1], { url: b.url, github: b.github, private: b.private !== false })],
  // --- tâches planifiées ---
  ['GET', /^\/api\/apps\/([^/]+)\/tasks$/, async (m) => scheduler.list(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/tasks$/, async (m, b) => scheduler.add(m[1], b)],
  ['PATCH', /^\/api\/apps\/([^/]+)\/tasks\/([a-f0-9]+)$/, async (m, b) => scheduler.update(m[1], m[2], b)],
  ['DELETE', /^\/api\/apps\/([^/]+)\/tasks\/([a-f0-9]+)$/, async (m) => scheduler.remove(m[1], m[2])],
  ['POST', /^\/api\/apps\/([^/]+)\/tasks\/([a-f0-9]+)\/run$/, async (m, b, url) => {
    const p = scheduler.run(m[1], m[2]);
    if (url.searchParams.get('wait') === '1') return p;
    p.catch(() => {});
    return { started: true };
  }],
  ['POST', /^\/api\/apps\/([^/]+)\/tasks\/([a-f0-9]+)\/kill$/, async (m) => { scheduler.task(m[1], m[2]); return scheduler.kill(m[2]); }],
  ['POST', /^\/api\/apps\/([^/]+)\/check$/, async (m) => manager.checkUpdates(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/checkout$/, async (m, b) => manager.checkout(m[1], b.branch)],
  ['GET', /^\/api\/apps\/([^/]+)\/diag$/, async (m) => {
    const v = manager.view(m[1]);
    const ports = v.ports.length ? v.ports.map((p) => p.port) : v.port ? [v.port] : [];
    return require('./diag').diagnose({ app: m[1], ports, pid: v.pid, pgPid: postgres.child && postgres.child.pid });
  }],
  ['GET', /^\/api\/apps\/([^/]+)\/exec$/, async (m) => manager.terminalInfo(m[1])],
  ['POST', /^\/api\/apps\/([^/]+)\/exec$/, async (m, b) => manager.runCommand(m[1], b.command, { pause: typeof b.pause === 'boolean' ? b.pause : undefined })],
  ['GET', /^\/api\/apps\/([^/]+)\/exec\/([a-f0-9]+)$/, async (m, b, url) => manager.jobOutput(m[1], m[2], url.searchParams.get('from') || 0)],
  ['POST', /^\/api\/apps\/([^/]+)\/exec\/([a-f0-9]+)\/input$/, async (m, b) => manager.jobInput(m[1], m[2], b.data, !!b.eof)],
  ['POST', /^\/api\/apps\/([^/]+)\/exec\/([a-f0-9]+)\/kill$/, async (m) => manager.jobKill(m[1], m[2])],
  // --- fichiers de l'app (explorateur et éditeur) ---
  ['GET', /^\/api\/apps\/([^/]+)\/files$/, async (m, b, url) => files.read(manager.get(m[1]).dir, url.searchParams.get('path'))],
  ['GET', /^\/api\/apps\/([^/]+)\/files\/search$/, async (m, b, url) => files.search(manager.get(m[1]).dir, url.searchParams.get('q'))],
  ['PUT', /^\/api\/apps\/([^/]+)\/files$/, async (m, b, url) => {
    const r = files.write(manager.get(m[1]).dir, url.searchParams.get('path'), b);
    manager.sys(m[1], `${r.type === 'dir' ? 'Dossier créé' : r.created ? 'Fichier créé' : 'Fichier modifié'} : ${r.path}`);
    if (b.restart && manager.apps[m[1]] && manager.runtime(m[1]).status === 'running') await manager.restart(m[1]);
    return r;
  }],
  // vérification du code en cours d'édition (non enregistré) : erreurs et avertissements par ligne
  ['POST', /^\/api\/apps\/([^/]+)\/lint$/, async (m, b) => lint.check(manager.get(m[1]).dir, b.path, b.content)],
  ['PATCH', /^\/api\/apps\/([^/]+)\/files$/, async (m, b, url) => {
    const r = files.rename(manager.get(m[1]).dir, url.searchParams.get('path'), b.to);
    manager.sys(m[1], `Renommé : ${url.searchParams.get('path')} → ${r.path}`);
    return r;
  }],
  ['DELETE', /^\/api\/apps\/([^/]+)\/files$/, async (m, b, url) => {
    const r = files.remove(manager.get(m[1]).dir, url.searchParams.get('path'));
    manager.sys(m[1], `Supprimé : ${r.path}`);
    return r;
  }],
  // --- explorateur de la base PostgreSQL de l'app ---
  ['GET', /^\/api\/apps\/([^/]+)\/db$/, async (m) => dbx.tables(manager.get(m[1]))],
  ['GET', /^\/api\/apps\/([^/]+)\/db\/rows$/, async (m, b, url) => {
    const s = url.searchParams;
    return dbx.rows(manager.get(m[1]), s.get('schema') || 'public', s.get('table'), { offset: s.get('offset'), limit: s.get('limit'), sort: s.get('sort'), desc: s.get('desc') === '1', q: s.get('q') });
  }],
  ['POST', /^\/api\/apps\/([^/]+)\/db\/rows$/, async (m, b) => dbx.insert(manager.get(m[1]), b.schema || 'public', b.table, b.values)],
  ['PATCH', /^\/api\/apps\/([^/]+)\/db\/rows$/, async (m, b) => dbx.update(manager.get(m[1]), b.schema || 'public', b.table, b.key, b.values)],
  ['DELETE', /^\/api\/apps\/([^/]+)\/db\/rows$/, async (m, b) => dbx.remove(manager.get(m[1]), b.schema || 'public', b.table, b.key)],
  ['POST', /^\/api\/apps\/([^/]+)\/db\/query$/, async (m, b) => {
    const r = await dbx.query(manager.get(m[1]), b.sql, { readOnly: !!b.readOnly });
    if (!b.readOnly && r.results.some((x) => !['SELECT', 'SHOW', 'EXPLAIN'].includes(x.command))) manager.sys(m[1], `SQL exécuté depuis la console : ${String(b.sql).replace(/\s+/g, ' ').slice(0, 200)}`);
    return r;
  }],
  ['GET', /^\/api\/apps\/([^/]+)\/git$/, async (m) => manager.gitInfo(m[1])],
  ['GET', /^\/api\/apps\/([^/]+)\/logs$/, async (m, b, url) => ({ logs: manager.readLogs(m[1], Number(url.searchParams.get('lines')) || 200) })],
  ['DELETE', /^\/api\/apps\/([^/]+)\/logs$/, async (m) => { manager.clearLogs(m[1]); return { ok: true }; }],
];

const server = http.createServer(async (req, res) => {
  let url; try { url = new URL(req.url, 'http://localhost'); } catch (_) { return send(res, 400, { error: 'Adresse invalide' }); }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return send(res, 200, fs.readFileSync(UI), 'text/html; charset=utf-8');
  }
  // bibliothèques de l'interface (xterm.js pour le terminal), servies depuis node_modules
  if (req.method === 'GET' && VENDOR[url.pathname]) {
    try { return send(res, 200, fs.readFileSync(VENDOR[url.pathname][0]), VENDOR[url.pathname][1]); } catch (_) { return send(res, 404, { error: 'Introuvable' }); }
  }
  if (selftest && url.pathname === '/selftest') return send(res, 200, selftest.state());
  if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Introuvable' });
  const client = clientOf(req);
  const wait = blocked(client);
  if (wait) {
    res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
    return send(res, 429, { error: `Trop de tentatives avec un mauvais token : réessayez dans ${Math.ceil(wait / 60e3)} min` });
  }
  // QR code scanné par un autre appareil : seule demande sans token, protégée par un code à usage unique
  if (req.method === 'POST' && url.pathname === '/api/pair') {
    try { const b = JSON.parse((await readRaw(req, 8192)).toString('utf8')); return send(res, 200, devices.pairedBy(b && typeof b === 'object' ? b : {})); } catch (e) { return send(res, e.status || 400, { error: e.status ? e.message : 'Demande invalide' }); }
  }
  if (!authorized(req, url)) {
    // sans token (page ouverte avant de l'avoir saisi) : refusé, mais ce n'est pas un essai de token
    if (!req.headers.authorization && !url.searchParams.has('key') && !url.searchParams.has('token')) return send(res, 401, { error: 'Token requis' });
    failed(client);
    log.warn('api', `Token refusé : ${req.method} ${url.pathname} depuis ${client}`);
    return send(res, 401, { error: 'Token invalide' });
  }

  const from = devices.caller(req); // appareil lié qui nous joint : sa liaison est notée

  // --- réponses non JSON : flux en direct, téléchargement et envoi de fichiers ---
  try {
    if (req.method === 'GET' && url.pathname === '/api/stream') return stream(req, res, null);
    let mm = url.pathname.match(/^\/api\/terminals\/([^/]+)\/stream$/);
    if (req.method === 'GET' && mm) return terminals.stream(decodeURIComponent(mm[1]), req, res);
    mm = url.pathname.match(/^\/api\/apps\/([^/]+)\/logs\/stream$/);
    if (req.method === 'GET' && mm) return stream(req, res, decodeURIComponent(mm[1]), Number(url.searchParams.get('lines')) || 300);
    mm = url.pathname.match(/^\/api\/backups\/([^/]+)\/download$/);
    if (req.method === 'GET' && mm) {
      const file = backup.file(decodeURIComponent(mm[1]));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${path.basename(file)}"`, 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'no-store' });
      return fs.createReadStream(file).pipe(res);
    }
    // synchronisation : inventaires (gros JSON) et morceaux de fichiers
    mm = req.method === 'POST' && url.pathname.match(/^\/api\/sync\/units\/([^/]+)\/(op|chunks\/get|chunks\/put)$/);
    if (mm) {
      const key = decodeURIComponent(mm[1]); const buf = await readRaw(req, 64 * 1024 * 1024);
      if (mm[2] === 'op') return send(res, 200, await sync.serve(key, JSON.parse(buf.toString('utf8')), from));
      const unit = sync.guest(key, url.searchParams.get('id'));
      if (mm[2] === 'chunks/put') return send(res, 200, { received: await unit.putChunks(buf) });
      return send(res, 200, await unit.getChunks(JSON.parse(buf.toString('utf8')).list), 'application/octet-stream');
    }
    if (req.method === 'POST' && url.pathname === '/api/uploads') {
      const buf = await readRaw(req, 300 * 1024 * 1024);
      return send(res, 200, manager.saveUpload(buf, url.searchParams.get('name') || ''));
    }
    // déploiement depuis l'ordinateur (stackdroid deploy) : archive du dossier → nouvelle app ou mise à jour
    if (req.method === 'POST' && url.pathname === '/api/deploy') {
      const buf = await readRaw(req, 300 * 1024 * 1024);
      const name = String(url.searchParams.get('name') || '');
      const up = manager.saveUpload(buf, url.searchParams.get('file') || 'deploy.tar.gz');
      const existing = manager.apps[name];
      if (existing) {
        if (!existing.source || existing.source.type !== 'archive') return send(res, 409, { error: `« ${name} » existe déjà et ne vient pas d'un déploiement (archive) : choisissez un autre nom` });
        const r = await manager.update(name, { upload: up.id });
        log.info('déploiement', `${name} mise à jour depuis ${(req.socket.remoteAddress || '').replace(/^::ffff:/, '')} (${Math.round(buf.length / 1024)} Ko)`);
        return send(res, 200, { created: false, ...r, app: manager.view(name) });
      }
      const opts = { name, archive: up.id, archiveName: 'stackdroid deploy', start: url.searchParams.get('start') !== '0', autostart: true };
      for (const k of ['script', 'build', 'port']) if (url.searchParams.get(k)) opts[k] = url.searchParams.get(k);
      const app = await manager.add(opts);
      log.info('déploiement', `${name} créée depuis ${(req.socket.remoteAddress || '').replace(/^::ffff:/, '')} (${Math.round(buf.length / 1024)} Ko)`);
      return send(res, 200, { created: true, app });
    }
    if (req.method === 'POST' && url.pathname === '/api/backups/upload') {
      return send(res, 200, await backup.importFile((tmp) => pipeline(req, fs.createWriteStream(tmp, { mode: 0o600 }))));
    }
  } catch (err) {
    return send(res, err.status || 500, { error: err.message, ...(typeof err.code === 'string' ? { code: err.code } : {}) });
  }

  for (const [method, re, handler] of routes) {
    if (method !== req.method) continue;
    const m = url.pathname.match(re);
    if (!m) continue;
    try {
      if (m[1]) m[1] = decodeURIComponent(m[1]);
      const body = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) ? await readBody(req) : {};
      if (req.method !== 'GET') log.debug('api', `${req.method} ${url.pathname} (${(req.socket.remoteAddress || '').replace(/^::ffff:/, '')})`);
      return send(res, 200, await handler(m, body, url, from));
    } catch (err) {
      if (!err.status || err.status >= 500) log.error('api', `${req.method} ${url.pathname} : ${err.message}`);
      else log.warn('api', `${req.method} ${url.pathname} : ${err.message}`);
      return send(res, err.status || 500, { error: err.message, ...(err.code === 'METERED' ? { code: err.code, last: err.last, peer: err.peer, stale: err.stale } : {}) });
    }
  }
  send(res, 404, { error: 'Route inconnue' });
});

/**
 * Server-Sent Events. Sans app : changements d'état et événements (l'interface se rafraîchit aussitôt).
 * Avec app : ses logs en direct (les dernières lignes d'abord).
 */
function stream(req, res, app, lines) {
  if (app) manager.get(app);
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.socket.setNoDelay(true);
  const write = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const offs = [];
  const on = (ev, fn) => { bus.on(ev, fn); offs.push(() => bus.off(ev, fn)); };
  if (app) {
    write('init', manager.readLogs(app, lines));
    // regroupement : au plus une écriture toutes les 100 ms (une app bavarde ne sature pas l'interface)
    let pending = ''; let t = null;
    on('log', (name, text) => {
      if (name !== app) return;
      pending += text;
      if (!t) t = setTimeout(() => { t = null; const p = pending; pending = ''; write('log', p.length > 200000 ? p.slice(-200000) : p); }, 100);
    });
  } else {
    write('hello', { last: bus.seq });
    let t = null; const changed = new Set();
    on('change', (name) => {
      changed.add(name || '*');
      if (!t) t = setTimeout(() => { t = null; write('change', [...changed]); changed.clear(); }, 150);
    });
    on('event', (ev) => write('event', ev));
  }
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); offs.forEach((f) => f()); });
}

let closing = false;
async function shutdown(reason, again = false) {
  if (closing) return;
  closing = true;
  log.info('démon', `Arrêt (${reason}), arrêt des apps et des partages…`);
  server.close();
  backup.stop();
  updater.stop();
  full.stop();
  autoFull.stop();
  scheduler.stop();
  power.stop();
  sync.stop();
  devices.unwatch();
  link.stop();
  history.stop();
  await statusPage.close().catch(() => {});
  await proxy.close().catch(() => {});
  await tunnels.shutdown().catch(() => {});
  await webhooks.close().catch(() => {});
  await network.shutdown();
  terminals.shutdown();
  await manager.shutdown();
  try { if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_FILE); } catch (_) { /* ignore */ }
  // l'app Android relance le démon toute seule ; ailleurs, il se relance lui-même
  if (again && !isAndroid) spawn(process.execPath, [__filename], { detached: true, stdio: 'ignore', env: process.env }).unref();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => {}); // survivre à la fermeture de la session Termux
process.on('uncaughtException', (e) => log.error('démon', `Exception non gérée : ${e.stack || e.message}`));
process.on('unhandledRejection', (e) => log.error('démon', `Promesse rejetée : ${e && (e.stack || e.message || e)}`));

// Dans l'app Android, un autre programme (ancienne version Termux, autre build de StackDroid…) peut
// déjà occuper le port : on prend le suivant libre et on l'écrit dans ui.json pour que l'app le trouve.
const UI_FILE = path.join(HOME, 'ui.json');
let port = cfg.port;
const maxPort = isAndroid ? cfg.port + 20 : cfg.port;
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && port < maxPort) {
    log.warn('démon', `Port ${port} déjà utilisé par un autre programme, essai sur ${port + 1}`);
    port += 1;
    return setTimeout(() => server.listen(port, cfg.host), 50);
  }
  log.error('démon', `Impossible d'écouter sur ${cfg.host}:${port} : ${err.message}`);
  process.exit(1);
});

server.once('listening', async () => {
  fs.writeFileSync(PID_FILE, String(process.pid));
  try { fs.writeFileSync(UI_FILE, JSON.stringify({ host: cfg.host, port, pid: process.pid }), { mode: 0o600 }); } catch (_) { /* ignore */ }
  log.info('démon', `v${pkg.version} démarré (pid ${process.pid}, node ${process.version}) sur http://${cfg.host}:${port}`);
  // une étape qui échoue (fichier abîmé, port pris…) n'empêche pas les suivantes
  const step = async (label, fn) => { try { await fn(); } catch (e) { log.error('démon', `Démarrage, ${label} : ${e.message}`); } };
  await step('restauration', () => full.finish());
  await step('webhooks', () => webhooks.listen());
  await step('liaison directe', () => link.start(port));
  await step('appareils liés', () => devices.watch());
  await step('synchronisation', () => sync.start());
  await step('apps', () => manager.boot());
  await step('stacks', () => stacks.boot());
  // services des stacks : démarrés dans l'ordre de leurs dépendances (en arrière-plan)
  for (const s of Object.values(stacks.stacks)) {
    if (s.state === 'ready' && s.order.some((svc) => { const a = manager.apps[`${s.name}-${svc}`.slice(0, 64)]; return a && a.autostart; })) stacks.start(s.name).catch((e) => log.warn('stacks', e.message));
  }
  await step('historique', () => history.start());
  await step('batterie', () => power.start());
  await step("page d'état", () => statusPage.apply());
  await step('proxy', () => proxy.apply());
  await step('tâches planifiées', () => scheduler.boot());
  await step('alertes', () => alerts.start());
  await step('partages Wi-Fi', () => network.boot());
  await step('tunnels', () => tunnels.boot());
  await step('sauvegardes', () => backup.schedule());
  await step('nouvelle version', () => updater.start());
  await step('sauvegardes', () => { backup.schedule(); autoFull.start(); });
  if (selftest) selftest.start(manager);
});
// envoi d'une sauvegarde de plusieurs Go : plus long que les 5 minutes permises par défaut
server.requestTimeout = 0;
server.listen(port, cfg.host);
