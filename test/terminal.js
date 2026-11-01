'use strict';
// Terminal d'une app : commande lancée dans son dossier, sortie lue par morceaux, réponse à une question, arrêt.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-term-'));
process.env.DROIDNODE_HOME = path.join(tmp, 'home');
const { Manager } = require('../src/manager');
const dir = path.join(tmp, 'app');
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't', scripts: { admin: 'node admin.js', start: 'node -e "setInterval(()=>{},1e3)"' } }));
fs.writeFileSync(path.join(dir, 'admin.js'), `
const rl = require('readline').createInterface({ input: process.stdin });
console.log('args', process.argv.slice(2).join(' '), 'cwd-ok', process.cwd() === ${JSON.stringify(dir)});
process.stdout.write('Mot de passe ? ');
rl.once('line', (l) => { console.log('reçu', l); rl.close(); });
`);
let last = ''; const wait = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const r = fn(); if (r) return r; if (Date.now() - t > ms) throw new Error('délai dépassé : ' + last); await new Promise((x) => setTimeout(x, 100)); } };

(async () => {
  const m = new Manager();
  await m.add({ name: 't', dir, install: false });
  const info = m.terminalInfo('t');
  assert.deepStrictEqual(Object.keys(info.scripts), ['admin', 'start']);

  const { id } = m.runCommand('t', 'npm run admin --silent -- ajouter moi@exemple.fr');
  await wait(() => (last = m.jobOutput('t', id).out).includes('Mot de passe ?'));
  m.jobInput('t', id, 'secret\n', true); // réponse puis fin de saisie (Ctrl-D)
  await wait(() => { const o = m.jobOutput('t', id); last = o.out; return o.done; });
  const r = m.jobOutput('t', id);
  assert.match(r.out, /args ajouter moi@exemple\.fr cwd-ok true/);
  assert.match(r.out, /reçu secret/);
  assert.strictEqual(r.code, 0);
  // lecture incrémentale
  assert.strictEqual(m.jobOutput('t', id, r.next).out, '');
  assert.deepStrictEqual(m.terminalInfo('t').history, ['npm run admin --silent -- ajouter moi@exemple.fr']);
  console.log('✔ terminal : commande npm dans le dossier de l\'app, question/réponse, code de sortie');

  const long = m.runCommand('t', 'node -e "setInterval(()=>console.log(1),200)"');
  await wait(() => m.jobOutput('t', long.id).out.length > 0);
  m.jobKill('t', long.id);
  await wait(() => m.jobOutput('t', long.id).done);
  console.log('✔ terminal : arrêt d\'une commande longue');
  await m.shutdown();
})().catch((e) => { console.error(e); process.exit(1); });
