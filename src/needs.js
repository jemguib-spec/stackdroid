'use strict';
// Ce dont une app a besoin pour démarrer, deviné à la création plutôt que découvert au premier plantage :
// - variables de .env.example (et variantes) et app.json (Heroku) ;
// - secrets propres à l'app (SESSION_SECRET, JWT_SECRET, APP_KEY…) : générés ;
// - clés de services tiers (Stripe, OpenAI, SMTP…) et valeurs à remplacer : demandées ;
// - base PostgreSQL : celle de StackDroid, branchée sur les noms de variables que l'app attend
//   (DATABASE_URL, POSTGRES_URL, DB_HOST/DB_USER…, ou JDBC pour Java) ;
// - Redis, MariaDB/MySQL : proposés (conteneur du catalogue) ;
// - images Docker connues (postgres, mariadb, keycloak, EJBCA…) : mots de passe et base proposés.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ENV_FILES = ['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults', 'example.env', 'env.example', '.env.local.example', '.env.development.example'];
// réglés par StackDroid ou sans intérêt à demander
const SKIP = /^(PORT|HOST|HOSTNAME|NODE_ENV|NODE_OPTIONS|TZ|PATH|HOME|LANG|DEBUG|LOG_LEVEL|CI|PWD|PG(HOST|PORT|USER|PASSWORD|DATABASE|SSLMODE))$/;
const SECRETISH = /(SECRET|PASSWORD|PASSWD|_PASS$|_PWD$|TOKEN|SALT|PEPPER|(^|_)KEY$|KEY_BASE|ENCRYPTION|SIGNING|PRIVATE)/;
// fournis par un service extérieur : impossible à inventer
const THIRD_PARTY = /^(STRIPE|OPENAI|ANTHROPIC|CLAUDE|MISTRAL|GEMINI|GOOGLE|GITHUB|GITLAB|AWS|S3|AZURE|GCP|FIREBASE|SUPABASE|SMTP|MAIL|EMAIL|SENDGRID|MAILGUN|MAILJET|BREVO|POSTMARK|RESEND|TWILIO|DISCORD|SLACK|TELEGRAM|FACEBOOK|META|TWITTER|APPLE|MICROSOFT|AUTH0|CLERK|OKTA|SENTRY|CLOUDINARY|MAPBOX|ALGOLIA|PUSHER|PAYPAL|SPOTIFY|NOTION|HUGGINGFACE|HF|REPLICATE|COHERE|GROQ|PINECONE|VERCEL|NETLIFY|CLOUDFLARE|CF|R2|B2|LINEAR|JIRA|SHOPIFY|DEEPL|ELEVENLABS|YOUTUBE|TWITCH|STEAM|RECAPTCHA|HCAPTCHA|TURNSTILE|OPENROUTER|LANGCHAIN|LANGSMITH|PLAUSIBLE|POSTHOG|MIXPANEL|SEGMENT|DATADOG|NEW_RELIC|VAPID)(_|$)|CLIENT_(ID|SECRET)|API_?KEY|ACCESS_KEY|ACCESS_TOKEN|AUTH_TOKEN|WEBHOOK|DSN$|BOT_TOKEN|APP_ID$/;
const AMBIGUOUS = { test: (k) => /TOKEN$/.test(k) && !OWN_TOKEN.test(k) };
const OWN_TOKEN = /^(ADMIN|CSRF|XSRF|SESSION|INTERNAL|SHARED|METRICS)_TOKEN$/;
const PLACEHOLDER = /^(|changeme|change[-_ ]?me.*|change[-_ ]?this.*|your[-_ ].*|your_.*|<.*>|\[.*\]|x{3,}|\*+|\.{3}|todo|tbd|replace.*|insert.*|put[-_ ].*|secret|password|example|test|null|none|undefined|sk-\.\.\..*|\.\.\.)$/i;
const POSTGRES_URL = /^(DATABASE_URL|DB_URL|DATABASE_URI|POSTGRES(QL)?_(URL|URI)|PG_(URL|URI|CONNECTION_STRING)|DIRECT_URL|DATABASE_PRIVATE_URL|[A-Z_]+_DATABASE_URL)$/;
const DB_PARTS = {
  host: /^(DB|DATABASE|POSTGRES(QL)?|PG)_(HOST|HOSTNAME|SERVER)$/,
  port: /^(DB|DATABASE|POSTGRES(QL)?|PG)_PORT$/,
  user: /^(DB|DATABASE|POSTGRES(QL)?|PG)_(USER|USERNAME|LOGIN)$/,
  password: /^(DB|DATABASE|POSTGRES(QL)?|PG)_(PASS|PASSWORD|PWD)$/,
  db: /^(DB|DATABASE|POSTGRES(QL)?|PG)_(NAME|DATABASE|DB)$|^POSTGRES_DB$/,
};
const REDIS_VAR = /^(REDIS_(URL|URI|HOST|TLS_URL)|KV_URL|CACHE_URL|BROKER_URL|CELERY_BROKER_URL|QUEUE_REDIS_URL)$/;

