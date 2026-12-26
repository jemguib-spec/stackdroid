'use strict';
// Sources d'app autres que Git :
//   - archive envoyée depuis le téléphone (.zip, .tar.gz, .tgz) ;
//   - archive en ligne (https://…/projet.zip, « Download ZIP » de GitHub/GitLab, release…) ;
//   - paquet npm (le code publié d'un paquet, ex. un serveur prêt à lancer) ;
//   - dossier du téléphone (/sdcard/…) : copié dans StackDroid, puis resynchronisé à la demande ou
//     automatiquement — pratique avec un éditeur de code Android (Acode, Squircle…).
// Tout est en JavaScript (zlib de Node) : aucun binaire unzip/tar requis.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const MAX_ARCHIVE = 300 * 1024 * 1024;
const MAX_FILES = 50000;
// jamais copiés depuis un dossier du téléphone (générés, ou propres au téléphone)
const SYNC_SKIP = new Set(['node_modules', '.git', '.cache', '.next', '.turbo']);
// jamais écrasés lors d'une mise à jour depuis une archive (données de l'app)
const KEEP_ON_UPDATE = new Set(['node_modules', '.env', 'data', '.data', 'db', 'uploads', 'storage']);

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

// ---------- lecture d'archives ----------
/** Entrées d'un ZIP : [{ name, dir, data:Buffer, mode }] (stockées ou compressées « deflate »). */
function unzip(buf) {
  // fin du répertoire central (EOCD), cherchée depuis la fin (commentaire éventuel)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw err('Fichier ZIP invalide (fin de l’archive introuvable)');
  let count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  // ZIP64 : au-delà de 65535 entrées ou 4 Go, non pris en charge (rare pour du code)
  if (off === 0xffffffff || count === 0xffff) throw err('Archive ZIP64 non prise en charge (trop grande)');
  const out = [];
  while (count-- > 0) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw err('Fichier ZIP abîmé (répertoire central)');
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28); const xlen = buf.readUInt16LE(off + 30); const clen = buf.readUInt16LE(off + 32);
    const attr = buf.readUInt32LE(off + 38);
    const local = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nlen);
    off += 46 + nlen + xlen + clen;
    const dir = name.endsWith('/');
    let data = Buffer.alloc(0);
    if (!dir) {
      if (buf.readUInt32LE(local) !== 0x04034b50) throw err(`Fichier ZIP abîmé (${name})`);
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + csize);
      if (method === 0) data = Buffer.from(raw);
      else if (method === 8) data = zlib.inflateRawSync(raw);
      else throw err(`Compression ZIP non prise en charge (méthode ${method}) pour ${name}`);
    }
    const mode = (attr >>> 16) & 0o777;
    const link = ((attr >>> 16) & 0o170000) === 0o120000;
    if (!link) out.push({ name, dir, data, mode });
    if (out.length > MAX_FILES) throw err('Trop de fichiers dans l’archive');
  }
  return out;
}

/** Entrées d'un .tar (éventuellement gzip) : fichiers et dossiers seulement. */
function untar(buf) {
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_ARCHIVE * 3 });
  const out = []; let off = 0; let longName = null; let paxPath = null;
  const str = (a, b) => buf.toString('utf8', a, b).replace(/\0.*$/s, '');
  while (off + 512 <= buf.length) {
    if (buf.readUInt32LE(off) === 0 && buf.subarray(off, off + 512).every((x) => x === 0)) break;
    let name = str(off, off + 100);
    const mode = parseInt(str(off + 100, off + 108).trim() || '644', 8);
    const size = parseInt(str(off + 124, off + 136).trim() || '0', 8);
    const type = String.fromCharCode(buf[off + 156] || 48);
    const prefix = str(off + 345, off + 500);
    if (prefix) name = `${prefix}/${name}`;
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/s, ''); continue; }
    if (type === 'x') { const m = data.toString('utf8').match(/\d+ path=([^\n]+)\n/); paxPath = m ? m[1] : null; continue; }
    if (type === 'g') continue;
    if (longName) { name = longName; longName = null; }
    if (paxPath) { name = paxPath; paxPath = null; }
    if (type === '5') out.push({ name: name.endsWith('/') ? name : name + '/', dir: true, data: Buffer.alloc(0), mode });
    else if (type === '0' || type === '\0' || type === '7') out.push({ name, dir: false, data: Buffer.from(data), mode });
    if (out.length > MAX_FILES) throw err('Trop de fichiers dans l’archive');
  }
  return out;
}

