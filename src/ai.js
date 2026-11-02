'use strict';
// Diagnostic des plantages par IA (Claude, d'Anthropic) : à partir des derniers logs de l'app, de ses
// réglages et des fichiers cités dans les traces d'erreur, Claude explique la cause en français et
// propose des corrections précises (fichier, texte à remplacer, remplacement), applicables d'un geste
// dans l'éditeur.
//
// Clé API Anthropic à fournir (console.anthropic.com) : elle reste sur le téléphone (settings.json,
// masquée dans l'API). Ce qui est envoyé : les logs (secrets de l'app masqués), la commande, le langage,
// le fichier de dépendances et les extraits de code cités. Rien n'est envoyé sans action de votre part.
const fs = require('fs');
const path = require('path');
const settings = require('./settings');
const files = require('./files');
const log = require('./logger');

const MASK = '••••••';
const MODEL = 'claude-opus-5-5';
const MAX_LOG_CHARS = 40000;
const MAX_FILES = 6;
const CONTEXT_LINES = 60;
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

function conf() { return settings.get('ai', null) || {}; }
function view() { const c = conf(); return { configured: !!c.apiKey, apiKey: c.apiKey ? MASK : '', model: c.model || MODEL }; }
function update(body = {}) {
  const c = { ...conf() };
  if ('apiKey' in body && body.apiKey !== MASK) {
    const k = String(body.apiKey || '').trim();
    if (k && !/^sk-ant-[\w-]{20,}$/.test(k)) throw bad('Clé API Anthropic attendue (sk-ant-…)');
    if (k) c.apiKey = k; else delete c.apiKey;
  }
  if ('model' in body) { const m = String(body.model || '').trim(); if (m && !/^claude-[\w.-]+$/.test(m)) throw bad('Modèle invalide'); if (m && m !== MODEL) c.model = m; else delete c.model; }
  settings.set('ai', Object.keys(c).length ? c : null);
  return view();
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'cause', 'steps', 'fixes', 'confidence'],
  properties: {
    summary: { type: 'string', description: 'Une phrase : ce qui ne va pas, en français simple.' },
    cause: { type: 'string', description: 'Explication de la cause, en français, 2 à 6 phrases, pour un non-spécialiste.' },
    steps: { type: 'array', items: { type: 'string' }, description: 'Étapes à suivre dans StackDroid ou ailleurs (réglages, secrets, commandes), en français.' },
    fixes: {
      type: 'array',
      description: 'Modifications de fichiers proposées. Vide si la correction ne passe pas par le code.',
      items: {
        type: 'object', additionalProperties: false, required: ['file', 'description', 'search', 'replace'],
        properties: {
          file: { type: 'string', description: 'Chemin relatif au dossier de l’app.' },
          description: { type: 'string', description: 'Ce que change la modification, en français.' },
          search: { type: 'string', description: 'Texte exact présent une seule fois dans le fichier (plusieurs lignes possibles). Vide pour créer un nouveau fichier.' },
          replace: { type: 'string', description: 'Texte de remplacement (contenu complet si nouveau fichier).' },
        },
      },
    },
    confidence: { type: 'string', enum: ['haute', 'moyenne', 'faible'] },
  },
};

const SYSTEM = `Tu es l'assistant de diagnostic de StackDroid, une app Android qui fait tourner des serveurs (Node.js, Python, Rust, Go, PHP, Ruby, Java, conteneurs Docker sans root via proot) directement sur un téléphone.
Particularités de l'environnement, à prendre en compte dans le diagnostic :
- Android interdit les ports < 1024 sans root : StackDroid décale 80 → 8080 pour Node, et 80 → 2080 dans les conteneurs.
- Les modules natifs à compiler (node-gyp : bcrypt, sqlite3, canvas…) ne s'installent pas : proposer leurs équivalents JS/WASM (bcryptjs, sql.js, better-sqlite3 → node:sqlite…).
- Les conteneurs partagent le réseau du téléphone (127.0.0.1), pas de réseau Docker virtuel ; les images doivent exister pour arm64.
- Les secrets se règlent dans « Réglages → Secrets » de l'app ; les variables d'environnement dans « Réglages » ; une base PostgreSQL intégrée peut fournir DATABASE_URL.
Réponds en français, de façon concrète. Ne propose une modification de fichier que si tu es raisonnablement sûr qu'elle corrige le problème, avec un texte « search » copié exactement depuis les extraits fournis. N'invente pas de fichiers que tu n'as pas vus, sauf pour en créer un nouveau.`;