const NODE_DEPS = { redis: ['redis', 'ioredis', 'bull', 'bullmq', 'connect-redis', '@upstash/redis', 'kue', 'bee-queue'], mysql: ['mysql', 'mysql2', 'mariadb'], mongo: ['mongoose', 'mongodb'] };
const PY_DEPS = { redis: ['redis', 'celery', 'rq', 'django-redis', 'aioredis'], mysql: ['pymysql', 'mysqlclient', 'mysql-connector-python', 'aiomysql'], mongo: ['pymongo', 'motor', 'mongoengine'] };

// images Docker connues : variables à générer, à demander, ou base PostgreSQL à brancher ({url}, {host}…)
const IMAGES = [
  { re: /(^|\/)postgres(:|$)/, generate: ['POSTGRES_PASSWORD'] },
  { re: /(^|\/)(mysql|percona)(:|$)/, generate: ['MYSQL_ROOT_PASSWORD'] },
  { re: /(^|\/)mariadb(:|$)/, generate: ['MARIADB_ROOT_PASSWORD'] },
  { re: /(^|\/)mongo(:|$)/, defaults: { MONGO_INITDB_ROOT_USERNAME: 'admin' }, generate: ['MONGO_INITDB_ROOT_PASSWORD'] },
  { re: /(^|\/)rabbitmq(:|$)/, defaults: { RABBITMQ_DEFAULT_USER: 'admin' }, generate: ['RABBITMQ_DEFAULT_PASS'] },
  { re: /(^|\/)minio(:|$)/, defaults: { MINIO_ROOT_USER: 'admin' }, generate: ['MINIO_ROOT_PASSWORD'] },
  { re: /(^|\/)grafana(:|$)/, generate: ['GF_SECURITY_ADMIN_PASSWORD'] },
  { re: /(^|\/)keycloak(:|$)/, defaults: { KC_BOOTSTRAP_ADMIN_USERNAME: 'admin' }, generate: ['KC_BOOTSTRAP_ADMIN_PASSWORD'],
    database: { KC_DB: 'postgres', KC_DB_URL: 'jdbc:postgresql://{host}:{port}/{db}', KC_DB_USERNAME: '{user}', KC_DB_PASSWORD: '{password}' } },
  { re: /(^|\/)n8n(:|$)/, generate: ['N8N_ENCRYPTION_KEY'],
    database: { DB_TYPE: 'postgresdb', DB_POSTGRESDB_HOST: '{host}', DB_POSTGRESDB_PORT: '{port}', DB_POSTGRESDB_DATABASE: '{db}', DB_POSTGRESDB_USER: '{user}', DB_POSTGRESDB_PASSWORD: '{password}' } },
  { re: /(^|\/)gitea(:|$)/, database: { GITEA__database__DB_TYPE: 'postgres', GITEA__database__HOST: '{host}:{port}', GITEA__database__NAME: '{db}', GITEA__database__USER: '{user}', GITEA__database__PASSWD: '{password}' } },
  { re: /(^|\/)ejbca-ce(:|$)/, database: { DATABASE_JDBC_URL: 'jdbc:postgresql://{host}:{port}/{db}', DATABASE_USER: '{user}', DATABASE_PASSWORD: '{password}' },
    note: 'Sans base, EJBCA garde tout dans une base H2 en mémoire : vos certificats sont perdus au redémarrage.' },
  { re: /(^|\/)(nextcloud)(:|$)/, generate: ['NEXTCLOUD_ADMIN_PASSWORD'], defaults: { NEXTCLOUD_ADMIN_USER: 'admin' },
    database: { POSTGRES_HOST: '{host}:{port}', POSTGRES_DB: '{db}', POSTGRES_USER: '{user}', POSTGRES_PASSWORD: '{password}' } },
  { re: /(^|\/)(umami)(:|$)/, generate: ['APP_SECRET'], database: { DATABASE_URL: '{url}' } },
  { re: /(^|\/)(outline)(:|$)/, generate: ['SECRET_KEY', 'UTILS_SECRET'], database: { DATABASE_URL: '{url}', PGSSLMODE: 'disable' }, services: ['redis'] },
  { re: /(^|\/)(vaultwarden\/server|bitwarden)(:|$)/, generate: ['ADMIN_TOKEN'] },
  { re: /(^|\/)wordpress(:|$)/, services: ['mariadb'] },
];

