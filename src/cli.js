#!/usr/bin/env node
'use strict';
// CLI StackDroid : pilote le démon via son API HTTP locale.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { loadConfig, PID_FILE, DAEMON_LOG, LOGS_DIR } = require('./paths');

const cfg = loadConfig();
const C = process.stdout.isTTY
  ? { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', b: '\x1b[36m', d: '\x1b[2m', x: '\x1b[0m', B: '\x1b[1m' }
  : { g: '', r: '', y: '', b: '', d: '', x: '', B: '' };

const HELP = `${C.B}stackdroid${C.x} — serveurs Node.js en arrière-plan sur Android, avec Git

${C.B}Démon${C.x}
  stackdroid daemon start|stop|restart|status   Gérer le démon (lancé auto si besoin)
  stackdroid daemon logs [-n 100] [-f] [--level warn]   Journal du démon
  stackdroid ui                                  Ouvrir l'interface web (URL + token)

${C.B}Apps${C.x}
  stackdroid add <nom> <url-git|dossier> [options]
      --branch <b>      Branche à cloner
      --script "<cmd>"  Commande de lancement (défaut : auto, ex. "npm start")
      --build "<cmd>"   Commande de build après install/maj (ex. "npm run build")
      --port <n>        Variable PORT passée à l'app
      --env K=V         Variable d'environnement (répétable)
      --autostart       Lancer au démarrage du démon
      --auto-update <m> Vérifier les commits distants toutes les <m> minutes
      --no-install      Ne pas lancer npm install
      --start           Démarrer tout de suite
  stackdroid ls                                  Lister les apps
  stackdroid start|stop|restart <nom>
  stackdroid logs <nom> [-n 100] [-f]            Afficher (et suivre) les logs
  stackdroid install <nom>                       npm install
  stackdroid set <nom> clé=valeur ...            Modifier (script, build, port, autostart,
                                                autorestart, autoUpdate, env.CLE=val)
  stackdroid rm <nom> [--files]                  Supprimer (--files : efface le clone)
  stackdroid templates                           Modèles d'app prêts à l'emploi
  stackdroid new <nom> <modèle> [--port n]       Créer une app depuis un modèle (sans Git)
  stackdroid secret <nom> CLE=valeur ...         Secrets (masqués partout ; CLE= pour supprimer)
  stackdroid health <nom> [/chemin|off]          Contrôle de santé (redémarre l'app si elle ne répond plus)

${C.B}Connexion Git${C.x}
  stackdroid login [token] [--host github.com]   Enregistrer un token (dépôts privés en HTTPS)
  stackdroid logout [hôte]                       Oublier le token
  stackdroid accounts                            Comptes et clé SSH configurés
  stackdroid repos                               Lister vos dépôts GitHub
  stackdroid probe <url>                         Tester l'accès à un dépôt et voir ses branches

${C.B}Réseau${C.x} (accès depuis les autres appareils du Wi-Fi)
  stackdroid net                                 IP du téléphone, partages et connexions
  stackdroid share <nom> [--port n]              Exposer une app sur le réseau local
  stackdroid share --to <hôte:port> --port n     Relayer vers un autre appareil / service
  stackdroid share --ui                          Exposer l'interface StackDroid (port config+1)
  stackdroid unshare <nom|id>                    Fermer un partage
      --public                                  Accepter aussi les IP hors réseau local

${C.B}Git${C.x}
  stackdroid git <nom>                           Branche, état, derniers commits
  stackdroid check <nom>                         Y a-t-il des commits distants ?
  stackdroid update <nom>|--all                  git pull + npm install + build + restart
  stackdroid checkout <nom> <branche>            Changer de branche puis mettre à jour
  stackdroid rollback <nom>                      Revenir à la version d'avant la dernière mise à jour
  stackdroid webhook <nom> [off]                 Mise à jour instantanée à chaque push (webhook)

${C.B}Internet${C.x} (tunnel Cloudflare, adresse https publique, sans compte)
  stackdroid tunnel <nom> [--password p]         Ouvrir l'accès depuis Internet
  stackdroid tunnel <nom> off                    Le fermer
  stackdroid tunnels                             Lister les tunnels

${C.B}Déployer depuis l'ordinateur${C.x}
  stackdroid deploy [dossier] --to <lien> --name <app> [--script "<cmd>"] [--port n] [--no-start]
      <lien> : « Piloter StackDroid depuis un autre appareil » (http://ip:port/#token=…), ou
      STACKDROID_URL et STACKDROID_TOKEN. Crée l'app ou la met à jour (fichiers ignorés :
      node_modules, .git… et .stackdroidignore). Sans --to : le démon de cet appareil.

${C.B}Catalogue et stacks${C.x}
  stackdroid catalog                             Apps prêtes à installer (Uptime Kuma, n8n, Gitea…)
  stackdroid install <id> [--name nom]           Installer une app du catalogue
  stackdroid stack up <nom> [--file docker-compose.yml] [--var K=V]  Créer, lancer
  stackdroid stack ls | start|stop|restart|update|rm <nom> [--files]

${C.B}Sauvegarde${C.x}
  stackdroid backup [--online]                   Tout sauvegarder (chaque app s'arrête le temps de sa copie)
  stackdroid backup --light [--no-secrets]       Sauvegarde légère : réglages, petits fichiers, bases
  stackdroid backups                             Lister les sauvegardes (auto chaque jour)
  stackdroid restore <fichier|nom>               Ajouter les apps qui manquent
                     [--replace [--clone]]       Sauvegarde complète : tout remplacer (--clone : l'ancien appareil reste en service)
`;

// ---------- HTTP ----------
function request(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host, port: cfg.port, path: p, method,
      headers: { Authorization: `Bearer ${cfg.token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let json; try { json = JSON.parse(buf); } catch (_) { json = { error: buf }; }
        if (res.statusCode >= 400) reject(Object.assign(new Error(json.error || `HTTP ${res.statusCode}`), { http: res.statusCode }));
        else resolve(json);
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function alive() { try { await request('GET', '/api/info'); return true; } catch (_) { return false; } }

async function daemonStart(quiet) {
  if (await alive()) { if (!quiet) console.log(`${C.g}●${C.x} Démon déjà actif sur http://${cfg.host}:${cfg.port}`); return; }
  const out = fs.openSync(DAEMON_LOG, 'a');
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { detached: true, stdio: ['ignore', out, out] });
  child.unref();
  // jusqu'à 30 s : une machine chargée (runner, vieux téléphone) peut mettre plus de 5 s à démarrer
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) break; // planté : inutile d'attendre
    await sleep(100);
    if (await alive()) { if (!quiet) console.log(`${C.g}●${C.x} Démon démarré (pid ${child.pid}) — http://${cfg.host}:${cfg.port}`); return; }
  }
  throw new Error(`Le démon n'a pas démarré, voir ${DAEMON_LOG}`);
}

async function daemonStop() {
  if (!(await alive())) {
    try { process.kill(Number(fs.readFileSync(PID_FILE, 'utf8')), 'SIGTERM'); } catch (_) { /* rien */ }
    console.log('Démon déjà arrêté'); return;
  }
  const { pid } = await request('GET', '/api/info');
  await request('POST', '/api/shutdown');
  for (let i = 0; i < 100 && (await alive()); i++) await sleep(100);
  // l'API ne répond plus, mais le démon arrête encore les apps et PostgreSQL : on attend sa fin
  const running = () => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
  for (let i = 0; i < 300 && running(); i++) await sleep(100);
  console.log(`${C.r}●${C.x} Démon arrêté (apps arrêtées)`);
}

const api = async (method, p, body) => { await daemonStart(true); return request(method, p, body); };
const enc = encodeURIComponent;
/** Suit une sauvegarde ou une restauration complète jusqu'à sa fin. */
async function followJob() {
  let last = '';
  for (;;) {
    const { job } = await request('GET', '/api/backups');
    if (!job) throw new Error('Opération interrompue (démon redémarré)');
    if (job.state === 'error') throw new Error(job.error);
    if (job.state === 'done') return job;
    if (job.step !== last) { last = job.step; console.log(`${C.d}  ${last}…${C.x}`); }
    await sleep(500);
  }
}

// ---------- affichage ----------
function dur(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
  return `${Math.floor(s / 86400)}j${Math.floor((s % 86400) / 3600)}h`;
}
function badge(st) {
  const col = { running: C.g, crashed: C.r, restarting: C.y, stopped: C.d }[st] || '';
  return `${col}● ${st}${C.x}`;
}
function printApps(apps) {
  if (!apps.length) { console.log('Aucune app. Ajoutez-en une : stackdroid add <nom> <url-git>'); return; }
  const rows = apps.map((a) => [a.name, badge(a.status) + (a.busy ? ` ${C.y}(${a.busy}…${a.progress == null ? '' : ` ${a.progress} %`})${C.x}` : ''), a.pid || '-',
    (a.ports && a.ports.length ? a.ports.map((p) => p.port).join(',') : a.port) || '-', a.status === 'running' ? dur(a.uptime) : '-',
    a.stats ? `${a.stats.cpu}%` : '-', a.stats ? `${Math.round(a.stats.rssMb)} Mo` : '-', a.branch || '-', a.script]);
  const head = ['NOM', 'ÉTAT', 'PID', 'PORT', 'UPTIME', 'CPU', 'MÉM', 'BRANCHE', 'COMMANDE'];
  const strip = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => strip(r[i]).length)));
  const line = (r) => r.map((c, i) => String(c) + ' '.repeat(w[i] - strip(c).length)).join('  ');
  console.log(C.B + line(head) + C.x);
  rows.forEach((r) => console.log(line(r)));
}

