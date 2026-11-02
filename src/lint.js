'use strict';
// Vérification du code pendant l'édition (éditeur de l'interface) : chaque langage est contrôlé par son
// propre outil, celui qui exécutera le code — mêmes erreurs qu'au lancement, sans rien installer de plus.
//   Python : compile() + pyflakes (livré dans src/linters) ; JS : node --check ; JSON : JSON.parse ;
//   PHP : php -l ; Ruby : ruby -wc ; Go : gofmt -e ; Shell : bash -n / sh -n.
// Le code vérifié est celui de l'éditeur (pas encore enregistré) : copié dans un fichier temporaire.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const pyrt = require('./python');
const tc = require('./toolchains');

const LINTERS = path.join(__dirname, 'linters');
const MAX = 1024 * 1024; // au-delà : pas de vérification (trop lent sur téléphone)
const TIMEOUT = 15000;

/** Lance une commande (sans bloquer le serveur) : { code, stdout, stderr } ; null si introuvable. */
function run(cmd, args, { input = null, env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (_) { return resolve(null); }
    let stdout = ''; let stderr = ''; let done = false;
    const end = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) { /* déjà fini */ } end(null); }, TIMEOUT);
    p.stdout.on('data', (d) => { if (stdout.length < MAX) stdout += d; });
    p.stderr.on('data', (d) => { if (stderr.length < MAX) stderr += d; });
    p.on('error', () => end(null));
    p.on('close', (code) => end({ code, stdout, stderr }));
    p.stdin.on('error', () => {});
    p.stdin.end(input == null ? '' : input);
  });
}

/** Copie temporaire du code (extension conservée : node, php… en dépendent). */
async function withTemp(name, content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-lint-'));
  const file = path.join(dir, name);
  try { fs.writeFileSync(file, content); return await fn(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const tool = (name) => { try { return tc.binPath(name); } catch (_) { return null; } };

// ---------- par langage ----------

async function python(content, rel) {
  const py = pyrt.python();
  if (!py) return null;
  const r = await run(py.bin, ['-I', path.join(LINTERS, 'check_python.py'), rel], { input: content, env: { PYTHONIOENCODING: 'utf-8' } });
  if (!r) return null;
  try { return { checker: 'Python + pyflakes', diagnostics: JSON.parse(r.stdout) }; } catch (_) { return null; }
}

/** node --check : « fichier:LIGNE », la ligne, un « ^ » sous l'erreur, puis « SyntaxError: … ». */
function parseNodeCheck(text) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => /:(\d+)$/.test(l));
  const msg = lines.find((l) => /^\w*Error: /.test(l));
  if (i < 0 || !msg) return [];
  const line = Number(lines[i].match(/:(\d+)$/)[1]);
  const caret = lines.slice(i + 1, i + 4).find((l) => /^\s*\^+\s*$/.test(l));
  const col = caret ? caret.indexOf('^') + 1 : 1;
  const len = caret ? caret.trim().length : 0;
  return [{ line, col, endLine: len ? line : undefined, endCol: len ? col + len : undefined, message: msg.replace(/^SyntaxError: /, ''), severity: 'error', source: 'node' }];
}

async function javascript(content, rel, dir) {
  let ext = path.extname(rel).toLowerCase();
  if (ext === '.js') {
    // type du paquet (package.json le plus proche) : ESM ou CommonJS
    let type = 'commonjs';
    for (let d = path.dirname(path.join(dir || '', rel)); d && dir && d.startsWith(dir); d = path.dirname(d)) {
      try { type = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).type || 'commonjs'; break; } catch (_) { /* pas de package.json ici */ }
      if (d === dir) break;
    }
    ext = type === 'module' ? '.mjs' : '.js';
  }
  const r = await withTemp('code' + ext, content, (f) => run(process.execPath, ['--check', f]));
  if (!r) return null;
  if (r.code === 0) return { checker: 'node --check', diagnostics: [] };
  const diags = parseNodeCheck(r.stderr);
  // JSX dans un .js (React) : node ne le comprend pas, ce n'est pas une vraie erreur
  if (diags.some((d) => /Unexpected token '<'|Invalid or unexpected token/.test(d.message)) && /<[A-Za-z>]/.test(content)) return { checker: 'node --check', diagnostics: [], skipped: 'JSX' };
  return { checker: 'node --check', diagnostics: diags };
}