/** Valeur aléatoire adaptée au nom (APP_KEY Laravel, clé de chiffrement de 32 caractères…) et à l'exemple. */
function generate(key, example = '') {
  if (/^APP_KEY$/.test(key) && (!example || /^base64:/.test(example))) return 'base64:' + crypto.randomBytes(32).toString('base64');
  if (example && !PLACEHOLDER.test(example) && /^[A-Za-z0-9]{16,128}$/.test(example)) {
    const hex = /^[a-f0-9]+$/i.test(example);
    const s = crypto.randomBytes(example.length).toString(hex ? 'hex' : 'base64').replace(/[^A-Za-z0-9]/g, '');
    return s.slice(0, example.length).padEnd(example.length, '0');
  }
  if (/ENCRYPTION|CRYPT|CIPHER/.test(key)) return crypto.randomBytes(16).toString('hex'); // 32 caractères (AES-256)
  if (/PASSWORD|PASS$|PWD$/.test(key)) return crypto.randomBytes(18).toString('base64url');
  return crypto.randomBytes(32).toString('hex');
}

/** Lignes KEY=valeur d'un fichier d'exemple, avec le commentaire qui précède (aide affichée). */
function parseEnvFile(text) {
  const out = []; let comment = '';
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { comment = ''; continue; }
    if (line.startsWith('#')) {
      const c = line.replace(/^#+\s*/, '');
      if (/^(export\s+)?[A-Z][A-Z0-9_]*=/.test(c)) { comment = ''; continue; } // variable commentée : facultative
      comment = (comment ? comment + ' ' : '') + c; continue;
    }
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1); else v = v.replace(/\s+#.*$/, '');
    out.push({ key: m[1], example: v, help: comment.slice(0, 200) });
    comment = '';
  }
  return out;
}

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } }
function readText(f) { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return ''; } }

/** Dépendances déclarées (Node, Python) → services voulus. */
function depServices(dir) {
  const found = new Set();
  const pkg = readJson(path.join(dir, 'package.json'));
  if (pkg) {
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    for (const [svc, list] of Object.entries(NODE_DEPS)) if (deps.some((d) => list.includes(d))) found.add(svc);
  }
  const py = (readText(path.join(dir, 'requirements.txt')) + '\n' + readText(path.join(dir, 'pyproject.toml'))).toLowerCase();
  if (py.trim()) for (const [svc, list] of Object.entries(PY_DEPS)) if (list.some((d) => new RegExp(`(^|[\\s"'\\[,])${d.replace(/[-]/g, '[-_]')}([\\s<>=~!;\\[,"']|$)`, 'm').test(py))) found.add(svc);
  return found;
}

