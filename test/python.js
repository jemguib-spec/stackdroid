'use strict';
// Apps Python sans conteneur : détection du projet et de la commande, modèle « Serveur Python »
// (bibliothèque standard), environnement virtuel, port relevé par sitecustomize.py, santé.
// Avec DROIDNODE_TEST_PIP=1 : modèle Flask, pip install depuis Internet.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-py-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
const py = require('../src/python');
const { Manager } = require('../src/manager');

const get = (port, p = '/') => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p }, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => res({ status: r.statusCode, body: b })); }).on('error', rej));
const until = async (fn, ms = 20000) => { const t = Date.now(); for (;;) { try { const v = await fn(); if (v) return v; } catch (_) { /* pas encore */ } if (Date.now() - t > ms) throw new Error('délai dépassé'); await new Promise((r) => setTimeout(r, 200)); } };
const mk = (files) => { const d = fs.mkdtempSync(path.join(tmp, 'p-')); for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c); return d; };

(async () => {
  // détection
  assert.strictEqual(py.isProject(mk({ 'package.json': '{}', 'a.py': '' })), false, 'package.json : app Node.js');
  assert.strictEqual(py.detectScript(mk({ 'manage.py': '' })), 'python3 manage.py runserver 0.0.0.0:${PORT:-8000} --noreload');
  assert.strictEqual(py.detectScript(mk({ 'requirements.txt': 'fastapi\nuvicorn\n', 'main.py': 'app = FastAPI()' })), 'python3 -m uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000}');
  assert.strictEqual(py.detectScript(mk({ 'requirements.txt': 'flask', 'app.py': 'app = Flask(__name__)' })), 'python3 -m flask --app app run --host 0.0.0.0 --port ${PORT:-5000}');
  assert.strictEqual(py.detectScript(mk({ 'bot.py': 'if __name__ == "__main__":\n  run()' })), 'python3 bot.py');
  assert.strictEqual(py.detectScript(mk({ Procfile: 'web: gunicorn app:app\n', 'app.py': '' })), 'gunicorn app:app');
  assert.strictEqual(py.wantsPostgres(mk({ 'requirements.txt': 'Flask\npsycopg2-binary==2.9\n' })), true);
  if (!py.available()) { console.log('python3 absent : apps Python non testées'); return; }

  const m = new Manager();
  // modèle « Serveur Python » : aucun paquet à installer, le port est relevé tout seul
  const v = await m.add({ name: 'pyweb', template: 'python-http', start: true });
  assert.strictEqual(v.lang, 'python');
  assert.strictEqual(m.apps.pyweb.script, 'python3 app.py');
  const port = await until(() => (m.ports('pyweb')[0] || {}).port);
  const r = await until(() => get(port).then((x) => x.status === 200 && x));
  assert.match(r.body, /Ça marche/);
  assert.strictEqual((await m.probeHealth('pyweb')).ok, true);
  // la variable PORT est respectée si on en règle une
  await m.stop('pyweb'); m.update_config('pyweb', { port: 18733 }); await m.start('pyweb');
  await until(() => get(18733).then((x) => x.status === 200));
  assert.strictEqual(m.ports('pyweb')[0].port, 18733);
  await m.remove('pyweb', true);

  // un dossier Python avec des dépendances : .venv créé, pip lancé, puis lancement dans le .venv
  const dir = mk({ 'requirements.txt': '# rien\n', 'main.py': 'import sys,os\nprint("venv=" + str(sys.prefix != sys.base_prefix), flush=True)\nimport time\ntime.sleep(30)\n' });
  await m.add({ name: 'pyvenv', dir, start: true });
  assert.ok(fs.existsSync(path.join(dir, '.venv', 'bin', 'python')), 'environnement virtuel créé');
  await until(() => /venv=True/.test(m.readLogs('pyvenv')));
  await m.remove('pyvenv');

  if (process.env.DROIDNODE_TEST_PIP === '1') {
    await m.add({ name: 'flask', template: 'flask-api', start: true });
    const fp = await until(() => (m.ports('flask')[0] || {}).port, 60000);
    const notes = await until(() => get(fp, '/api/notes').then((x) => x.status === 200 && JSON.parse(x.body)));
    assert.strictEqual(notes[0].texte, 'Bienvenue sur StackDroid');
    await m.remove('flask', true);
    console.log('Flask (pip) OK');
  }
  await m.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('python OK');
})().catch((e) => { console.error(e); process.exit(1); });