/** Analyse JSON stricte qui donne la position de la première erreur (JSON.parse ne la donne pas toujours). */
function jsonError(t) {
  let i = 0;
  const fail = (msg) => { throw Object.assign(new Error(msg), { pos: i }); };
  const ws = () => { while (i < t.length && ' \t\n\r'.includes(t[i])) i++; };
  const str = () => {
    i++;
    while (i < t.length && t[i] !== '"') {
      if (t[i] === '\n') fail('chaîne non terminée (retour à la ligne dans une chaîne)');
      if (t[i] === '\\') { i++; if (!'"\\/bfnrtu'.includes(t[i])) fail('séquence d\'échappement invalide'); }
      i++;
    }
    if (i >= t.length) fail('chaîne non terminée');
    i++;
  };
  const val = () => {
    ws();
    const c = t[i];
    if (c === '{') {
      i++; ws();
      if (t[i] === '}') { i++; return; }
      for (;;) {
        ws(); if (t[i] !== '"') fail(t[i] === '}' ? 'virgule en trop avant « } »' : 'nom de propriété entre guillemets doubles attendu');
        str(); ws(); if (t[i] !== ':') fail('« : » attendu après le nom de propriété');
        i++; val(); ws();
        if (t[i] === ',') { i++; continue; }
        if (t[i] === '}') { i++; return; }
        fail(i >= t.length ? 'fin inattendue : « } » manquant' : '« , » ou « } » attendu');
      }
    }
    if (c === '[') {
      i++; ws();
      if (t[i] === ']') { i++; return; }
      for (;;) {
        ws(); if (t[i] === ']') fail('virgule en trop avant « ] »');
        val(); ws();
        if (t[i] === ',') { i++; continue; }
        if (t[i] === ']') { i++; return; }
        fail(i >= t.length ? 'fin inattendue : « ] » manquant' : '« , » ou « ] » attendu');
      }
    }
    if (c === '"') return str();
    const m = t.slice(i).match(/^(-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|true|false|null)/);
    if (m) { i += m[0].length; return; }
    if (i >= t.length) fail('valeur attendue (fin du fichier)');
    if (c === "'") fail('les chaînes JSON utilisent des guillemets doubles');
    if (c === '/') fail('les commentaires ne sont pas permis en JSON');
    fail(`valeur inattendue « ${c} »`);
  };
  try { val(); ws(); if (i < t.length) fail('contenu en trop après la valeur JSON'); return null; } catch (e) { return { pos: Math.min(e.pos, t.length), message: e.message }; }
}

function jsonCheck(content, rel) {
  if (!content.trim()) return { checker: 'JSON', diagnostics: [] };
  // tsconfig, .vscode… : JSON avec commentaires, toléré par leurs outils
  if (/(^|\/)(tsconfig[^/]*|jsconfig|\.vscode\/[^/]+)\.json$/i.test(String(rel || '')) || /\.jsonc$/i.test(String(rel || ''))) return { checker: 'JSON', diagnostics: [] };
  const e = jsonError(content);
  if (!e) return { checker: 'JSON', diagnostics: [] };
  const before = content.slice(0, e.pos);
  const line = before.split('\n').length; const col = before.length - before.lastIndexOf('\n');
  return { checker: 'JSON', diagnostics: [{ line, col, endLine: line, endCol: col + 1, message: e.message, severity: 'error', source: 'JSON' }] };
}

async function php(content, rel) {
  const bin = tool('php'); if (!bin) return { checker: null, missing: 'PHP' };
  const r = await withTemp('code.php', content, (f) => run(bin, ['-l', '-d', 'display_errors=stderr', f]));
  if (!r) return null;
  const out = `${r.stdout}\n${r.stderr}`;
  const diags = [];
  for (const m of out.matchAll(/(?:PHP )?(Parse error|Fatal error|Warning|Deprecated):\s+(.*?) in \S+ on line (\d+)/g)) {
    diags.push({ line: Number(m[3]), col: 0, message: m[2], severity: /error/i.test(m[1]) ? 'error' : 'warning', source: 'php -l' });
  }
  return { checker: 'php -l', diagnostics: diags };
}