function readArchive(buf, hint = '') {
  if (!buf || !buf.length) throw err('Archive vide');
  if (buf.readUInt32LE(0) === 0x04034b50 || /\.zip$/i.test(hint)) return unzip(buf);
  if ((buf[0] === 0x1f && buf[1] === 0x8b) || /\.(tgz|tar\.gz|tar)$/i.test(hint) || buf.toString('latin1', 257, 262) === 'ustar') return untar(buf);
  throw err('Format non reconnu : envoyez un .zip, .tar.gz ou .tgz');
}

/** Retire le dossier racine commun (« projet-main/ » des ZIP de GitHub, « package/ » de npm). */
function stripRoot(entries) {
  const files = entries.filter((e) => !e.dir && !/(^|\/)(__MACOSX|\.DS_Store)(\/|$)/.test(e.name));
  const firsts = new Set(files.map((e) => e.name.replace(/^\.?\//, '').split('/')[0]));
  const strip = firsts.size === 1 && files.every((e) => e.name.replace(/^\.?\//, '').includes('/'));
  return files.map((e) => {
    let n = e.name.replace(/^\.?\//, '');
    if (strip) n = n.split('/').slice(1).join('/');
    return { ...e, name: n };
  }).filter((e) => e.name);
}

/** Écrit les fichiers d'une archive dans `dir`, sans jamais en sortir. keep : noms de 1er niveau à ne pas écraser. */
function extractTo(entries, dir, { keep = null } = {}) {
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  let n = 0;
  for (const e of stripRoot(entries)) {
    const parts = e.name.split('/');
    if (parts.some((p) => p === '..' || p === '' || p === '.git')) continue;
    if (keep && keep.has(parts[0]) && fs.existsSync(path.join(root, parts[0]))) continue;
    const out = path.resolve(root, e.name);
    if (!out.startsWith(root + path.sep)) continue;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, e.data, { mode: e.mode & 0o111 ? 0o755 : 0o644 });
    n++;
  }
  if (!n) throw err('Archive sans fichier utilisable');
  return n;
}

// ---------- téléchargements ----------
async function download(url, { limit = MAX_ARCHIVE, headers = {}, onProgress = () => {} } = {}) {
  let u;
  try { u = new URL(url); } catch (_) { throw err('Adresse invalide'); }
  if (!/^https?:$/.test(u.protocol)) throw err('Seules les adresses http(s) sont acceptées');
  const res = await fetch(u, { headers: { 'User-Agent': 'droidnode', ...headers }, redirect: 'follow' }).catch((e) => { throw err(`Téléchargement impossible : ${e.cause ? e.cause.code || e.cause.message : e.message}`); });
  if (!res.ok) throw err(`Téléchargement refusé : HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > limit) throw err('Archive trop grosse', 413);
  const chunks = []; let size = 0;
  for await (const c of res.body) { size += c.length; if (size > limit) throw err('Archive trop grosse', 413); chunks.push(Buffer.from(c)); if (len) onProgress(Math.min(1, size / len)); }
  return { buf: Buffer.concat(chunks), name: path.basename(u.pathname), type: res.headers.get('content-type') || '' };
}

/** « github.com/moi/projet » (sans .git) → ZIP de la branche par défaut, si l'utilisateur colle un lien de page. */
function archiveUrl(input) {
  const s = String(input || '').trim();
  const gh = s.match(/^(?:https?:\/\/)?github\.com\/([^/]+)\/([^/#?]+?)(?:\/tree\/([^#?]+))?\/?$/i);
  if (gh && !/\.(zip|tgz|tar\.gz)$/i.test(s)) return `https://codeload.github.com/${gh[1]}/${gh[2]}/zip/${gh[3] ? `refs/heads/${gh[3]}` : 'HEAD'}`;
  return /^https?:\/\//i.test(s) ? s : `https://${s}`;
}

// ---------- npm ----------
const NPM_NAME = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i;
function registry() { return (process.env.DROIDNODE_NPM_REGISTRY || 'https://registry.npmjs.org').replace(/\/$/, ''); }
/** « nom », « nom@1.2.3 » ou « @scope/nom@latest » → { name, version, tarball }. */
async function npmResolve(spec) {
  const s = String(spec || '').trim().replace(/^npm:/, '');
  const at = s.lastIndexOf('@');
  const name = at > 0 ? s.slice(0, at) : s; const want = at > 0 ? s.slice(at + 1) : 'latest';
  if (!NPM_NAME.test(name)) throw err('Nom de paquet npm invalide');
  const res = await fetch(`${registry()}/${name.replace('/', '%2f')}`, { headers: { Accept: 'application/vnd.npm.install-v1+json', 'User-Agent': 'droidnode' } })
    .catch((e) => { throw err(`Registre npm injoignable : ${e.cause ? e.cause.code : e.message}`); });
  if (res.status === 404) throw err(`Paquet npm introuvable : ${name}`, 404);
  if (!res.ok) throw err(`Registre npm : HTTP ${res.status}`);
  const meta = await res.json();
  const version = (meta['dist-tags'] || {})[want] || want;
  const v = (meta.versions || {})[version];
  if (!v) throw err(`Version introuvable : ${name}@${want}`, 404);
  return { name, version, tarball: v.dist.tarball };
}

// ---------- dossier du téléphone ----------
function checkLocal(dir) {
  const abs = path.resolve(String(dir || ''));
  if (!dir || !fs.existsSync(abs)) throw err(`Dossier introuvable : ${abs}. Sur Android, autorisez l’accès aux fichiers.`);
  if (!fs.statSync(abs).isDirectory()) throw err('Ce n’est pas un dossier');
  try { fs.readdirSync(abs); } catch (e) { throw err(`Lecture du dossier refusée (${e.code}) : autorisez l’accès aux fichiers du téléphone`, 403); }
  return abs;
}
function walk(dir, fn, rel = '') {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (SYNC_SKIP.has(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(dir, fn, r);
    else if (e.isFile()) fn(r);
  }
}
/** Empreinte rapide d'un dossier (noms, tailles, dates) : détecte un changement sans tout relire. */
function signature(dir) {
  const h = crypto.createHash('sha1'); let n = 0;
  walk(dir, (r) => { const st = fs.statSync(path.join(dir, r)); h.update(`${r}\0${st.size}\0${st.mtimeMs}\n`); if (++n > MAX_FILES) throw err('Trop de fichiers'); });
  return h.digest('hex');
}
/**
 * Copie `src` → `dest` : fichiers nouveaux ou modifiés copiés, fichiers disparus de la source supprimés
 * (sauf node_modules, .env et dossiers de données, qui appartiennent à l'app). Renvoie le détail.
 */
function syncDir(src, dest) {
  src = checkLocal(src);
  fs.mkdirSync(dest, { recursive: true });
  const seen = new Set(); const changed = []; let n = 0;
  walk(src, (r) => {
    if (++n > MAX_FILES) throw err('Trop de fichiers dans le dossier');
    seen.add(r);
    const a = path.join(src, r); const b = path.join(dest, r);
    const sa = fs.statSync(a); let sb = null; try { sb = fs.statSync(b); } catch (_) { /* nouveau */ }
    if (sb && sb.size === sa.size && fs.readFileSync(a).equals(fs.readFileSync(b))) return;
    fs.mkdirSync(path.dirname(b), { recursive: true });
    fs.copyFileSync(a, b);
    changed.push(r);
  });
  const removed = [];
  if (fs.existsSync(dest)) {
    walk(dest, (r) => {
      if (seen.has(r) || KEEP_ON_UPDATE.has(r.split('/')[0])) return;
      fs.rmSync(path.join(dest, r), { force: true });
      removed.push(r);
    });
  }
  return { changed, removed, files: n };
}

module.exports = {
  unzip, untar, readArchive, stripRoot, extractTo, download, archiveUrl, npmResolve, checkLocal, signature, syncDir,
  KEEP_ON_UPDATE, MAX_ARCHIVE,
};
