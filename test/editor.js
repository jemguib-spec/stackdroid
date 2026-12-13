'use strict';
// Éditeur de code : vérification par langage (src/lint.js), paquet CodeMirror servi, traces des logs cliquables.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const lint = require('../src/lint');
const py = require('../src/python');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-editor-'));
const msgs = (r) => r.diagnostics.map((d) => `${d.line}:${d.severity}:${d.message}`);

(async () => {
  // Python : syntaxe (compile) puis pyflakes livré avec StackDroid, messages en français
  if (py.available()) {
    let r = await lint.check(dir, 'app.py', 'def f(:\n  pass\n');
    assert.strictEqual(r.diagnostics.length, 1); assert.strictEqual(r.diagnostics[0].line, 1); assert.strictEqual(r.diagnostics[0].severity, 'error');
    r = await lint.check(dir, 'app.py', 'import os\ndef f():\n    x = 1\n    return y\nprint(f"a")\n');
    const m = msgs(r).join('\n');
    assert.match(m, /^1:warning:os importé mais jamais utilisé$/m);
    assert.match(m, /^3:warning:variable locale x affectée mais jamais utilisée$/m);
    assert.match(m, /^4:error:nom non défini : y$/m);
    assert.match(m, /^5:warning:f-string sans aucun/m);
    r = await lint.check(dir, 'ok.py', 'import sys\nprint(sys.argv)\n');
    assert.deepStrictEqual(r.diagnostics, []); assert.match(r.checker, /pyflakes/);
  } else console.log('  (Python absent : vérification Python non testée)');

  // JavaScript : node --check, position exacte ; JSX dans un .js ignoré ; ESM selon package.json
  let r = await lint.check(dir, 'a.js', 'const x = 1;\nfoo(;\n');
  assert.deepStrictEqual([r.diagnostics[0].line, r.diagnostics[0].col], [2, 5]);
  assert.deepStrictEqual((await lint.check(dir, 'a.js', 'const a = <div/>;\n')).diagnostics, []);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  assert.deepStrictEqual((await lint.check(dir, 'm.js', 'import fs from "fs";\nexport default fs;\n')).diagnostics, []);

  // JSON : position de la première erreur, message clair
  r = await lint.check(dir, 'p.json', '{"a": [1, 2,],\n "b": 1}');
  assert.deepStrictEqual([r.diagnostics[0].line, r.diagnostics[0].col, r.diagnostics[0].message], [1, 13, 'virgule en trop avant « ] »']);
  r = await lint.check(dir, 'p.json', "{\n  'a': 1\n}");
  assert.strictEqual(r.diagnostics[0].line, 2); assert.match(r.diagnostics[0].message, /guillemets doubles/);
  assert.deepStrictEqual((await lint.check(dir, 'p.json', '{"a": {"b": [true, null, -1.5e3, "\\u00e9"]}}')).diagnostics, []);
  assert.deepStrictEqual((await lint.check(dir, 'tsconfig.json', '{ // commentaire\n}')).diagnostics, []);

  // Shell ; fichier non vérifiable
  r = await lint.check(dir, 's.sh', 'if true; then\necho hi\n');
  assert.ok(r.diagnostics.length >= 1);
  assert.deepStrictEqual(await lint.check(dir, 'notes.txt', 'bonjour'), { language: null, checker: null, diagnostics: [] });

  // le paquet de l'éditeur est construit et expose StackEditor
  const bundle = path.join(__dirname, '..', 'public', 'vendor', 'editor.js');
  assert.ok(fs.statSync(bundle).size > 100000, 'public/vendor/editor.js manquant : npm run build:editor');
  assert.match(fs.readFileSync(bundle, 'utf8'), /StackEditor/);

  // logs : les traces d'erreur deviennent des liens vers fichier:ligne (dans le dossier de l'app seulement)
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const a = html.indexOf('// ---------- logs : traces'); const b = html.indexOf('\n}\n', html.indexOf('function linkifyLogs')) + 3;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const linkifyLogs = new Function('esc', `${html.slice(a, b)}; return linkifyLogs;`)(esc);
  const d = '/data/user/0/dev.droidnode/files/droidnode/apps/demo';
  const out = linkifyLogs([
    'Traceback (most recent call last):',
    '  File "/data/data/dev.droidnode/files/droidnode/apps/demo/app.py", line 12, in <module>',
    '  File "/data/data/dev.droidnode/files/usr/lib/python3.13/json/__init__.py", line 3, in loads',
    `    at Object.<anonymous> (${d}/src/server.js:40:5)`,
    '    at node:internal/modules/cjs/loader:1554:14',
    './main.go:7:2: undefined: fmt.Printl',
    `PHP Parse error:  syntax error in ${d}/index.php on line 5`,
    'listening on http://0.0.0.0:8080',
  ].join('\n'), d);
  const links = [...out.matchAll(/data-p="([^"]+)" data-l="(\d+)" data-c="(\d+)"/g)].map((m) => `${m[1]}:${m[2]}:${m[3]}`);
  assert.deepStrictEqual(links, ['app.py:12:1', 'src/server.js:40:5', 'main.go:7:2', 'index.php:5:1']);
  assert.match(out, /<span class="lerr">Traceback/);
  assert.ok(!/<a[^>]*>[^<]*8080/.test(out));
  // adresse web (lien de connexion d'Antigravity) : lien vers le navigateur du téléphone
  const web = linkifyLogs('[antigravity] Lien à ouvrir (connexion Google) : https://accounts.google.com/o/oauth2/auth?a=1&redirect_uri=http%3A%2F%2F127.0.0.1%3A4000.', null);
  assert.match(web, /<a class="url" href="https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?a=1&amp;redirect_uri=http%3A%2F%2F127\.0\.0\.1%3A4000" target="_blank"/);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('editor OK');
})().catch((e) => { console.error(e); process.exit(1); });