const dbKindOf = (v) => (/^postgres(ql)?:/i.test(v) ? 'postgres' : /^(mysql|mariadb)/i.test(v) ? 'mysql' : /^mongodb/i.test(v) ? 'mongo' : /^(file:|sqlite)/i.test(v) ? 'sqlite' : null);

/**
 * Besoins d'un projet (dossier cloné). wantsPostgres : l'app a un pilote PostgreSQL (déjà détecté ailleurs).
 * → { vars: [{ key, kind: generate|ask|default|database, value, help, required }], database: { suggest, map }, services: [...] }
 */
function forProject(dir, { wantsPostgres = false } = {}) {
  const vars = new Map();
  const add = (key, x) => { if (!vars.has(key)) vars.set(key, { key, ...x }); };
  const map = {}; const services = depServices(dir);
  let dbHint = wantsPostgres;
  const entries = [];
  for (const f of ENV_FILES) { const t = readText(path.join(dir, f)); if (t) entries.push(...parseEnvFile(t).map((e) => ({ ...e, source: f }))); }
  // app.json (Heroku, Render…) : required, generator: "secret", addons
  const appJson = readJson(path.join(dir, 'app.json'));
  if (appJson && appJson.env && typeof appJson.env === 'object') {
    for (const [key, d] of Object.entries(appJson.env)) {
      const o = typeof d === 'object' && d ? d : { value: String(d) };
      entries.push({ key, example: o.value != null ? String(o.value) : '', help: String(o.description || '').slice(0, 200), required: o.required !== false && o.value == null, generator: o.generator, source: 'app.json' });
    }
    for (const a of appJson.addons || []) {
      const plan = String(typeof a === 'object' ? a.plan : a);
      if (/postgres/.test(plan)) dbHint = true;
      if (/redis/.test(plan)) services.add('redis');
    }
  }
  // type de base indiqué ailleurs (DB_CONNECTION=mysql, DB_DIALECT…)
  const dialect = (entries.find((e) => /^(DB_CONNECTION|DB_DIALECT|DB_TYPE|DB_CLIENT|DATABASE_TYPE|DB_ENGINE)$/.test(e.key)) || {}).example || '';
  const sqlish = /postgres|pgsql|^pg$/i.test(dialect) ? 'postgres' : /mysql|maria/i.test(dialect) ? 'mysql' : /sqlite/i.test(dialect) ? 'sqlite' : null;
  if (sqlish === 'mysql') services.add('mysql');

  for (const e of entries) {
    const { key, example } = e;
    if (SKIP.test(key)) continue;
    if (POSTGRES_URL.test(key)) {
      const k = dbKindOf(example) || sqlish || (key.includes('POSTGRES') || key.startsWith('PG') ? 'postgres' : null);
      if (k === 'postgres' || (!k && key === 'DATABASE_URL')) { dbHint = true; map[key] = '{url}'; add(key, { kind: 'database', help: e.help }); continue; }
      if (k === 'mysql') { services.add('mysql'); add(key, { kind: 'ask', help: e.help || 'Adresse MySQL/MariaDB (mysql://…)', service: 'mysql', value: example }); continue; }
      if (k === 'mongo') { services.add('mongo'); add(key, { kind: 'ask', help: e.help || 'Adresse MongoDB (mongodb://…)', service: 'mongo', value: example }); continue; }
      if (k === 'sqlite') { add(key, { kind: 'default', value: example, help: e.help }); continue; }
    }
    const part = Object.keys(DB_PARTS).find((p) => DB_PARTS[p].test(key));
    if (part && sqlish !== 'mysql' && sqlish !== 'sqlite') { dbHint = true; map[key] = `{${part}}`; add(key, { kind: 'database', help: e.help }); continue; }
    if (REDIS_VAR.test(key)) { services.add('redis'); add(key, { kind: 'ask', service: 'redis', value: example && !PLACEHOLDER.test(example) ? example : '', help: e.help || 'Adresse Redis (redis://127.0.0.1:6379)' }); continue; }
    const placeholder = PLACEHOLDER.test(example);
    const own = SECRETISH.test(key) && !THIRD_PARTY.test(key) && (placeholder || /^[A-Za-z0-9+/=_-]{16,}$/.test(example));
    // jeton sans préfixe connu (API_TOKEN…) : peut venir d'un service extérieur → demandé, avec « Générer »
    if (own && AMBIGUOUS.test(key) && e.generator !== 'secret') { add(key, { kind: 'ask', value: '', help: e.help, required: !!e.required, secret: true, generatable: true }); continue; }
    if (e.generator === 'secret' || own) {
      add(key, { kind: 'generate', value: generate(key, example), help: e.help, secret: true }); continue;
    }
    if (placeholder || THIRD_PARTY.test(key)) {
      add(key, { kind: 'ask', value: placeholder ? '' : example, help: e.help, required: !!e.required, secret: SECRETISH.test(key) || /API_?KEY|TOKEN|CLIENT_SECRET|DSN$/.test(key) }); continue;
    }
    add(key, { kind: 'default', value: example, help: e.help });
  }
  return { vars: [...vars.values()], database: { suggest: !!dbHint, map }, services: [...services].filter((s) => s !== 'postgres') };
}

