'use strict';
// Terminal interactif : vrai pseudo-terminal (dnpty compilé à la volée), saisie, taille,
// rattachement (l'écran déjà affiché est renvoyé), fin du shell, fermeture.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { EventEmitter } = require('events');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-pty-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
process.env.DROIDNODE_TERM_SHELL = '/bin/sh';
const { Manager } = require('../src/manager');
const { Terminals, ptyBin } = require('../src/terminals');

/** Faux client SSE : garde les événements reçus. */
function client() {
  const req = new EventEmitter(); const events = [];
  const res = { socket: { setNoDelay() {} }, writeHead() {}, end() {}, write(chunk) {
    const m = String(chunk).match(/^event: (\w+)\ndata: (.*)\n\n$/s); if (m) events.push({ type: m[1], data: JSON.parse(m[2]) });
  } };
  return { req, res, events, text: () => events.map((e) => (e.type === 'data' ? e.data : e.type === 'init' ? e.data.screen : '')).join('') };
}
const until = async (fn, ms = 5000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('délai dépassé'); await new Promise((r) => setTimeout(r, 50)); } };

(async () => {
  if (!ptyBin()) { console.log('pas de compilateur C : terminal non testé'); return; }
  const m = new Manager();
  const t = new Terminals(m);
  assert.ok(t.available());
  const s = t.create({ cols: 70, rows: 20 });
  const c = client(); t.stream(s.id, c.req, c.res);
  t.input(s.id, 'stty size; tty; echo "T=$TERM"\n');
  await until(() => /20 70/.test(c.text()) && /T=xterm-256color/.test(c.text()));
  assert.match(c.text(), /\/dev\/(pts|tty)/, 'vrai terminal');
  t.resize(s.id, 100, 30);
  t.input(s.id, 'stty size\n');
  await until(() => /30 100/.test(c.text()));
  // rattachement : un nouveau client reçoit l'écran déjà affiché
  const c2 = client(); t.stream(s.id, c2.req, c2.res);
  assert.match(c2.events[0].data.screen, /30 100/);
  c.req.emit('close');
  // terminal d'une app : dossier et variables de l'app
  const dir = path.join(tmp, 'app'); fs.mkdirSync(dir);
  m.apps.demo = { name: 'demo', dir, env: { HELLO: 'monde' }, port: 4321 };
  const s2 = t.create({ app: 'demo' });
  const c3 = client(); t.stream(s2.id, c3.req, c3.res);
  t.input(s2.id, 'echo "$PWD $HELLO $PORT"\n');
  await until(() => c3.text().includes(`${dir} monde 4321`));
  // fin du shell : la session le signale (code transmis)
  t.input(s2.id, 'exit 3\n');
  await until(() => c3.events.some((e) => e.type === 'exit'));
  assert.strictEqual(c3.events.find((e) => e.type === 'exit').data.code, 3);
  assert.throws(() => t.input(s2.id, 'x'), /terminé/);
  t.closeApp('demo');
  assert.ok(!t.list().some((x) => x.app === 'demo'));
  t.close(s.id);
  assert.strictEqual(t.list().length, 0);
  await m.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('terminal (pty) OK');
})().catch((e) => { console.error(e); process.exit(1); });
