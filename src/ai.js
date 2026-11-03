'use strict';
// Diagnostic des plantages par IA : à partir des derniers logs de l'app, de ses réglages et des fichiers
// cités dans les traces d'erreur, l'assistant explique la cause en français et propose des corrections
// précises (fichier, texte à remplacer, remplacement), applicables d'un geste dans l'éditeur.
//
// Trois fournisseurs au choix, avec VOTRE clé : Claude (Anthropic), Mistral AI ou Gemini (Google).
// Si plusieurs clés sont enregistrées, un fournisseur indisponible (panne, quota, refus) passe la main
// au suivant. Les clés restent sur le téléphone (settings.json, masquées dans l'API). Ce qui est envoyé :
// les logs (secrets de l'app masqués), la commande, le langage, le fichier de dépendances et les extraits
// de code cités. Rien n'est envoyé sans action de votre part.
const fs = require('fs');
const path = require('path');
const settings = require('./settings');
const files = require('./files');
const log = require('./logger');

const MASK = '••••••';
const MODEL = 'claude-opus-5-5';
const TIMEOUT_MS = 5 * 60 * 1000;

// Fournisseurs : modèle par défaut (modifiable), forme typique de la clé (sert seulement à deviner le
// fournisseur quand il n'est pas choisi), page où la créer. Les formats évoluent (longueur, préfixe) :
// une clé saisie pour un fournisseur choisi est acceptée dès qu'elle est plausible (KEY_OK), et c'est
// le premier diagnostic qui dit si elle fonctionne vraiment (erreur 401 traduite sinon).
const PROVIDERS = {
  anthropic: { label: 'Claude (Anthropic)', model: MODEL, key: /^sk-ant-[\w-]{20,}$/, modelRe: /^claude-[\w.-]+$/, keyHint: 'sk-ant-…', console: 'https://console.anthropic.com/settings/keys' },
  mistral: { label: 'Mistral AI', model: 'mistral-large-latest', key: /^[A-Za-z0-9]{32}$/, modelRe: /^[\w.:-]{2,80}$/, keyHint: 'clé Mistral', console: 'https://console.mistral.ai/api-keys' },
  gemini: { label: 'Gemini (Google)', model: 'gemini-2.5-pro', key: /^AIza[\w-]{20,}$/, modelRe: /^[\w.-]{2,80}$/, keyHint: 'AIza…', console: 'https://aistudio.google.com/apikey' },
};
const IDS = Object.keys(PROVIDERS);
// Clé plausible : caractères visibles, sans espace, longueur raisonnable
const KEY_OK = /^[\x21-\x7e]{16,512}$/;
// Préfixes sans ambiguïté : une clé sk-ant-… ou AIza… collée sous le mauvais fournisseur est signalée
const STRONG = { anthropic: /^sk-ant-/, gemini: /^AIza/ };
/** Nettoie une clé collée depuis le téléphone : guillemets, « Bearer », « NOM_CLE= », espaces et retours à la ligne. */
function cleanKey(v) {
  let k = String(v || '').trim();
  k = k.replace(/^(?:export\s+)?[A-Z][A-Z0-9_]*\s*[=:]\s*/, '').replace(/^Bearer\s+/i, '');
  k = k.replace(/^["'`]+|["'`]+$/g, '');
  return k.replace(/\s+/g, '');
}
const MAX_LOG_CHARS = 40000;
const MAX_FILES = 6;
const CONTEXT_LINES = 60;
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

/** Réglages normalisés : { provider, fallback, providers: { id: { apiKey, model } } } (ancien format : clé Anthropic seule). */
function conf() {
  const raw = settings.get('ai', null) || {};
  const providers = {};
  for (const id of IDS) providers[id] = { ...((raw.providers || {})[id] || {}) };
  if (raw.apiKey && !providers.anthropic.apiKey) providers.anthropic.apiKey = raw.apiKey;
  if (raw.model && !providers.anthropic.model) providers.anthropic.model = raw.model;
  let provider = IDS.includes(raw.provider) ? raw.provider : null;
  if (!provider || !providers[provider].apiKey) provider = IDS.find((id) => providers[id].apiKey) || provider || 'anthropic';
  return { provider, fallback: raw.fallback !== false, providers };
}
function save(c) {
  const providers = {};
  for (const id of IDS) { const p = {}; if (c.providers[id].apiKey) p.apiKey = c.providers[id].apiKey; if (c.providers[id].model) p.model = c.providers[id].model; if (Object.keys(p).length) providers[id] = p; }
  settings.set('ai', Object.keys(providers).length || c.fallback === false ? { provider: c.provider, fallback: c.fallback, providers } : null);
}
const modelOf = (c, id) => c.providers[id].model || PROVIDERS[id].model;
const configured = (c) => IDS.filter((id) => c.providers[id].apiKey);

function view() {
  const c = conf(); const p = c.providers[c.provider];
  return {
    configured: configured(c).length > 0, provider: c.provider, label: PROVIDERS[c.provider].label, fallback: c.fallback,
    apiKey: p.apiKey ? MASK : '', model: modelOf(c, c.provider),
    providers: IDS.map((id) => ({ id, label: PROVIDERS[id].label, configured: !!c.providers[id].apiKey, apiKey: c.providers[id].apiKey ? MASK : '', model: modelOf(c, id), defaultModel: PROVIDERS[id].model, keyHint: PROVIDERS[id].keyHint, console: PROVIDERS[id].console })),
  };
}

/** Fournisseur deviné à la forme de la clé (sk-ant-…, AIza…, 32 caractères pour Mistral) ; sinon null. */
function detect(key) { return IDS.find((id) => PROVIDERS[id].key.test(key)) || null; }

function update(body = {}) {
  const c = conf();
  let id = body.provider != null && body.provider !== '' ? String(body.provider) : null;
  if (id && !IDS.includes(id)) throw bad('Fournisseur inconnu (anthropic, mistral ou gemini)');
  if ('apiKey' in body && body.apiKey !== MASK) {
    const k = cleanKey(body.apiKey);
    if (k) {
      const found = detect(k);
      if (!id) id = found;
      if (!id) throw bad('Clé non reconnue : choisissez le fournisseur (Claude sk-ant-…, Mistral ou Gemini AIza…) avant de l’enregistrer');
      const other = IDS.find((x) => x !== id && STRONG[x] && STRONG[x].test(k));
      if (other && !PROVIDERS[id].key.test(k)) throw bad(`Clé API ${PROVIDERS[id].label} attendue — celle-ci ressemble à une clé ${PROVIDERS[other].label}`);
      if (!KEY_OK.test(k)) throw bad(`Clé API ${PROVIDERS[id].label} invalide : ${k.length < 16 ? 'trop courte, copiez-la en entier' : 'caractères inattendus'}`);
      c.providers[id].apiKey = k;
      c.provider = id; // nouvelle clé : on s'en sert
    } else {
      delete c.providers[id || c.provider].apiKey;
      if (!c.providers[c.provider].apiKey) c.provider = configured(c)[0] || c.provider;
    }
  } else if (id && !('model' in body)) {
    // changement de fournisseur actif
    if (!c.providers[id].apiKey) throw bad(`Ajoutez d’abord une clé ${PROVIDERS[id].label}`);
    c.provider = id;
  }
  if ('model' in body) {
    const t = id || c.provider; const m = String(body.model || '').trim();
    if (m && !PROVIDERS[t].modelRe.test(m)) throw bad('Modèle invalide');
    if (m && m !== PROVIDERS[t].model) c.providers[t].model = m; else delete c.providers[t].model;
  }
  if ('fallback' in body) c.fallback = !!body.fallback;
  save(c);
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
- Les conteneurs partagent le réseau du téléphone (127.0.0.1), pas de réseau Docker virtuel ; les images doivent exister pour arm64. Deux services (ou une ancienne instance restée en vie) ne peuvent donc pas utiliser le même port, même un port interne au conteneur (ex. sondes /health) : « Address already in use » vient presque toujours de là. « portConflicts » indique qui tient le port quand StackDroid l'a trouvé.
- Les conteneurs tournent sans root réel : les « chgrp/chown: Operation not permitted » sont en général sans conséquence.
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
    database: !!(app.database && app.database.enabled), health: v.health || null, portConflicts: v.portConflicts || [], source: v.source ? v.source.type : app.repo ? 'git' : app.template ? 'modèle' : 'dossier',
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

/** Erreur d'un fournisseur ; next : un autre fournisseur peut tenter sa chance. */
const fail = (m, status, next = true) => Object.assign(bad(m, status), { next });

async function callAnthropic(apiKey, model, user, o = {}) {
  const api = client(apiKey);
  let res;
  try {
    // fallbacks « default » : si les filtres de sécurité refusent la demande, un autre modèle reprend
    res = await api.beta.messages.create({
      model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: o.system || SYSTEM,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: o.schema || SCHEMA } },
      messages: [{ role: 'user', content: user }],
    });
  } catch (e) {
    const A = Anthropic;
    if (e instanceof A.AuthenticationError) throw fail('Clé API Anthropic refusée (vérifiez-la dans Système → Assistant IA)', 401);
    if (e instanceof A.PermissionDeniedError) throw fail('Cette clé API n’a pas accès à ce modèle', 403);
    if (e instanceof A.NotFoundError) throw fail(`Modèle Claude inconnu : ${model}`, 404);
    if (e instanceof A.RateLimitError) throw fail('Trop de demandes pour cette clé : réessayez dans une minute', 429);
    if (e instanceof A.BadRequestError) throw fail(`Demande refusée par l’API : ${e.message}`, 400);
    if (e instanceof A.APIConnectionError) throw fail('Impossible de joindre l’API Anthropic (Internet ?)', 502);
    if (e instanceof A.APIError) throw fail(`API Anthropic : erreur ${e.status || ''} ${e.message}`, 502);
    throw e;
  }
  if (res.stop_reason === 'refusal') throw fail('L’assistant a refusé d’analyser ces logs', 422);
  if (res.stop_reason === 'max_tokens') throw fail('Réponse trop longue, interrompue : réessayez', 502);
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return { text, model: res.model, tokens: res.usage ? res.usage.input_tokens + res.usage.output_tokens : null };
}

/** POST JSON vers une API HTTP (Mistral, Gemini) ; erreurs traduites en français. */
async function post(label, url, headers, body) {
  let r;
  try {
    r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw fail(e.name === 'TimeoutError' ? `${label} n’a pas répondu à temps` : `Impossible de joindre l’API ${label} (Internet ?)`, 502);
  }
  const raw = await r.text();
  let j = null; try { j = JSON.parse(raw); } catch (_) { /* pas du JSON */ }
  if (r.ok && j) return j;
  const msg = (j && ((j.error && (j.error.message || j.error)) || j.message || j.detail)) || raw.slice(0, 200) || `HTTP ${r.status}`;
  const m = typeof msg === 'string' ? msg : JSON.stringify(msg);
  if (r.status === 401 || (r.status === 400 && /api key/i.test(m))) throw fail(`Clé API ${label} refusée (vérifiez-la dans Système → Assistant IA)`, 401);
  if (r.status === 403) throw fail(`Cette clé ${label} n’a pas accès à ce modèle : ${m}`, 403);
  if (r.status === 404) throw fail(`Modèle ${label} introuvable (changez-le dans Système → Assistant IA) : ${m}`, 404);
  if (r.status === 429) throw fail(`Quota ${label} atteint ou trop de demandes : réessayez dans une minute`, 429);
  if (r.status >= 500) throw fail(`API ${label} indisponible (erreur ${r.status})`, 502);
  throw fail(`Demande refusée par l’API ${label} : ${m}`, 400);
}

async function callMistral(apiKey, model, user, o = {}) {
  const base = (process.env.MISTRAL_BASE_URL || 'https://api.mistral.ai').replace(/\/$/, '');
  const j = await post('Mistral', `${base}/v1/chat/completions`, { Authorization: `Bearer ${apiKey}` }, {
    model,
    max_tokens: 16000,
    temperature: 0.2,
    response_format: { type: 'json_schema', json_schema: { name: o.name || 'diagnostic', schema: o.schema || SCHEMA, strict: true } },
    messages: [{ role: 'system', content: o.system || SYSTEM }, { role: 'user', content: user }],
  });
  const ch = (j.choices || [])[0];
  if (!ch) throw fail('Réponse vide de Mistral', 502);
  if (ch.finish_reason === 'length') throw fail('Réponse trop longue, interrompue : réessayez', 502);
  const c = ch.message && ch.message.content;
  const text = Array.isArray(c) ? c.map((x) => x.text || '').join('') : String(c || '');
  return { text, model: j.model || model, tokens: j.usage ? (j.usage.prompt_tokens || 0) + (j.usage.completion_tokens || 0) : null };
}

async function callGemini(apiKey, model, user, o = {}) {
  const base = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
  const j = await post('Gemini', `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': apiKey }, {
    systemInstruction: { parts: [{ text: o.system || SYSTEM }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { responseMimeType: 'application/json', responseJsonSchema: o.schema || SCHEMA, maxOutputTokens: 32768, temperature: 0.2 },
  });
  if (j.promptFeedback && j.promptFeedback.blockReason) throw fail(`Gemini a refusé d’analyser ces logs (${j.promptFeedback.blockReason})`, 422);
  const cand = (j.candidates || [])[0];
  if (!cand) throw fail('Réponse vide de Gemini', 502);
  if (cand.finishReason === 'MAX_TOKENS') throw fail('Réponse trop longue, interrompue : réessayez', 502);
  if (/SAFETY|PROHIBITED|BLOCKLIST|RECITATION/.test(cand.finishReason || '')) throw fail(`Gemini a refusé d’analyser ces logs (${cand.finishReason})`, 422);
  const text = ((cand.content && cand.content.parts) || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
  const u = j.usageMetadata;
  return { text, model: j.modelVersion || model, tokens: u ? (u.promptTokenCount || 0) + (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) : null };
}

const CALLS = { anthropic: callAnthropic, mistral: callMistral, gemini: callGemini };

/** JSON de la réponse, même entouré de ``` ou de texte ; champs manquants complétés. */
function parse(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let out;
  try { out = JSON.parse(t); } catch (_) {
    const a = t.indexOf('{'); const b = t.lastIndexOf('}');
    try { out = a >= 0 && b > a ? JSON.parse(t.slice(a, b + 1)) : null; } catch (__) { out = null; }
  }
  if (!out || typeof out !== 'object' || typeof out.summary !== 'string') throw fail('Réponse illisible de l’assistant : réessayez', 502);
  return {
    summary: out.summary, cause: String(out.cause || ''),
    steps: Array.isArray(out.steps) ? out.steps.map(String) : [],
    fixes: Array.isArray(out.fixes) ? out.fixes.filter((f) => f && typeof f.file === 'string').map((f) => ({ file: f.file, description: String(f.description || ''), search: String(f.search || ''), replace: String(f.replace || '') })) : [],
    confidence: ['haute', 'moyenne', 'faible'].includes(out.confidence) ? out.confidence : 'moyenne',
  };
}

async function diagnose(manager, name) {
  const c = conf();
  const keys = configured(c);
  if (!keys.length) throw bad('Ajoutez d’abord une clé API : Claude, Mistral ou Gemini (Système → Assistant IA)');
  // fournisseur choisi d'abord ; les autres prennent le relais s'il est en panne, à court de quota ou refuse
  const order = [c.provider, ...keys.filter((id) => id !== c.provider)].filter((id) => c.providers[id].apiKey);
  const chain = c.fallback ? order : order.slice(0, 1);
  const ctx = context(manager, name);
  const user = prompt(ctx);
  const tried = [];
  let first = null;
  for (const id of chain) {
    const t0 = Date.now();
    try {
      const r = await CALLS[id](c.providers[id].apiKey, modelOf(c, id), user);
      const out = parse(r.text);
      // une correction qui ne s'applique pas telle quelle est signalée, pas proposée en un geste
      const app = manager.get(name);
      out.fixes = out.fixes.map((f) => ({ ...f, ...check(app.dir, f) }));
      const ms = Date.now() - t0;
      log.info(name, `Diagnostic IA (${PROVIDERS[id].label}, ${r.model}, ${Math.round(ms / 1000)} s, ${r.tokens != null ? r.tokens : '?'} jetons)${tried.length ? ` après échec de ${tried.map((x) => PROVIDERS[x.provider].label).join(', ')}` : ''}`);
      return { ...out, provider: id, providerLabel: PROVIDERS[id].label, model: r.model, ms, tried, sent: { files: ctx.files.map((f) => f.file), logChars: ctx.logs.length } };
    } catch (e) {
      if (!e.status) throw e;
      first = first || e;
      tried.push({ provider: id, error: e.message });
      if (e.next === false) break;
    }
  }
  if (tried.length > 1) throw bad(`${first.message} — ${tried.slice(1).map((x) => `${PROVIDERS[x.provider].label} : ${x.error}`).join(' ; ')}`, first.status);
  throw first;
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


// ---------- réglages d'une app devinés à partir de son README ----------
const ENV_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['vars', 'services', 'notes'],
  properties: {
    vars: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['key', 'description', 'kind', 'required', 'default'],
        properties: {
          key: { type: 'string', description: 'Nom exact de la variable d’environnement, en MAJUSCULES.' },
          description: { type: 'string', description: 'À quoi elle sert, en français, une phrase.' },
          kind: { type: 'string', enum: ['generate', 'ask', 'default'], description: 'generate : secret propre à l’app (clé de session, JWT, chiffrement) à tirer au hasard ; ask : valeur que seul l’utilisateur connaît (clé d’un service extérieur, adresse, identifiant) ; default : valeur par défaut raisonnable.' },
          required: { type: 'boolean', description: 'L’app ne démarre pas sans elle.' },
          default: { type: 'string', description: 'Valeur par défaut pour kind=default, sinon vide.' },
        },
      },
    },
    services: { type: 'array', items: { type: 'string', enum: ['postgres', 'redis', 'mysql', 'mongo'] }, description: 'Services dont l’app a besoin.' },
    notes: { type: 'string', description: 'Ce qu’il faut savoir d’autre pour la lancer, en français, 1 à 3 phrases (vide si rien).' },
  },
};
const ENV_SYSTEM = `Tu aides StackDroid à préparer une app avant son premier démarrage. À partir du README et des fichiers fournis, liste les variables d'environnement qu'elle lit, avec leur nature. N'invente pas de variable absente des documents. Ignore PORT, HOST, NODE_ENV et les variables d'hébergeurs (Vercel, Heroku…). Pour une base PostgreSQL, indique « postgres » dans services plutôt que ses variables : StackDroid la fournit (DATABASE_URL et PG*). Réponds en français.`;

/** Fichiers lus pour deviner les réglages : README, fichiers d'exemple, dépendances, docker-compose. */
function envContext(dir) {
  const pick = ['README.md', 'README', 'readme.md', 'README.rst', 'README.txt', 'docs/configuration.md', 'docs/config.md', 'CONFIGURATION.md',
    '.env.example', '.env.sample', 'app.json', 'docker-compose.yml', 'compose.yaml', 'package.json', 'requirements.txt', 'pyproject.toml'];
  const out = []; let total = 0;
  for (const f of pick) {
    let t; try { t = fs.readFileSync(path.join(dir, f), 'utf8'); } catch (_) { continue; }
    t = t.slice(0, f.toLowerCase().startsWith('readme') ? 40000 : 8000);
    if (total + t.length > 70000) break;
    total += t.length; out.push({ file: f, text: t });
  }
  return out;
}

/** Fournisseurs à essayer, dans l'ordre (choisi d'abord, relais ensuite). */
function chain() {
  const c = conf(); const keys = configured(c);
  if (!keys.length) throw bad('Ajoutez d’abord une clé API : Claude, Mistral ou Gemini (Système → Assistant IA)');
  const order = [c.provider, ...keys.filter((id) => id !== c.provider)].filter((id) => c.providers[id].apiKey);
  return { c, ids: c.fallback ? order : order.slice(0, 1) };
}

/** Réglages proposés par l'IA : { vars, services, notes, provider, model }. */
async function suggestEnv(dir, { known = [] } = {}) {
  const docs = envContext(dir);
  if (!docs.length) throw bad('Aucun README ni fichier de configuration à lire dans ce projet', 404);
  const user = [...docs.map((d) => `Fichier ${d.file} :\n\`\`\`\n${d.text}\n\`\`\``),
    known.length ? `Déjà repérées par StackDroid (inutile de les répéter) : ${known.join(', ')}` : '',
    'Quelles variables d’environnement et quels services faut-il pour lancer cette app ?'].filter(Boolean).join('\n\n');
  const { c, ids } = chain(); let first = null; const tried = [];
  for (const id of ids) {
    try {
      const r = await CALLS[id](c.providers[id].apiKey, modelOf(c, id), user, { system: ENV_SYSTEM, schema: ENV_SCHEMA, name: 'reglages' });
      let t = String(r.text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''); let j;
      try { j = JSON.parse(t); } catch (_) { const a = t.indexOf('{'); const b = t.lastIndexOf('}'); try { j = JSON.parse(t.slice(a, b + 1)); } catch (__) { j = null; } }
      if (!j || !Array.isArray(j.vars)) throw fail('Réponse illisible de l’assistant : réessayez', 502);
      const vars = j.vars.filter((v) => v && /^[A-Za-z_][A-Za-z0-9_]{1,80}$/.test(v.key) && !known.includes(v.key)).slice(0, 40).map((v) => ({
        key: v.key, description: String(v.description || '').slice(0, 300), kind: ['generate', 'ask', 'default'].includes(v.kind) ? v.kind : 'ask',
        required: !!v.required, default: String(v.default || '').slice(0, 500) }));
      const services = (Array.isArray(j.services) ? j.services : []).filter((x) => ['postgres', 'redis', 'mysql', 'mongo'].includes(x));
      log.info('ia', `Réglages devinés (${PROVIDERS[id].label}, ${r.model}) : ${vars.length} variable(s)`);
      return { vars, services, notes: String(j.notes || '').slice(0, 600), provider: id, providerLabel: PROVIDERS[id].label, model: r.model, read: docs.map((d) => d.file) };
    } catch (e) {
      if (!e.status) throw e;
      first = first || e; tried.push(id);
      if (e.next === false) break;
    }
  }
  throw first;
}

module.exports = { suggestEnv, envContext, ENV_SCHEMA, view, update, diagnose, apply, context, citedFiles, check, detect, parse, SCHEMA, MODEL, PROVIDERS };
