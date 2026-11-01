#!/usr/bin/env node
'use strict';
// CLI DroidNode : pilote le démon via son API HTTP locale.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const { loadConfig, PID_FILE, DAEMON_LOG, LOGS_DIR, ROOT, isTermux } = require('./paths');

const cfg = loadConfig();
const C = process.stdout.isTTY
  ? { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', b: '\x1b[36m', d: '\x1b[2m', x: '\x1b[0m', B: '\x1b[1m' }
  : { g: '', r: '', y: '', b: '', d: '', x: '', B: '' };

const HELP = `${C.B}droidnode${C.x} — serveurs Node.js en arrière-plan sur Android, avec Git

${C.B}Démon${C.x}
  droidnode daemon start|stop|restart|status   Gérer le démon (lancé auto si besoin)
  droidnode daemon logs [-n 100] [-f] [--level warn]   Journal du démon
  droidnode ui                                  Ouvrir l'interface web (URL + token)
  droidnode boot on|off                         Démarrage auto au boot (Termux:Boot)
  droidnode self-update                         Mettre à jour DroidNode via git pull

${C.B}Apps${C.x}
  droidnode add <nom> <url-git|dossier> [options]
      --branch <b>      Branche à cloner
      --script "<cmd>"  Commande de lancement (défaut : auto, ex. "npm start")
      --build "<cmd>"   Commande de build après install/maj (ex. "npm run build")
      --port <n>        Variable PORT passée à l'app
      --env K=V         Variable d'environnement (répétable)
      --autostart       Lancer au démarrage du démon
      --auto-update <m> Vérifier les commits distants toutes les <m> minutes
      --no-install      Ne pas lancer npm install
      --start           Démarrer tout de suite
  droidnode ls                                  Lister les apps
  droidnode start|stop|restart <nom>
  droidnode logs <nom> [-n 100] [-f]            Afficher (et suivre) les logs
  droidnode install <nom>                       npm install
  droidnode set <nom> clé=valeur ...            Modifier (script, build, port, autostart,
                                                autorestart, autoUpdate, env.CLE=val)
  droidnode rm <nom> [--files]                  Supprimer (--files : efface le clone)

${C.B}Connexion Git${C.x}
  droidnode login [token] [--host github.com]   Enregistrer un token (dépôts privés en HTTPS)
  droidnode logout [hôte]                       Oublier le token
  droidnode accounts                            Comptes et clé SSH configurés
  droidnode ssh-key                             Créer/afficher la clé SSH (+ test GitHub)
  droidnode repos                               Lister vos dépôts GitHub
  droidnode probe <url>                         Tester l'accès à un dépôt et voir ses branches

${C.B}Réseau${C.x} (accès depuis les autres appareils du Wi-Fi)
  droidnode net                                 IP du téléphone, partages et connexions
  droidnode share <nom> [--port n]              Exposer une app sur le réseau local
  droidnode share --to <hôte:port> --port n     Relayer vers un autre appareil / service
  droidnode share --ui                          Exposer l'interface DroidNode (port config+1)
  droidnode unshare <nom|id>                    Fermer un partage
      --public                                  Accepter aussi les IP hors réseau local

${C.B}Git${C.x}
  droidnode git <nom>                           Branche, état, derniers commits
  droidnode check <nom>                         Y a-t-il des commits distants ?
  droidnode update <nom>|--all                  git pull + npm install + build + restart
  droidnode checkout <nom> <branche>            Changer de branche puis mettre à jour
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
  if (isTermux) spawnSync('termux-wake-lock', [], { stdio: 'ignore' }); // empêche Android d'endormir Termux
  const out = fs.openSync(DAEMON_LOG, 'a');
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { detached: true, stdio: ['ignore', out, out] });
  child.unref();
  for (let i = 0; i < 50; i++) {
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
  await request('POST', '/api/shutdown');
  for (let i = 0; i < 100 && (await alive()); i++) await sleep(100);
  if (isTermux) spawnSync('termux-wake-unlock', [], { stdio: 'ignore' });
  console.log(`${C.r}●${C.x} Démon arrêté (apps arrêtées)`);
}

const api = async (method, p, body) => { await daemonStart(true); return request(method, p, body); };
const enc = encodeURIComponent;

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
  if (!apps.length) { console.log('Aucune app. Ajoutez-en une : droidnode add <nom> <url-git>'); return; }
  const rows = apps.map((a) => [a.name, badge(a.status) + (a.busy ? ` ${C.y}(${a.busy}…)${C.x}` : ''), a.pid || '-',
    a.port || '-', a.status === 'running' ? dur(a.uptime) : '-', a.branch || '-', a.script]);
  const head = ['NOM', 'ÉTAT', 'PID', 'PORT', 'UPTIME', 'BRANCHE', 'COMMANDE'];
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
      case 'ui': opt.ui = true; break;
      case 'public': opt.public = true; break;
      case 'h': case 'help': opt.help = true; break;
      default: throw new Error(`Option inconnue : ${a}`);
    }
  }
  return { pos, opt };
}

function need(v, what) { if (!v) throw new Error(`Argument manquant : ${what}\n(droidnode help)`); return v; }

// un chemin existant = dossier local ; sinon le démon normalise l'URL (user/repo, github.com/…, https, ssh)
const looksLikeGit = (s) => /^(https?|ssh|git|file):\/\/|^git@/.test(s) || !fs.existsSync(s);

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

function bootScript(on) {
  const dir = path.join(require('os').homedir(), '.termux', 'boot');
  const file = path.join(dir, 'droidnode');
  if (!on) { fs.rmSync(file, { force: true }); console.log('Démarrage au boot désactivé'); return; }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `#!/data/data/com.termux/files/usr/bin/sh\ntermux-wake-lock\n"${process.execPath}" "${path.join(__dirname, 'cli.js')}" daemon start\n`, { mode: 0o755 });
  console.log(`Script de boot créé : ${file}`);
  console.log(`${C.y}Installez l'app « Termux:Boot » (F-Droid) et ouvrez-la une fois.${C.x}`);
  console.log('Les apps marquées --autostart démarreront au démarrage du téléphone.');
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
      if (isTermux) spawnSync('termux-open-url', [url], { stdio: 'ignore' });
      return;
    }
    case 'boot': return bootScript(a1 !== 'off');
    case 'self-update': {
      const r = await request('POST', '/api/self-update').catch(async (e) => {
        if (e.http) throw e; // le démon a répondu une erreur
        const git = require('./git'); const before = await git.head(ROOT); await git.pull(ROOT);
        const after = await git.head(ROOT); return { updated: before !== after, from: before, to: after };
      });
      if (!r.updated) { console.log('DroidNode est déjà à jour'); return; }
      console.log(`DroidNode mis à jour ${r.from.slice(0, 7)} → ${r.to.slice(0, 7)}`);
      if (await alive()) { console.log('Redémarrage du démon…'); await daemonStop(); await daemonStart(); }
      return;
    }
    case 'login': {
      const host = opt.host || 'github.com';
      if (host === 'github.com' && !a1) {
        console.log(`Créez un token : ${C.b}https://github.com/settings/tokens/new?scopes=repo&description=DroidNode${C.x}`);
        console.log(`${C.d}(scope « repo » pour les dépôts privés ; ou un token fine-grained avec « Contents: read »)${C.x}`);
      }
      const token = a1 || await ask('Token : ');
      const a = await api('POST', '/api/git/accounts', { host, token });
      console.log(`${C.g}✔${C.x} Connecté à ${a.host} en tant que ${C.B}${a.login}${C.x}`);
      return;
    }
    case 'logout': await api('DELETE', `/api/git/accounts/${enc(a1 || opt.host || 'github.com')}`); console.log('✔ Token supprimé'); return;
    case 'accounts': {
      const { accounts, ssh } = await api('GET', '/api/git/accounts');
      if (!accounts.length) console.log(`Aucun token. ${C.d}droidnode login${C.x}`);
      for (const a of accounts) console.log(`${C.g}●${C.x} ${a.host}  ${C.B}${a.login}${C.x}  ${C.d}${a.token}${C.x}`);
      console.log(ssh.exists ? `${C.g}●${C.x} Clé SSH  ${C.d}${ssh.path}${C.x}` : `${C.d}○ Pas de clé SSH (droidnode ssh-key)${C.x}`);
      return;
    }
    case 'ssh-key': {
      const k = await api('POST', '/api/git/ssh-key');
      console.log(`${C.B}Clé publique${C.x} (${k.path}) :\n\n${k.publicKey}\n`);
      console.log(`Ajoutez-la sur ${C.b}https://github.com/settings/ssh/new${C.x}`);
      const t = await api('POST', '/api/git/ssh-test', { host: opt.host || 'github.com' });
      console.log(t.ok ? `${C.g}✔${C.x} SSH fonctionne : ${C.B}${t.login}${C.x}` : `${C.y}○ Pas encore autorisée${C.x} ${C.d}(${t.message.split('\n').pop()})${C.x}`);
      return;
    }
    case 'repos': {
      const repos = await api('GET', '/api/git/repos');
      for (const r of repos) console.log(`${r.private ? C.y + '🔒' : '  '}${C.x} ${C.B}${r.fullName}${C.x} ${C.d}${r.defaultBranch}${r.description ? ' — ' + r.description : ''}${C.x}`);
      console.log(`${C.d}\ndroidnode add <nom> <propriétaire/dépôt>${C.x}`);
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
      if (!shares.length) console.log(`  aucun ${C.d}— droidnode share <nom>${C.x}`);
      for (const x of shares) {
        const st = !x.enabled ? `${C.d}○ désactivé${C.x}` : x.listening ? `${C.g}●${C.x}` : `${C.r}● ${x.error || 'fermé'}${C.x}`;
        console.log(`  ${st} ${C.B}${x.name}${C.x} ${C.d}(${x.id})${C.x}  :${x.port} → ${x.target || '?'}${x.lanOnly ? '' : `  ${C.y}public${C.x}`}`);
        if (x.enabled && addresses[0]) console.log(`      http://${addresses[0].ip}:${x.port}   ${C.d}${x.active} connexion(s) active(s), ${x.total} au total${C.x}`);
        for (const p of x.peers) console.log(`      ${C.d}↔ ${p.ip}${C.x}`);
      }
      return;
    }
    case 'share': {
      const body = { port: opt.port, lanOnly: !opt.public };
      if (opt.ui) Object.assign(body, { name: 'DroidNode', host: '127.0.0.1', targetPort: cfg.port, port: opt.port || cfg.port + 1 });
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
      console.log(`${C.d}  suivre la progression : droidnode logs ${name} -f${C.x}`);
      const app = await api('POST', '/api/apps', body);
      console.log(`${C.g}✔${C.x} « ${app.name} » ajoutée — ${app.dir}\n  commande : ${app.script}`);
      if (!opt.start) console.log(`  lancer : droidnode start ${name}`);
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
      console.log(`${C.d}(redémarrez l'app pour appliquer : droidnode restart ${name})${C.x}`);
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
      console.log(r.behind ? `${C.y}${r.behind} nouveau(x) commit(s) disponible(s)${C.x} → droidnode update ${a1}` : `${C.g}✔${C.x} À jour`);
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
    default: throw new Error(`Commande inconnue : ${cmd}\n(droidnode help)`);
  }
}

main().catch((e) => {
  const msg = e.code === 'ECONNREFUSED' ? 'Démon injoignable (droidnode daemon start)' : e.message;
  console.error(`${C.r}✖${C.x} ${msg}`);
  process.exit(1);
});