/** Besoins d'une image Docker : règles connues + variables vides de type mot de passe déclarées par l'image. */
function forImage(ref, imageEnv = []) {
  const name = String(ref || '').toLowerCase();
  const vars = new Map(); const services = new Set(); let database = { suggest: false, map: {} }; const notes = [];
  for (const r of IMAGES) {
    if (!r.re.test(name)) continue;
    for (const [k, v] of Object.entries(r.defaults || {})) vars.set(k, { key: k, kind: 'default', value: v });
    for (const k of r.generate || []) vars.set(k, { key: k, kind: 'generate', value: generate(k), secret: true });
    if (r.database) database = { suggest: true, map: { ...r.database } };
    for (const s of r.services || []) services.add(s);
    if (r.note) notes.push(r.note);
  }
  for (const kv of imageEnv || []) {
    const i = String(kv).indexOf('='); const k = i > 0 ? kv.slice(0, i) : kv; const v = i > 0 ? kv.slice(i + 1) : '';
    if (!vars.has(k) && !v && SECRETISH.test(k) && !THIRD_PARTY.test(k)) vars.set(k, { key: k, kind: 'generate', value: generate(k), secret: true });
  }
  return { vars: [...vars.values()], database, services: [...services], notes };
}

/** Variables de base de données à partir du modèle ({url}, {host}…) et des accès de la base de l'app. */
function databaseEnv(map, d) {
  if (!map || !d) return {};
  const out = {};
  for (const [k, tpl] of Object.entries(map)) out[k] = String(tpl).replace(/\{(\w+)\}/g, (m, p) => (d[p] != null ? String(d[p]) : m));
  return out;
}

/** Services proposés : entrée du catalogue et variables qu'ils donnent à l'app. */
const SERVICES = {
  redis: { title: 'Redis', catalog: 'redis', env: () => ({ REDIS_URL: 'redis://127.0.0.1:6379' }) },
  mysql: { title: 'MariaDB (compatible MySQL)', catalog: 'mariadb', env: (s) => ({ DATABASE_URL: `mysql://app:${encodeURIComponent(s.MARIADB_PASSWORD || '')}@127.0.0.1:3306/app` }) },
  mariadb: { title: 'MariaDB', catalog: 'mariadb', env: (s) => ({ WORDPRESS_DB_HOST: '127.0.0.1:3306', WORDPRESS_DB_USER: 'app', WORDPRESS_DB_PASSWORD: s.MARIADB_PASSWORD || '', WORDPRESS_DB_NAME: 'app' }) },
  mongo: { title: 'MongoDB', catalog: null },
};

module.exports = { forProject, forImage, databaseEnv, generate, parseEnvFile, SERVICES, ENV_FILES };