/** Fichiers de l'app cités dans les traces d'erreur (Python, Node, Go, Rust, PHP…), du plus récent au plus ancien. */
function citedFiles(dir, text) {
  const re = /File "([^"\n]+)", line (\d+)|((?:file:\/\/)?(?:[\w.@~+-]*\/)*[\w.@~+-]+\.(?:py|js|mjs|cjs|ts|tsx|jsx|rs|go|php|rb|java|kt|json|ya?ml|toml)):(\d+)/g;
  const out = new Map();
  const root = path.resolve(dir);
  for (const m of text.matchAll(re)) {
    let f = (m[1] || m[3] || '').replace(/^file:\/\//, ''); const line = Number(m[2] || m[4]);
    const abs = path.isAbsolute(f) ? f : path.resolve(root, f);
    if (!abs.startsWith(root + path.sep) || /node_modules|site-packages|\.venv|\/usr\/lib/.test(abs)) continue;
    if (!fs.existsSync(abs)) continue;
    const rel = path.relative(root, abs);
    out.delete(rel); out.set(rel, line);
  }
  return [...out.entries()].reverse().slice(0, MAX_FILES).map(([file, line]) => ({ file, line }));
}

function excerpt(dir, file, line) {
  try {
    const r = files.read(dir, file);
    if (r.type !== 'file' || r.content == null) return null;
    const lines = r.content.split('\n');
    if (lines.length <= CONTEXT_LINES * 2) return { file, from: 1, text: r.content };
    const from = Math.max(1, line - CONTEXT_LINES); const to = Math.min(lines.length, line + CONTEXT_LINES);
    return { file, from, text: lines.slice(from - 1, to).join('\n') };
  } catch (_) { return null; }
}

/** Contexte envoyé à Claude (aussi montré à l'utilisateur avant l'envoi). */
function context(manager, name) {
  const app = manager.get(name); const v = manager.view(name);
  let logs = manager.readLogs(name, 400);
  // secrets et mots de passe de l'app retirés des logs avant tout envoi
  const secret = Object.values(app.secrets || {}).concat(app.database && app.database.password ? [app.database.password] : []).filter((s) => s && String(s).length >= 4);
  for (const s of secret) logs = logs.split(String(s)).join(MASK);
  logs = logs.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  if (logs.length > MAX_LOG_CHARS) logs = logs.slice(-MAX_LOG_CHARS);
  const deps = [];
  for (const f of ['package.json', 'requirements.txt', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'composer.json', 'Gemfile', 'Procfile', 'Dockerfile']) {
    try { const t = fs.readFileSync(path.join(app.dir, f), 'utf8'); deps.push({ file: f, from: 1, text: t.length > 8000 ? t.slice(0, 8000) + '\n…' : t }); } catch (_) { /* absent */ }
  }
  const cited = app.container ? [] : citedFiles(app.dir, logs).map((x) => excerpt(app.dir, x.file, x.line)).filter(Boolean);
  const info = {
    name, lang: v.lang, status: v.status, lastExit: v.lastExit, restarts: v.restarts, installError: v.installError || null,
    script: app.script, build: app.build, port: app.port, ports: (v.ports || []).map((p) => p.port), envKeys: Object.keys(app.env || {}), secretKeys: Object.keys(app.secrets || {}),
    container: app.container ? { image: app.container.ref, cmd: app.container.cmd, entrypoint: app.container.entrypoint, volumes: app.container.volumes } : null,
    database: !!(app.database && app.database.enabled), health: v.health || null, source: v.source ? v.source.type : app.repo ? 'git' : app.template ? 'modèle' : 'dossier',
  };
  return { info, logs, files: [...deps, ...cited] };
}

function prompt(ctx) {
  const parts = [`App : ${JSON.stringify(ctx.info, null, 2)}`];
  for (const f of ctx.files) parts.push(`Fichier ${f.file}${f.from > 1 ? ` (à partir de la ligne ${f.from})` : ''} :\n\`\`\`\n${f.text}\n\`\`\``);
  parts.push(`Derniers logs :\n\`\`\`\n${ctx.logs || '(vides)'}\n\`\`\``);
  parts.push('Que se passe-t-il, et comment le corriger ?');
  return parts.join('\n\n');
}

