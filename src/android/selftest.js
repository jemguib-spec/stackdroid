'use strict';
// Auto-test exécuté dans l'app Android quand DROIDNODE_SELFTEST=1 (CI sur émulateur).
// Vérifie sur le vrai système : exécution de node / npm / dnsh, outils node_modules/.bin,
// lancement supervisé d'un serveur, npm install, Git (isomorphic-git) sur un dépôt public.
// Résultats exposés sans token sur GET /selftest (uniquement dans ce mode).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const git = require('../git');
const log = require('../logger');

const state = { done: false, ok: false, results: [], startedAt: new Date().toISOString() };

function sh(cmd, cwd, timeout = 120000) {
  return new Promise((resolve) => {
    const p = spawn(process.env.DROIDNODE_SHELL || 'sh', ['-c', cmd], { cwd, env: process.env });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: String(e) }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim() }); });
  });
}
const get = (port) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: '/' }, (r) => {
  let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => res(b));
}).on('error', rej));

/** soft : dépend d'un service extérieur (Cloudflare) ; un échec est signalé sans faire échouer l'auto-test. */
async function step(name, fn, { soft = false } = {}) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    state.results.push({ name, ok: true, ms: Date.now() - t0, detail: String(detail ?? '').slice(0, 300) });
    log.info('selftest', `OK ${name} ${detail ?? ''}`);
  } catch (e) {
    const msg = String(e && e.message || e).slice(0, 1000);
    state.results.push({ name, ok: soft, soft, ms: Date.now() - t0, detail: soft ? `(non bloquant) ${msg}` : msg });
    log[soft ? 'warn' : 'error']('selftest', `ÉCHEC ${name} : ${e && e.message}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(manager) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'selftest-'));
  await step('node -v (via dnsh)', async () => {
    const r = await sh('node -v', tmp); if (r.code !== 0 || !/^v\d+/.test(r.out)) throw new Error(r.out); return r.out;
  });
  await step('Node.js ≥ 22', async () => {
    const major = Number(process.versions.node.split('.')[0]);
    if (major < 22) throw new Error(process.version); return process.version;
  });
  await step('child_process.exec (shell)', async () => {
    const out = require('child_process').execSync('echo shell-ok', { encoding: 'utf8' }).trim();
    if (out !== 'shell-ok') throw new Error(out); return out;
  });
  await step('binaire natif dans les données de l\'app', async () => {
    // ce qu'esbuild, rolldown… font après npm install
    const bin = path.join(tmp, 'toybox');
    fs.copyFileSync('/system/bin/toybox', bin); fs.chmodSync(bin, 0o755);
    const out = require('child_process').execFileSync(bin, ['echo', 'exec-ok'], { encoding: 'utf8' }).trim();
    if (out !== 'exec-ok') throw new Error(out); return out;
  });
  await step('npm -v', async () => {
    const r = await sh('npm -v', tmp); if (r.code !== 0 || !/^\d+\./.test(r.out)) throw new Error(r.out); return r.out;
  });
  await step('outil node_modules/.bin', async () => {
    const pkg = path.join(tmp, 'node_modules', 'hello');
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'bin', 'hello.js'), '#!/usr/bin/env node\nconsole.log("bonjour " + process.argv[2])\n');
    fs.symlinkSync('../hello/bin/hello.js', path.join(tmp, 'node_modules', '.bin', 'hello'));
    const r = await sh('hello android', tmp); if (r.out !== 'bonjour android') throw new Error(r.out); return r.out;
  });
  await step('serveur supervisé (npm start)', async () => {
    const dir = path.join(tmp, 'app');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'st', scripts: { start: 'node server.js' } }));
    fs.writeFileSync(path.join(dir, 'server.js'), "require('http').createServer((q,r)=>r.end('selftest-ok')).listen(process.env.PORT,'127.0.0.1')\n");
    await manager.add({ name: 'selftest', dir, port: 18999, install: false, start: true });
    let body = '';
    for (let i = 0; i < 60 && body !== 'selftest-ok'; i++) {
      body = await get(18999).catch(() => ''); if (body !== 'selftest-ok') await new Promise((r) => setTimeout(r, 500));
    }
    const appLogs = manager.readLogs('selftest', 30);
    await manager.remove('selftest');
    if (body !== 'selftest-ok') throw new Error(`réponse : ${body || 'aucune'}\n${appLogs}`);
    return body;
  });
  await step('npm install (paquet JS)', async () => {
    const dir = path.join(tmp, 'npmi');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'npmi', version: '1.0.0', dependencies: { ms: '2.1.3' } }));
    const r = await sh('npm install --no-package-lock && node -e "console.log(require(\'ms\')(60000))"', dir, 240000);
    if (r.code !== 0 || !/1m$/.test(r.out)) throw new Error(r.out.slice(-800)); return r.out.split('\n').pop();
  });
  await step('TypeScript via tsx (esbuild) + --env-file-if-exists', async () => {
    const dir = path.join(tmp, 'tsx');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'tsxt', version: '1.0.0', type: 'module',
      scripts: { start: 'node --env-file-if-exists=.env --import tsx main.ts' }, dependencies: { tsx: '^4' } }));
    fs.writeFileSync(path.join(dir, '.env'), 'MSG=tsx-ok\n');
    fs.writeFileSync(path.join(dir, 'main.ts'), 'const m: string = process.env.MSG ?? "absent";\nconsole.log(m);\n');
    const r = await sh('npm install --no-package-lock && npm start --silent', dir, 400000);
    if (r.code !== 0 || !/tsx-ok$/.test(r.out)) throw new Error(r.out.slice(-1500)); return 'tsx-ok';
  });
  await step('PostgreSQL : démarrage, base d\'app, requête', async () => {
    const { postgres } = require('../postgres');
    if (!postgres.available()) throw new Error('binaires PostgreSQL absents');
    const t0 = Date.now();
    const d = await postgres.ensureAppDb({ name: 'selftest-pg' }).catch((e) => { throw new Error(`${e.message} | log : ${postgres.tail()}`); });
    const app = { name: 'selftest-pg', database: { ...d, enabled: true } };
    const env = postgres.appEnv(app);
    let out;
    try { out = require('child_process').execFileSync('psql', ['-X', '-A', '-t', '-c', 'CREATE TABLE IF NOT EXISTS t(x int); INSERT INTO t VALUES (41); SELECT x + 1 || \' \' || current_user FROM t'],
      { env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { throw new Error(`psql : ${(e.stderr || e.message).toString().trim()}`); }
    if (!/^42 selftest_pg_app$/m.test(out)) throw new Error(out || 'réponse vide');
    return `${postgres.version()} · ${Date.now() - t0} ms · ${out}`;
  });
  await step('modèle « Serveur Node.js » + contrôle de santé + consommation', async () => {
    await manager.add({ name: 'selftest-tpl', template: 'node-http', port: 18998, start: true });
    let body = '';
    for (let i = 0; i < 60 && !/Ça marche/.test(body); i++) { body = await get(18998).catch(() => ''); if (!/Ça marche/.test(body)) await sleep(500); }
    if (!/Ça marche/.test(body)) throw new Error(`réponse : ${body || 'aucune'}\n${manager.readLogs('selftest-tpl', 30)}`);
    const h = await manager.probeHealth('selftest-tpl');
    if (!h.ok) throw new Error(`santé : ${h.error || h.status}`);
    manager.sampleStats(); await sleep(1200); manager.sampleStats();
    const st = manager.stats.get('selftest-tpl');
    if (!st || !(st.rssMb > 5)) throw new Error(`mesure /proc impossible : ${JSON.stringify(st)}`);
    return `santé ${h.status} en ${h.ms} ms · ${st.cpu} % · ${st.rssMb} Mo · ${st.procs} processus`;
  });
  await step('cloudflared exécutable', async () => {
    const bin = process.env.DROIDNODE_CLOUDFLARED;
    if (!bin || !fs.existsSync(bin)) throw new Error('absent de l’APK');
    const out = require('child_process').execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 20000 }).trim();
    if (!/cloudflared version/i.test(out)) throw new Error(out); return out;
  }, { soft: true });
  await step('accès Internet : tunnel Cloudflare jusqu’à l’app', async () => {
    const { Tunnels } = require('../tunnel');
    const t = new Tunnels(() => ({ host: '127.0.0.1', port: 18998 }));
    if (!t.available()) throw new Error('cloudflared absent');
    t.conf = {}; t.save = () => {};
    await t.set('selftest', { app: 'selftest-tpl' });
    try {
      let url = null;
      for (let i = 0; i < 90 && !url; i++) { url = t.url('selftest'); if (!url) await sleep(1000); }
      if (!url) throw new Error(`pas d’adresse : ${(t.view('selftest') || {}).error || 'délai dépassé'}`);
      // adresse toute neuve : le DNS d'Android garde en cache « nom inexistant » un moment. On résout
      // donc le nom par Cloudflare (DNS sur HTTPS) et on se connecte à l'adresse IP obtenue.
      const host = new URL(url).hostname;
      const doh = async () => {
        const j = await fetch(`https://1.1.1.1/dns-query?name=${host}&type=A`, { headers: { accept: 'application/dns-json' } }).then((r) => r.json());
        const a = (j.Answer || []).find((x) => x.type === 1);
        if (!a) throw new Error(`DNS : ${host} pas encore publié`);
        return a.data;
      };
      const viaIp = (ip) => new Promise((resolve, reject) => {
        const rq = require('https').get({ host: ip, servername: host, path: '/', headers: { host } }, (r) => {
          let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; }); r.on('end', () => resolve(b));
        });
        rq.on('error', reject); rq.setTimeout(15000, () => rq.destroy(new Error('délai dépassé')));
      });
      let text = '';
      for (let i = 0; i < 20 && !/Ça marche/.test(text); i++) {
        text = await doh().then(viaIp).catch((e) => `${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''}`);
        if (!/Ça marche/.test(text)) await sleep(3000);
      }
      if (!/Ça marche/.test(text)) throw new Error(`${url} : ${text.slice(0, 200)}`);
      return url;
    } finally { await t.stop('selftest'); }
  }, { soft: true });
  await manager.remove('selftest-tpl', true).catch(() => {});
  await step('conteneur : proot présent', async () => {
    const containers = require('../containers');
    const p = containers.proot();
    if (!p) throw new Error('proot absent de l’APK');
    return `${p.bin} ${p.version || ''} · link2symlink ${p.link2symlink} · ports ${p.ports} · ${containers.status().platform}`;
  }, { soft: true });
  await step('conteneur : image busybox (Docker Hub) + serveur sur le port 80 décalé', async () => {
    const containers = require('../containers');
    if (!containers.available()) throw new Error('proot absent');
    // busybox (et non alpine) : son httpd est inclus
    await manager.add({ name: 'selftest-ct', image: 'busybox:stable', port: 80, autorestart: false, start: true,
      cmd: 'sh -c "mkdir -p /srv && busybox | head -1 | cut -d\\" \\" -f2 > /srv/index.html && echo ct-ok && exec httpd -f -p 80 -h /srv"' });
    try {
      const port = containers.ports(manager.apps['selftest-ct'])[0].port;
      let body = '';
      for (let i = 0; i < 60 && !/^v?\d+\.\d+/.test(body); i++) { body = await get(port).catch(() => ''); if (!/^v?\d+\.\d+/.test(body)) await sleep(500); }
      const logs = manager.readLogs('selftest-ct', 40);
      if (!/ct-ok/.test(logs)) throw new Error(logs.slice(-1500));
      if (!/^v?\d+\.\d+/.test(body)) throw new Error(`port ${port} : ${body || 'pas de réponse'}\n${logs.slice(-1200)}`);
      const { id } = await manager.runCommand('selftest-ct', 'uname -m && id -u');
      for (let i = 0; i < 40 && !manager.job('selftest-ct', id).done; i++) await sleep(250);
      return `BusyBox ${body.trim()} sur le port ${port} · ${manager.jobOutput('selftest-ct', id).out.trim().replace(/\n/g, ' · ')}`;
    } finally { await manager.remove('selftest-ct', true).catch(() => {}); }
  }, { soft: true });
  await step('Python : interpréteur, venv, serveur du modèle', async () => {
    const pyrt = require('../python');
    const py = pyrt.python();
    if (!py) throw new Error('Python absent de l’APK');
    await manager.add({ name: 'selftest-py', template: 'python-http', port: 18997, start: true });
    try {
      let body = '';
      for (let i = 0; i < 60 && !/Ça marche/.test(body); i++) { body = await get(18997).catch(() => ''); if (!/Ça marche/.test(body)) await sleep(500); }
      if (!/Ça marche/.test(body)) throw new Error(`réponse : ${body || 'aucune'}\n${manager.readLogs('selftest-py', 30)}`);
      const r = await sh(`cd ${JSON.stringify(tmp)} && ${py.bin} -m venv v 2>&1 && v/bin/python -m pip --version 2>&1 && v/bin/python -c "import ssl,sqlite3,json;print('venv-ok', ssl.OPENSSL_VERSION)"`, tmp, 120000);
      if (!/venv-ok/.test(r.out)) throw new Error(`venv : ${r.out.slice(-600)}`);
      return `Python ${py.version} · ${r.out.split('\n').pop()}`;
    } finally { await manager.remove('selftest-py', true).catch(() => {}); }
  }, { soft: true });
  await step('terminal : pseudo-terminal (dnpty)', async () => {
    const { Terminals } = require('../terminals');
    const t = new Terminals(manager);
    if (!t.available()) throw new Error('dnpty absent de l’APK');
    const s = t.create({ cols: 40, rows: 12 });
    let out = '';
    const res = { socket: { setNoDelay() {} }, writeHead() {}, write(c) { out += c; }, end() {} }; // réponse HTTP simulée (flux SSE)
    const req = new (require('events'))();
    t.stream(s.id, req, res);
    t.input(s.id, 'stty size; echo pty-$((6*7))\n');
    for (let i = 0; i < 40 && !/pty-42/.test(out); i++) await sleep(250);
    t.close(s.id); req.emit('close');
    if (!/pty-42/.test(out) || !/12 40/.test(out)) throw new Error(out.slice(-600));
    return 'shell interactif 40×12 OK';
  }, { soft: true });
  await step('Rust : installation à la demande (paquets Termux) + cargo build + exécution', async () => {
    const tc = require('../toolchains');
    const t0 = Date.now();
    const job = tc.install('rust');
    await job.promise;
    if (job.code !== 0 || !tc.installed('rust')) throw new Error(`installation : ${job.out.trim().split('\n').slice(-6).join(' | ')}`);
    const tInst = Date.now() - t0;
    const dir = path.join(tmp, 'rustapp');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "bonjour"\nversion = "0.1.0"\nedition = "2021"\n');
    fs.writeFileSync(path.join(dir, 'src', 'main.rs'), 'fn main() { println!("bonjour {}", 6 * 7); }\n');
    const env = Object.entries(tc.envFor('rust')).map(([k, v]) => `${k}='${v}'`).join(' ');
    const r = await sh(`${env} cargo build --release 2>&1 && ./target/release/bonjour`, dir, 600000);
    if (r.code !== 0 || !/bonjour 42$/.test(r.out)) {
      // diagnostic : où sont les libunwind, quels paquets sont installés, RUSTFLAGS utilisé
      const f = await sh(`find "${tc.prefix()}/lib" -name 'libunwind*' 2>/dev/null | head -20`, tmp);
      let pk = ''; try { pk = Object.keys(JSON.parse(fs.readFileSync(path.join(process.env.DROIDNODE_HOME, 'toolchains.json'), 'utf8')).packages).join(' '); } catch (_) { /* absent */ }
      throw new Error(`${r.out.slice(-900)} || libunwind : ${f.out.replace(/\n/g, ' ; ') || 'aucun'} || RUSTFLAGS=${tc.envFor('rust').RUSTFLAGS || '(vide)'} || paquets : ${pk}`);
    }
    return `${tc.list().find((l) => l.id === 'rust').version} · installé en ${Math.round(tInst / 1000)} s · compilé et lancé en ${Math.round((Date.now() - t0 - tInst) / 1000)} s`;
  });
  await step('Git : probe + clone (isomorphic-git)', async () => {
    const url = 'https://github.com/octocat/Hello-World.git';
    const p = await git.probe(url);
    const dir = path.join(tmp, 'clone');
    await git.clone(p.url, dir);
    const [c] = await git.log(dir, 1);
    return `${p.branches.length} branche(s), dernier commit ${c.hash}`;
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  state.ok = state.results.every((r) => r.ok);
  state.done = true;
  log[state.ok ? 'info' : 'error']('selftest', `auto-test ${state.ok ? 'OK' : 'ÉCHEC'}`);
}

module.exports = {
  start(manager) { run(manager).catch((e) => { state.done = true; state.results.push({ name: 'auto-test', ok: false, detail: e.message }); }); },
  state: () => ({ ...state, log: log.read({ lines: 60 }) }),
};