async function ruby(content) {
  const bin = tool('ruby'); if (!bin) return { checker: null, missing: 'Ruby' };
  const r = await withTemp('code.rb', content, (f) => run(bin, ['-wc', f]));
  if (!r) return null;
  const diags = [];
  const lines = r.stderr.split('\n');
  lines.forEach((l, i) => {
    const m = l.match(/^\S+?:(\d+):\s*(warning: )?(.*)$/);
    if (!m) return;
    let message = m[3];
    // Ruby ≥ 3.4 (prism) : le détail est sur les lignes suivantes (« ^ unexpected … »)
    if (/syntax errors? found/.test(message)) {
      const det = lines.slice(i + 1, i + 12).map((x) => x.match(/\^+\s*(.+)$/)).filter(Boolean).map((x) => x[1]);
      if (det.length) message = det.join(' ; ');
    }
    diags.push({ line: Number(m[1]), col: 0, message, severity: m[2] ? 'warning' : 'error', source: 'ruby -wc' });
  });
  return { checker: 'ruby -wc', diagnostics: diags };
}

async function golang(content) {
  const bin = tool('gofmt'); if (!bin) return { checker: null, missing: 'Go' };
  const r = await withTemp('code.go', content, (f) => run(bin, ['-e', f]));
  if (!r) return null;
  const diags = [...r.stderr.matchAll(/^\S+?:(\d+):(\d+): (.*)$/gm)].map((m) => ({ line: Number(m[1]), col: Number(m[2]), message: m[3], severity: 'error', source: 'gofmt' }));
  return { checker: 'gofmt -e', diagnostics: diags };
}

async function shell(content) {
  const bash = /^#!.*\b(bash|zsh)\b/.test(content) || !/^#!/.test(content) ? tool('bash') : null;
  const bin = bash || tool('sh') || '/system/bin/sh';
  const r = await withTemp('code.sh', content, (f) => run(bin, ['-n', f]));
  if (!r) return null;
  const diags = [...r.stderr.matchAll(/^\S+?: (?:line )?(\d+): (.*)$/gm)].map((m) => ({ line: Number(m[1]), col: 0, message: m[2], severity: 'error', source: path.basename(bin) + ' -n' }));
  return { checker: `${path.basename(bin)} -n`, diagnostics: diags };
}

const BY_EXT = [
  [/\.(py|pyw)$/i, 'python', python],
  [/\.(js|mjs|cjs)$/i, 'javascript', javascript],
  [/\.(json|webmanifest)$/i, 'json', jsonCheck],
  [/\.php$/i, 'php', php],
  [/\.(rb|rake|ru)$|^(Gemfile|Rakefile)$/i, 'ruby', ruby],
  [/\.go$/i, 'go', golang],
  [/\.(sh|bash)$/i, 'shell', shell],
];

/** Langages vérifiables (pour l'interface). */
function supports(rel) { const b = path.basename(String(rel || '')); return BY_EXT.some(([re]) => re.test(b)); }

/**
 * Vérifie `content` comme s'il était le fichier `rel` de l'app (dossier `dir`).
 * → { language, checker, diagnostics: [{ line, col, endLine?, endCol?, message, severity, source }], missing? }
 */
async function check(dir, rel, content) {
  content = String(content == null ? '' : content);
  const base = path.basename(String(rel || ''));
  const e = BY_EXT.find(([re]) => re.test(base));
  if (!e) return { language: null, checker: null, diagnostics: [] };
  if (Buffer.byteLength(content) > MAX) return { language: e[1], checker: null, diagnostics: [], skipped: 'fichier trop gros' };
  const r = await e[2](content, rel, dir);
  if (!r) return { language: e[1], checker: null, diagnostics: [], skipped: 'outil indisponible' };
  return { language: e[1], ...r, diagnostics: (r.diagnostics || []).slice(0, 200) };
}

module.exports = { check, supports, parseNodeCheck };