// ---------- arguments ----------
function parseArgs(argv) {
  const pos = []; const opt = { env: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-')) { pos.push(a); continue; }
    const key = a.replace(/^-+/, '');
    const next = () => { if (i + 1 >= argv.length) throw new Error(`Valeur manquante pour ${a}`); return argv[++i]; };
    switch (key) {
      case 'branch': case 'b': opt.branch = next(); break;
      case 'script': case 's': opt.script = next(); break;
      case 'build': opt.build = next(); break;
      case 'port': case 'p': opt.port = Number(next()); break;
      case 'env': case 'e': { const [k, ...v] = next().split('='); opt.env[k] = v.join('='); break; }
      case 'auto-update': opt.autoUpdate = Number(next()); break;
      case 'n': case 'lines': opt.lines = Number(next()); break;
      case 'autostart': opt.autostart = true; break;
      case 'no-install': opt.install = false; break;
      case 'no-autorestart': opt.autorestart = false; break;
      case 'start': opt.start = true; break;
      case 'files': opt.files = true; break;
      case 'f': case 'follow': opt.follow = true; break;
      case 'all': opt.all = true; break;
      case 'host': opt.host = next(); break;
      case 'level': opt.level = next(); break;
      case 'to': opt.to = next(); break;
      case 'name': opt.name = next(); break;
      case 'token': opt.token = next(); break;
      case 'file': opt.file = next(); break;
      case 'var': { const [k, ...v] = next().split('='); (opt.vars = opt.vars || {})[k] = v.join('='); break; }
      case 'no-start': opt.noStart = true; break;
      case 'ui': opt.ui = true; break;
      case 'public': opt.public = true; break;
      case 'password': opt.password = next(); break;
      case 'no-secrets': opt.secrets = false; break;
      case 'light': opt.light = true; break;
      case 'online': opt.online = true; break;
      case 'replace': opt.replace = true; break;
      case 'clone': opt.clone = true; break;
      case 'overwrite-db': opt.overwriteDatabases = true; break;
      case 'h': case 'help': opt.help = true; break;
      default: throw new Error(`Option inconnue : ${a}`);
    }
  }
  return { pos, opt };
}

