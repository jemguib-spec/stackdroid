'use strict';
// Terminal interactif : un vrai pseudo-terminal (dnpty, voir src/native/dnpty.c) par session, côté
// démon. L'interface (xterm.js) reçoit l'écran en direct (Server-Sent Events) et envoie le clavier
// et la taille par de petites requêtes. Une session survit à la fermeture de l'interface : on la
// retrouve en revenant (comme tmux), jusqu'à ce que son shell se termine.
//   - téléphone : shell dans le dossier personnel (node, npm, python… dans le PATH) ;
//   - app Node.js / Python : dans le dossier de l'app, avec ses variables (PORT, base…) ;
//   - conteneur : DANS le conteneur (bash ou sh de l'image, root simulé).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { HOME, isAndroid } = require('./paths');
const containers = require('./containers');
const log = require('./logger');

const SRC = path.join(__dirname, 'native', 'dnpty.c');
const MAX_SESSIONS = 16;
const MAX_BUFFER = 256 * 1024;   // écran gardé pour rattacher l'interface (≈ quelques milliers de lignes)
const KEEP_EXITED_MS = 10 * 60_000;

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

let ptyPath;
/** Le programme dnpty : livré dans l'APK, sinon compilé une fois avec cc (ordinateur). */
function ptyBin() {
  if (ptyPath !== undefined) return ptyPath;
  ptyPath = null;
  if (process.env.DROIDNODE_PTY && fs.existsSync(process.env.DROIDNODE_PTY)) return (ptyPath = process.env.DROIDNODE_PTY);
  const out = path.join(HOME, 'bin', 'dnpty');
  try {
    if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(SRC).mtimeMs) return (ptyPath = out);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    for (const cc of [process.env.CC, 'cc', 'gcc', 'clang'].filter(Boolean)) {
      const r = spawnSync(cc, ['-O2', '-o', out, SRC, '-lutil'], { encoding: 'utf8' });
      if (r.status === 0) { log.info('terminal', `dnpty compilé avec ${cc}`); return (ptyPath = out); }
      const r2 = spawnSync(cc, ['-O2', '-o', out, SRC], { encoding: 'utf8' }); // macOS : forkpty dans la libc
      if (r2.status === 0) return (ptyPath = out);
    }
  } catch (_) { /* pas de compilateur */ }
  return ptyPath;
}

/** Shell interactif de l'hôte. */
function hostShell() {
  if (process.env.DROIDNODE_TERM_SHELL) return process.env.DROIDNODE_TERM_SHELL;
  if (isAndroid || fs.existsSync('/system/bin/sh')) return '/system/bin/sh';
  for (const s of [process.env.SHELL, '/bin/bash', '/usr/bin/bash', '/bin/sh']) if (s && fs.existsSync(s)) return s;
  return 'sh';
}

class Terminals {
  constructor(manager) {
    this.manager = manager;
    this.sessions = new Map();
  }

  available() { return !!ptyBin(); }

  /** Programme, arguments, dossier et variables de la session. */
  command({ app, shell }) {
    const base = { TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: process.env.LANG || 'C.UTF-8' };
    if (!app) {
      const sh = shell || hostShell();
      const home = process.env.HOME || os.homedir();
      return { cmd: sh, args: /bash$/.test(sh) ? ['-l'] : [], cwd: fs.existsSync(home) ? home : '/', env: { ...process.env, ...base }, title: 'Téléphone' };
    }
    const m = this.manager; const a = m.get(app);
    if (a.container) {
      if (!containers.ready(a)) throw err('Conteneur pas encore créé', 409);
      const sh = containers.shellOf(a);
      if (!sh) throw err('Cette image n’a pas de shell (/bin/sh) : terminal impossible dans ce conteneur', 422);
      const l = containers.launch(a, { ...m.containerEnv(a), ...base }, [sh, '-l'], { raw: true });
      // dans le conteneur : on démarre dans le dossier de travail de l'image
      return { cmd: l.cmd, args: l.args, cwd: l.cwd, env: l.env, title: a.name };
    }
    // dossier du projet (sous-dossier compris), comme au lancement de l'app
    const wd = m.cwd(a);
    if (!fs.existsSync(wd)) throw err(`Dossier introuvable : ${wd}`, 409);
    const env = { ...m.appEnv(a), ...base };
    // binaires du projet (node_modules/.bin, environnement Python) d'abord, comme dans un terminal d'éditeur
    const extra = [path.join(wd, 'node_modules', '.bin'), path.join(wd, '.venv', 'bin')].filter((d) => fs.existsSync(d));
    if (extra.length) env.PATH = `${extra.join(':')}:${env.PATH || ''}`;
    if (fs.existsSync(path.join(wd, '.venv'))) env.VIRTUAL_ENV = path.join(wd, '.venv');
    const sh = shell || hostShell();
    return { cmd: sh, args: /bash$/.test(sh) ? ['-l'] : [], cwd: wd, env, title: a.name };
  }