let Anthropic = null;
function client(apiKey) {
  if (!Anthropic) { const m = require('@anthropic-ai/sdk'); Anthropic = m.default || m.Anthropic || m; }
  return new Anthropic({ apiKey, maxRetries: 2, timeout: 10 * 60 * 1000 });
}

async function diagnose(manager, name) {
  const c = conf();
  if (!c.apiKey) throw bad('Ajoutez d’abord votre clé API Anthropic (Système → Assistant IA)');
  const ctx = context(manager, name);
  const api = client(c.apiKey);
  const t0 = Date.now();
  let res;
  try {
    // fallbacks « default » : si les filtres de sécurité refusent la demande, un autre modèle reprend
    res = await api.beta.messages.create({
      model: c.model || MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: prompt(ctx) }],
    });
  } catch (e) {
    const A = Anthropic;
    if (e instanceof A.AuthenticationError) throw bad('Clé API Anthropic refusée (vérifiez-la dans Système → Assistant IA)', 401);
    if (e instanceof A.PermissionDeniedError) throw bad('Cette clé API n’a pas accès à ce modèle', 403);
    if (e instanceof A.RateLimitError) throw bad('Trop de demandes pour cette clé : réessayez dans une minute', 429);
    if (e instanceof A.BadRequestError) throw bad(`Demande refusée par l’API : ${e.message}`, 400);
    if (e instanceof A.APIConnectionError) throw bad('Impossible de joindre l’API Anthropic (Internet ?)', 502);
    if (e instanceof A.APIError) throw bad(`API Anthropic : erreur ${e.status || ''} ${e.message}`, 502);
    throw e;
  }
  if (res.stop_reason === 'refusal') throw bad('L’assistant a refusé d’analyser ces logs', 422);
  if (res.stop_reason === 'max_tokens') throw bad('Réponse trop longue, interrompue : réessayez', 502);
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let out;
  try { out = JSON.parse(text); } catch (_) { throw bad('Réponse illisible de l’assistant : réessayez', 502); }
  // une correction qui ne s'applique pas telle quelle est signalée, pas proposée en un geste
  const app = manager.get(name);
  out.fixes = (out.fixes || []).map((f) => ({ ...f, ...check(app.dir, f) }));
  log.info(name, `Diagnostic IA (${res.model}, ${Math.round((Date.now() - t0) / 1000)} s, ${res.usage ? res.usage.input_tokens + res.usage.output_tokens : '?'} jetons)`);
  return { ...out, model: res.model, ms: Date.now() - t0, sent: { files: ctx.files.map((f) => f.file), logChars: ctx.logs.length } };
}

/** La correction s'applique-t-elle ? (texte présent une seule fois, ou nouveau fichier) */
function check(dir, f) {
  try {
    const r = files.read(dir, f.file);
    if (r.type !== 'file' || r.content == null) return { applicable: false, reason: 'fichier illisible' };
    if (!f.search) return { applicable: false, reason: 'le fichier existe déjà' };
    const n = r.content.split(f.search).length - 1;
    return n === 1 ? { applicable: true } : { applicable: false, reason: n ? 'texte trouvé plusieurs fois' : 'texte introuvable dans le fichier' };
  } catch (e) {
    if (e.status === 404 && !f.search) return { applicable: true, create: true };
    return { applicable: false, reason: e.message };
  }
}

function apply(manager, name, f) {
  const app = manager.get(name);
  if (!f || !f.file) throw bad('Correction incomplète');
  const ok = check(app.dir, f);
  if (!ok.applicable) throw bad(`Correction non applicable : ${ok.reason}`, 409);
  let content;
  if (ok.create) content = String(f.replace || '');
  else { const r = files.read(app.dir, f.file); content = r.content.replace(f.search, () => String(f.replace || '')); }
  const w = files.write(app.dir, f.file, { content, force: true });
  manager.sys(name, `Correction de l'assistant appliquée : ${w.path}${f.description ? ` (${f.description})` : ''}`);
  return w;
}

module.exports = { view, update, diagnose, apply, context, citedFiles, check, SCHEMA, MODEL };