function need(v, what) { if (!v) throw new Error(`Argument manquant : ${what}\n(stackdroid help)`); return v; }

// un chemin existant = dossier local ; sinon le démon normalise l'URL (user/repo, github.com/…, https)
const looksLikeGit = (s) => /^(https?|ssh|git):\/\/|^git@/.test(s) || !fs.existsSync(s);

function ask(question) {
  const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a.trim()); }));
}

async function followLogs(name, lines) {
  const file = path.join(LOGS_DIR, `${name}.log`);
  const { logs } = await api('GET', `/api/apps/${enc(name)}/logs?lines=${lines}`);
  process.stdout.write(logs.endsWith('\n') ? logs : logs + '\n');
  let pos = fs.existsSync(file) ? fs.statSync(file).size : 0;
  console.log(`${C.d}— suivi des logs (Ctrl+C pour quitter) —${C.x}`);
  setInterval(() => {
    if (!fs.existsSync(file)) return;
    const size = fs.statSync(file).size;
    if (size < pos) pos = 0; // rotation / effacement
    if (size === pos) return;
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(size - pos);
    fs.readSync(fd, buf, 0, buf.length, pos); fs.closeSync(fd);
    pos = size; process.stdout.write(buf.toString('utf8'));
  }, 500);
}

// ---------- main ----------
async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const [cmd, a1, a2] = pos;
  if (!cmd || opt.help || cmd === 'help') { console.log(HELP); return; }

  switch (cmd) {
    case 'daemon': {
      const sub = a1 || 'status';
      if (sub === 'start') return daemonStart();
      if (sub === 'stop') return daemonStop();
      if (sub === 'restart') { await daemonStop(); return daemonStart(); }
      if (sub === 'logs') {
        const lv = { debug: 0, info: 1, warn: 2, error: 3 }; const min = lv[opt.level] ?? 0;
        const color = (l) => (/ ERROR /.test(l) ? C.r : / WARN /.test(l) ? C.y : / DEBUG /.test(l) ? C.d : '') + l + C.x;
        const keep = (l) => { const m = l.split(/\s+/)[1]; return (lv[(m || '').toLowerCase()] ?? 1) >= min; };
        const fileLines = () => { try { return fs.readFileSync(DAEMON_LOG, 'utf8').split('\n').filter(Boolean); } catch (_) { return []; } };
        fileLines().filter(keep).slice(-(opt.lines || 100)).forEach((l) => console.log(color(l)));
        if (!opt.follow) return;
        let pos = fs.existsSync(DAEMON_LOG) ? fs.statSync(DAEMON_LOG).size : 0; let rest = '';
        console.log(`${C.d}— suivi du journal (Ctrl+C pour quitter) —${C.x}`);
        setInterval(() => {
          if (!fs.existsSync(DAEMON_LOG)) return;
          const size = fs.statSync(DAEMON_LOG).size; if (size < pos) pos = 0; if (size === pos) return;
          const fd = fs.openSync(DAEMON_LOG, 'r'); const buf = Buffer.alloc(size - pos);
          fs.readSync(fd, buf, 0, buf.length, pos); fs.closeSync(fd); pos = size;
          const parts = (rest + buf.toString('utf8')).split('\n'); rest = parts.pop();
          parts.filter(Boolean).filter(keep).forEach((l) => console.log(color(l)));
        }, 500);
        return new Promise(() => {});
      }
      if (sub === 'run') { require('./server'); return new Promise(() => {}); }
      if (sub === 'status') {
        if (!(await alive())) { console.log(`${C.r}●${C.x} Démon arrêté`); return; }
        const i = await request('GET', '/api/info');
        console.log(`${C.g}●${C.x} Démon actif — pid ${i.pid}, v${i.version}, node ${i.node}, uptime ${dur(i.uptime * 1000)}, ${i.apps} app(s)`);
        console.log(`  http://${cfg.host}:${cfg.port}`);
        return;
      }
      throw new Error(`Sous-commande inconnue : daemon ${sub}`);
    }
    case 'ui': {
      await daemonStart(true);
      const host = cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host;
      const url = `http://${host}:${cfg.port}/#token=${cfg.token}`;
      console.log(url);
      return;
    }
    case 'login': {
      const host = opt.host || 'github.com';
      if (host === 'github.com' && !a1) {
        console.log(`Créez un token : ${C.b}https://github.com/settings/tokens/new?scopes=repo&description=StackDroid${C.x}`);
        console.log(`${C.d}(scope « repo » pour les dépôts privés ; ou un token fine-grained avec « Contents: read »)${C.x}`);
      }
      const token = a1 || await ask('Token : ');
      const a = await api('POST', '/api/git/accounts', { host, token });
      console.log(`${C.g}✔${C.x} Connecté à ${a.host} en tant que ${C.B}${a.login}${C.x}`);
      return;
    }
    case 'logout': await api('DELETE', `/api/git/accounts/${enc(a1 || opt.host || 'github.com')}`); console.log('✔ Token supprimé'); return;
    case 'accounts': {
      const { accounts } = await api('GET', '/api/git/accounts');
      if (!accounts.length) console.log(`Aucun token. ${C.d}stackdroid login${C.x}`);
      for (const a of accounts) console.log(`${C.g}●${C.x} ${a.host}  ${C.B}${a.login}${C.x}  ${C.d}${a.token}${C.x}`);
      return;
    }
    case 'repos': {
      const repos = await api('GET', '/api/git/repos');
      for (const r of repos) console.log(`${r.private ? C.y + '🔒' : '  '}${C.x} ${C.B}${r.fullName}${C.x} ${C.d}${r.defaultBranch}${r.description ? ' — ' + r.description : ''}${C.x}`);
      console.log(`${C.d}\nstackdroid add <nom> <propriétaire/dépôt>${C.x}`);
      return;
    }
    case 'probe': {
      const r = await api('POST', '/api/git/probe', { url: need(a1, 'url') });
      console.log(`${C.g}✔${C.x} Accès OK — ${r.url}`);
      console.log(r.empty ? 'Dépôt vide' : `Branches : ${r.branches.map((b) => (b === r.defaultBranch ? C.B + b + C.x : b)).join(', ')}`);
      return;
    }
    case 'net': case 'network': {
      const { addresses, shares } = await api('GET', '/api/network');
      console.log(`${C.B}Adresses du téléphone${C.x}`);
      if (!addresses.length) console.log(`  ${C.y}aucune (Wi-Fi coupé ?)${C.x}`);
      for (const a of addresses) console.log(`  ${a.ip}  ${C.d}${a.iface}${C.x}`);
      console.log(`\n${C.B}Partages${C.x}`);
      if (!shares.length) console.log(`  aucun ${C.d}— stackdroid share <nom>${C.x}`);
      for (const x of shares) {
        const st = !x.enabled ? `${C.d}○ désactivé${C.x}` : x.listening ? `${C.g}●${C.x}` : `${C.r}● ${x.error || 'fermé'}${C.x}`;
        console.log(`  ${st} ${C.B}${x.name}${C.x} ${C.d}(${x.id})${C.x}  :${x.port} → ${x.target || '?'}${x.lanOnly ? '' : `  ${C.y}public${C.x}`}`);
        if (x.enabled && addresses[0]) console.log(`      http://${addresses[0].ip}:${x.port}   ${C.d}${x.active} connexion(s) active(s), ${x.total} au total${C.x}`);
        for (const p of x.peers) console.log(`      ${C.d}↔ ${p.ip}${C.x}`);
      }
      return;
    }
    case 'share': {
      const body = { port: opt.port, lanOnly: !opt.public, ...(opt.password ? { password: opt.password } : {}) };
      if (opt.ui) Object.assign(body, { name: 'StackDroid', host: '127.0.0.1', targetPort: cfg.port, port: opt.port || cfg.port + 1 });
      else if (opt.to) { const i = opt.to.lastIndexOf(':'); Object.assign(body, { host: opt.to.slice(0, i), targetPort: Number(opt.to.slice(i + 1)), name: a1 }); }
      else body.app = need(a1, 'nom de l’app');
      const x = await api('POST', '/api/network/shares', body);
      const { addresses } = await api('GET', '/api/network');
      console.log(`${x.listening ? C.g + '✔' : C.r + '✖'}${C.x} ${x.name} partagé sur le port ${x.port}${x.error ? ` — ${x.error}` : ''}`);
      for (const a of addresses) console.log(`  http://${a.ip}:${x.port}`);
      if (opt.ui) console.log(`  ${C.d}token : ${cfg.token}${C.x}`);
      return;
    }
    case 'unshare': await api('DELETE', `/api/network/shares/${enc(need(a1, 'nom ou id'))}`); console.log('✔ Partage fermé'); return;
    case 'ls': case 'list': case 'ps': return printApps(await api('GET', '/api/apps'));
    case 'add': {
      const name = need(a1, 'nom'); const src = need(a2, 'url git ou dossier');
      const body = { name, ...opt };
      delete body.files; delete body.follow; delete body.all; delete body.lines;
      if (looksLikeGit(src)) body.repo = src;
      else body.dir = path.resolve(src);
      console.log(`${C.b}→${C.x} Ajout de « ${name} » (${body.repo ? 'git clone' : 'dossier local'}${body.install === false ? '' : ' + npm install'})…`);
      console.log(`${C.d}  suivre la progression : stackdroid logs ${name} -f${C.x}`);
      const app = await api('POST', '/api/apps', body);
      console.log(`${C.g}✔${C.x} « ${app.name} » ajoutée — ${app.dir}\n  commande : ${app.script}`);
      if (!opt.start) console.log(`  lancer : stackdroid start ${name}`);
      return;
    }
    case 'start': case 'stop': case 'restart': {
      const a = await api('POST', `/api/apps/${enc(need(a1, 'nom'))}/${cmd}`);
      console.log(`${a.name} : ${badge(a.status)}${a.pid ? ` (pid ${a.pid})` : ''}`);
      return;
    }
    case 'install': await api('POST', `/api/apps/${enc(need(a1, 'nom'))}/install`); console.log('✔ dépendances installées'); return;
    case 'logs': {
      const name = need(a1, 'nom');
      if (opt.follow) return followLogs(name, opt.lines || 50);
      const { logs } = await api('GET', `/api/apps/${enc(name)}/logs?lines=${opt.lines || 100}`);
      console.log(logs); return;
    }
    case 'set': {
      const name = need(a1, 'nom');
      const patch = {}; const env = {};
      for (const kv of pos.slice(2)) {
        const i = kv.indexOf('='); if (i < 1) throw new Error(`Format attendu clé=valeur : ${kv}`);
        const k = kv.slice(0, i); const v = kv.slice(i + 1);
        if (k.startsWith('env.')) env[k.slice(4)] = v; else patch[k] = v;
      }
      if (Object.keys(env).length) {
        const cur = await api('GET', `/api/apps/${enc(name)}`);
        patch.env = { ...cur.env, ...env };
        for (const k of Object.keys(patch.env)) if (patch.env[k] === '') delete patch.env[k];
      }
      const a = await api('PATCH', `/api/apps/${enc(name)}`, patch);
      console.log(JSON.stringify({ script: a.script, build: a.build, port: a.port, env: a.env, autostart: a.autostart, autorestart: a.autorestart, autoUpdate: a.autoUpdate }, null, 2));
      console.log(`${C.d}(redémarrez l'app pour appliquer : stackdroid restart ${name})${C.x}`);
      return;
    }
    case 'rm': case 'remove': {
      await api('DELETE', `/api/apps/${enc(need(a1, 'nom'))}${opt.files ? '?files=1' : ''}`);
      console.log(`✔ « ${a1} » supprimée${opt.files ? ' (fichiers effacés)' : ''}`); return;
    }
    case 'git': {
      const g = await api('GET', `/api/apps/${enc(need(a1, 'nom'))}/git`);
      if (!g.repo) { console.log("Cette app n'est pas un dépôt Git"); return; }
      console.log(`${C.B}Dépôt${C.x}    ${g.remote || '(pas de remote)'}`);
      console.log(`${C.B}Branche${C.x}  ${g.branch} @ ${g.head.slice(0, 7)}  ${g.behind ? `${C.y}${g.behind} commit(s) en retard${C.x}` : ''}${g.ahead ? ` ${g.ahead} en avance` : ''}`);
      console.log(`${C.B}Modifs${C.x}   ${g.changes.length ? g.changes.join(', ') : 'aucune'}`);
      console.log(`${C.B}Branches${C.x} ${g.branches.join(', ')}`);
      console.log(`${C.B}Commits${C.x}`);
      for (const c of g.log) console.log(`  ${C.y}${c.hash}${C.x} ${c.subject} ${C.d}— ${c.author}, ${c.date}${C.x}`);
      return;
    }
    case 'check': {
      const r = await api('POST', `/api/apps/${enc(need(a1, 'nom'))}/check`);
      console.log(r.behind ? `${C.y}${r.behind} nouveau(x) commit(s) disponible(s)${C.x} → stackdroid update ${a1}` : `${C.g}✔${C.x} À jour`);
      return;
    }
    case 'update': case 'pull': {
      if (opt.all || a1 === '--all') {
        const r = await api('POST', '/api/update-all');
        for (const [n, v] of Object.entries(r)) console.log(`${n} : ${v.error ? C.r + v.error + C.x : v.updated ? `${C.g}mis à jour${C.x} ${v.from.slice(0, 7)} → ${v.to.slice(0, 7)}` : 'déjà à jour'}`);
        return;
      }
      const name = need(a1, 'nom');
      console.log(`${C.b}→${C.x} Mise à jour de « ${name} »…`);
      const r = await api('POST', `/api/apps/${enc(name)}/update`);
      if (!r.updated) console.log(`${C.g}✔${C.x} Déjà à jour (${r.head.slice(0, 7)})`);
      else console.log(`${C.g}✔${C.x} ${r.from.slice(0, 7)} → ${r.to.slice(0, 7)}, ${r.files.length} fichier(s) modifié(s)${r.restarted ? ', app redémarrée' : ''}`);
      return;
    }
    case 'checkout': {
      const r = await api('POST', `/api/apps/${enc(need(a1, 'nom'))}/checkout`, { branch: need(a2, 'branche') });
      console.log(`✔ Branche ${r.branch}`); return;
    }
    case 'templates': {
      for (const t of await api('GET', '/api/templates')) console.log(`  ${C.B}${t.id.padEnd(16)}${C.x} ${t.title} ${C.d}— ${t.description}${C.x}`);
      console.log(`${C.d}\nstackdroid new <nom> <modèle>${C.x}`);
      return;
    }
    case 'new': {
      const name = need(a1, 'nom');
      const app = await api('POST', '/api/apps', { name, template: need(a2, 'modèle (stackdroid templates)'), port: opt.port, start: true });
      console.log(`${C.g}✔${C.x} « ${app.name} » créée depuis le modèle ${a2} — ${app.dir}`);
      if (app.requiredSecrets) console.log(`  ${C.y}à fournir :${C.x} stackdroid secret ${name} ${app.requiredSecrets.map((k) => `${k}=…`).join(' ')}`);
      return;
    }
    case 'secret': case 'secrets': {
      const name = need(a1, 'nom'); const secrets = {};
      for (const kv of pos.slice(2)) { const i = kv.indexOf('='); if (i < 1) throw new Error(`Format attendu CLE=valeur : ${kv}`); secrets[kv.slice(0, i)] = kv.slice(i + 1) || null; }
      const a = Object.keys(secrets).length ? await api('PATCH', `/api/apps/${enc(name)}`, { secrets }) : await api('GET', `/api/apps/${enc(name)}`);
      console.log(Object.keys(a.secrets).length ? Object.keys(a.secrets).map((k) => `  ${k}=${a.secrets[k]}`).join('\n') : '  aucun secret');
      if (Object.keys(secrets).length) console.log(`${C.d}(redémarrez l'app pour appliquer : stackdroid restart ${name})${C.x}`);
      return;
    }
    case 'health': {
      const name = need(a1, 'nom');
      if (a2) await api('PATCH', `/api/apps/${enc(name)}`, { healthPath: a2 === 'off' ? '' : a2 });
      const a = await api('GET', `/api/apps/${enc(name)}`);
      if (!a.healthPath) { console.log(`Contrôle de santé désactivé ${C.d}(stackdroid health ${name} /health)${C.x}`); return; }
      const r = await api('POST', `/api/apps/${enc(name)}/health`);
      console.log(`${r.ok ? C.g + '●' : C.r + '●'}${C.x} ${a.healthPath} : ${r.ok ? `HTTP ${r.status} en ${r.ms} ms` : r.error || 'HTTP ' + r.status}`);
      return;
    }
    case 'rollback': {
      const r = await api('POST', `/api/apps/${enc(need(a1, 'nom'))}/rollback`);
      console.log(`${C.g}✔${C.x} ${r.from.slice(0, 7)} → ${r.to.slice(0, 7)}${r.subject ? ` (${r.subject})` : ''}${r.restarted ? ', app redémarrée' : ''}`);
      return;
    }
    case 'webhook': {
      const name = need(a1, 'nom');
      if (a2 === 'off') { await api('DELETE', `/api/apps/${enc(name)}/webhook`); console.log('✔ Mise à jour instantanée désactivée'); return; }
      const w = await api('POST', `/api/apps/${enc(name)}/webhook`);
      if (!w.url) { console.log(`${C.y}Tunnel en cours d'ouverture…${C.x} relancez la commande dans quelques secondes`); return; }
      if (w.github) console.log(`${C.g}✔${C.x} Webhook GitHub ${w.repo}${w.error ? ` ${C.r}${w.error}${C.x}` : ` créé (n° ${w.hookId})`}\n  ${w.url}`);
      else console.log(`${C.g}✔${C.x} À coller dans les réglages du dépôt (webhook « push ») :\n  adresse : ${w.url}\n  secret  : ${w.secret}`);
      return;
    }
    case 'tunnel': case 'tunnels': {
      if (cmd === 'tunnel' && a1) {
        if (a2 === 'off') { await api('DELETE', `/api/tunnels/${enc(a1)}`); console.log('✔ Tunnel fermé'); return; }
        await api('PUT', `/api/tunnels/${enc(a1)}`, { password: opt.password });
        for (let i = 0; i < 40; i++) {
          const t = (await api('GET', '/api/tunnels')).tunnels.find((x) => x.key === a1);
          if (t && t.url) { console.log(`${C.g}✔${C.x} ${a1} accessible depuis Internet : ${C.B}${t.url}${C.x}${t.protected ? ' (mot de passe)' : ''}`); return; }
          if (t && t.error) throw new Error(t.error);
          await sleep(500);
        }
        console.log(`${C.y}Tunnel en cours d'ouverture…${C.x} (stackdroid tunnels)`);
        return;
      }
      const { available, tunnels } = await api('GET', '/api/tunnels');
      if (!available) console.log(`${C.y}cloudflared indisponible sur cet appareil${C.x}`);
      if (!tunnels.length) console.log(`Aucun tunnel ${C.d}— stackdroid tunnel <nom>${C.x}`);
      for (const t of tunnels) console.log(`  ${t.url ? C.g + '●' : C.y + '●'}${C.x} ${C.B}${t.key}${C.x} ${t.url || t.error || t.status}${t.protected ? ` ${C.d}(mot de passe)${C.x}` : ''}`);
      return;
    }
    case 'backup': {
      if (!opt.light && opt.secrets !== false) {
        await api('POST', '/api/backups', { full: true, cloud: !!opt.online });
        const b = (await followJob()).result;
        console.log(`${C.g}✔${C.x} Sauvegarde complète vérifiée : ${b.path} (${Math.ceil(b.size / (1 << 20))} Mo, ${b.databases} base(s))`);
        if (b.cloud) console.log(b.cloud.sent ? '  envoyée en ligne' : `  ${C.y}non envoyée en ligne : ${b.cloud.error}${C.x}`);
        for (const w of b.warnings) console.log(`  ${C.y}${w}${C.x}`);
        return;
      }
      const b = await api('POST', '/api/backups', { secrets: opt.secrets !== false });
      console.log(`${C.g}✔${C.x} ${b.path} (${Math.round(b.size / 1024)} Ko)`);
      for (const w of b.warnings || []) console.log(`  ${C.y}${w}${C.x}`);
      return;
    }
    case 'backups': {
      const { backups } = await api('GET', '/api/backups');
      if (!backups.length) console.log(`Aucune sauvegarde ${C.d}— stackdroid backup${C.x}`);
      for (const b of backups) console.log(`  ${b.file}  ${C.d}${Math.round(b.size / 1024)} Ko · ${new Date(b.at).toLocaleString('fr-FR')}${b.auto ? ' · auto' : ''}${b.full ? ' · complète' : ''}${C.x}`);
      return;
    }
    case 'restore': {
      let file = need(a1, 'fichier ou nom de sauvegarde');
      if (fs.existsSync(file)) {
        const src = file;
        file = await new Promise((resolve, reject) => {
          const req = http.request({ host: cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host, port: cfg.port, path: '/api/backups/upload', method: 'POST',
            headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(src).size } }, (res) => {
            let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { const j = JSON.parse(b || '{}'); if (res.statusCode >= 400) reject(new Error(j.error)); else resolve(j.file); });
          });
          req.on('error', reject); fs.createReadStream(src).on('error', reject).pipe(req);
        });
      }
      if (/^(import-)?complete-/.test(path.basename(file))) {
        await api('POST', `/api/backups/${enc(path.basename(file))}/restore`, { mode: opt.replace ? 'replace' : 'missing', clone: !!opt.clone });
        const { result: r } = await followJob();
        if (r.restarting) { console.log(`${C.g}✔${C.x} Sauvegarde contrôlée : StackDroid redémarre avec son contenu ${C.d}(stackdroid ls)${C.x}`); return; }
        console.log(`${C.g}✔${C.x} ${r.apps.length} app(s) ajoutée(s)${r.apps.length ? ` : ${r.apps.join(', ')}` : ''} · ${r.databases} base(s)`);
        for (const w of r.warnings) console.log(`  ${C.y}${w}${C.x}`);
        return;
      }
      const r = await api('POST', `/api/backups/${enc(path.basename(file))}/restore`, { overwriteDatabases: !!opt.overwriteDatabases });
      console.log(`${C.g}✔${C.x} ${r.apps.length} app(s) en cours de restauration${r.apps.length ? ` : ${r.apps.join(', ')}` : ''} · ${r.shares} partage(s) · ${r.credentials} compte(s)`);
      for (const e of r.errors) console.log(`  ${C.y}${e}${C.x}`);
      if (r.apps.length) console.log(`${C.d}  suivre : stackdroid ls${C.x}`);
      return;
    }
    case 'deploy': {
      const dep = require('./deploy');
      const dir = path.resolve(a1 || '.');
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Dossier introuvable : ${dir}`);
      let name = opt.name;
      if (!name) { try { name = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name; } catch (_) { /* pas de package.json */ } }
      name = String(name || path.basename(dir)).replace(/^@[^/]+\//, '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '').slice(0, 64);
      const to = opt.to || process.env.STACKDROID_URL;
      const t = to ? dep.target(to, opt.token || process.env.STACKDROID_TOKEN) : { base: `http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${cfg.port}`, token: cfg.token };
      if (!to) await daemonStart(true);
      if (!t.token) throw new Error('Token manquant : --to "http://ip:port/#token=…" (lien « Piloter StackDroid depuis un autre appareil ») ou STACKDROID_TOKEN');
      const list = dep.list(dir);
      const buf = dep.pack(dir, list);
      console.log(`${C.d}${list.length} fichier(s), ${Math.round(buf.length / 1024)} Ko → ${t.base} (${name})${C.x}`);
      const q = { name, file: 'deploy.tar.gz' };
      if (opt.noStart) q.start = '0';
      if (opt.script) q.script = opt.script; if (opt.port) q.port = String(opt.port); if (opt.build) q.build = opt.build;
      const r = await dep.upload(t, q, buf);
      const a = r.app || {};
      if (r.created) console.log(`${C.g}✔${C.x} « ${name} » créée${a.status === 'running' ? ' et démarrée' : ''}`);
      else console.log(`${C.g}✔${C.x} « ${name} » ${r.updated === false ? 'déjà à jour' : 'mise à jour'}${r.rolledBack ? ` ${C.r}(annulée : ${r.error || 'l’app ne démarrait plus'})${C.x}` : ''}`);
      if (a.ports && a.ports.length) console.log(`  ports : ${a.ports.map((p) => p.port).join(', ')}`);
      return;
    }
    case 'catalog': {
      for (const c of await api('GET', '/api/catalog')) console.log(`  ${C.B}${c.id.padEnd(16)}${C.x} ${c.title} ${C.d}— ${c.description}${c.kind === 'stack' ? ` (${c.services} services)` : ''}${C.x}`);
      console.log(`${C.d}  installer : stackdroid install <id>${C.x}`);
      return;
    }
    case 'install': {
      const r = await api('POST', `/api/catalog/${enc(need(a1, 'id du catalogue'))}/install`, opt.name ? { name: opt.name } : {});
      console.log(`${C.g}✔${C.x} ${r.kind === 'stack' ? `Stack « ${r.stack.name} »` : `« ${r.app.name} »`} en cours d'installation ${C.d}(stackdroid ${r.kind === 'stack' ? 'stack ls' : 'ls'})${C.x}`);
      return;
    }
    case 'stack': case 'stacks': {
      const sub = cmd === 'stacks' ? 'ls' : (a1 || 'ls');
      if (sub === 'ls') {
        const list = await api('GET', '/api/stacks');
        if (!list.length) console.log(`Aucune stack ${C.d}— stackdroid stack up <nom> --file docker-compose.yml${C.x}`);
        for (const st of list) {
          console.log(`${C.B}${st.name}${C.x} ${st.running}/${st.total} en ligne ${C.d}${st.state !== 'ready' ? st.state : ''}${st.error ? ` ${st.error}` : ''}${C.x}`);
          for (const x of st.services) console.log(`  ${badge(x.status || 'stopped')} ${x.service} ${C.d}${x.image || ''} ${(x.ports || []).map((p) => ':' + p.port).join(' ')}${C.x}`);
        }
        return;
      }
      const name = need(a2, 'nom de la stack');
      if (sub === 'up') {
        const file = opt.file || 'docker-compose.yml';
        if (!fs.existsSync(file)) throw new Error(`Fichier introuvable : ${file} (--file fichier)`);
        const st = await api('POST', '/api/stacks', { name, compose: fs.readFileSync(file, 'utf8'), variables: opt.vars || {} });
        console.log(`${C.g}✔${C.x} Stack « ${st.name} » : ${st.total} service(s), images en cours de téléchargement ${C.d}(stackdroid stack ls)${C.x}`);
        for (const w of st.warnings) console.log(`  ${C.y}${w}${C.x}`);
        return;
      }
      if (sub === 'rm') { await api('DELETE', `/api/stacks/${enc(name)}${opt.files ? '?files=1' : ''}`); console.log('✔ Stack supprimée'); return; }
      if (['start', 'stop', 'restart', 'update'].includes(sub)) { await api('POST', `/api/stacks/${enc(name)}/${sub}`); console.log(`✔ ${sub} : ${name}`); return; }
      throw new Error(`Sous-commande inconnue : stack ${sub}`);
    }
    default: throw new Error(`Commande inconnue : ${cmd}\n(stackdroid help)`);
  }
}

main().catch((e) => {
  const msg = e.code === 'ECONNREFUSED' ? 'Démon injoignable (stackdroid daemon start)' : e.message;
  console.error(`${C.r}✖${C.x} ${msg}`);
  process.exit(1);
});