  create({ app = null, cols = 80, rows = 24, shell = null } = {}) {
    const pty = ptyBin();
    if (!pty) throw err('Terminal indisponible : programme dnpty absent (et aucun compilateur C pour le créer)', 503);
    const alive = [...this.sessions.values()].filter((s) => !s.exited);
    if (alive.length >= MAX_SESSIONS) throw err(`Trop de terminaux ouverts (${MAX_SESSIONS}) : fermez-en un`, 429);
    const c = this.command({ app, shell });
    const id = crypto.randomBytes(5).toString('hex');
    cols = Math.max(10, Math.min(500, Number(cols) || 80)); rows = Math.max(4, Math.min(300, Number(rows) || 24));
    const child = spawn(pty, [String(cols), String(rows), c.cmd, ...c.args], {
      cwd: c.cwd, env: c.env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    const s = { id, app, title: c.title, child, buf: '', seq: 0, clients: new Set(), exited: false, code: null, cols, rows, createdAt: Date.now(), lastActive: Date.now() };
    const dec = new StringDecoder('utf8');
    const out = (d) => {
      const text = dec.write(d);
      if (!text) return;
      s.buf += text; s.seq += text.length;
      if (s.buf.length > MAX_BUFFER) {
        // on coupe à une fin de ligne : pas de séquence d'échappement tronquée au rattachement
        const cut = s.buf.length - Math.floor(MAX_BUFFER * 0.75); const nl = s.buf.indexOf('\n', cut);
        s.buf = s.buf.slice(nl >= 0 ? nl + 1 : cut);
      }
      for (const res of s.clients) res.write(`event: data\ndata: ${JSON.stringify(text)}\n\n`);
    };
    child.stdout.on('data', out);
    child.stderr.on('data', out);
    child.on('error', (e) => out(Buffer.from(`\r\n[StackDroid] ${e.message}\r\n`)));
    child.stdin.on('error', () => {});
    child.stdio[3].on('error', () => {});
    child.on('exit', (code, signal) => {
      s.exited = true; s.code = code ?? (signal ? 128 : null); s.child = null;
      for (const res of s.clients) { res.write(`event: exit\ndata: ${JSON.stringify({ code: s.code })}\n\n`); }
      setTimeout(() => { if (this.sessions.get(id) === s && s.exited) this.sessions.delete(id); }, KEEP_EXITED_MS).unref?.();
    });
    this.sessions.set(id, s);
    if (app) this.manager.sys(app, `Terminal ouvert (${c.title})`);
    return this.view(s);
  }

  view(s) {
    return { id: s.id, app: s.app, title: s.title, exited: s.exited, code: s.code, cols: s.cols, rows: s.rows, createdAt: s.createdAt, lastActive: s.lastActive, clients: s.clients.size };
  }
  list() { return [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt).map((s) => this.view(s)); }
  get(id) {
    const s = this.sessions.get(id);
    if (!s) throw err('Terminal inconnu ou fermé', 404);
    return s;
  }

  input(id, data) {
    const s = this.get(id);
    if (s.exited) throw err('Ce terminal est terminé', 409);
    s.lastActive = Date.now();
    s.child.stdin.write(String(data));
    return { ok: true };
  }
  resize(id, cols, rows) {
    const s = this.get(id);
    cols = Math.max(10, Math.min(500, Number(cols) || 80)); rows = Math.max(4, Math.min(300, Number(rows) || 24));
    if (!s.exited && (cols !== s.cols || rows !== s.rows)) s.child.stdio[3].write(`W ${cols} ${rows}\n`);
    s.cols = cols; s.rows = rows;
    return { ok: true };
  }
  close(id) {
    const s = this.get(id);
    if (s.child) { try { process.kill(-s.child.pid, 'SIGHUP'); } catch (_) { try { s.child.kill('SIGHUP'); } catch (__) { /* déjà fini */ } } }
    for (const res of s.clients) res.end();
    this.sessions.delete(id);
    return { ok: true };
  }
  /** Ferme les terminaux d'une app (supprimée). */
  closeApp(app) { for (const s of [...this.sessions.values()]) if (s.app === app) this.close(s.id); }

  /** Flux en direct : l'écran déjà affiché d'abord (rattachement), puis la suite. */
  stream(id, req, res) {
    const s = this.get(id);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.socket.setNoDelay(true);
    res.write(`event: init\ndata: ${JSON.stringify({ ...this.view(s), screen: s.buf })}\n\n`);
    if (s.exited) res.write(`event: exit\ndata: ${JSON.stringify({ code: s.code })}\n\n`);
    s.clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    ping.unref?.();
    const done = () => { clearInterval(ping); s.clients.delete(res); };
    req.on('close', done);
    res.once?.('finish', done);
  }

  shutdown() { for (const s of [...this.sessions.values()]) { try { this.close(s.id); } catch (_) { /* ignore */ } } }
}

module.exports = { Terminals, ptyBin, hostShell };
