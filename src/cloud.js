'use strict';
// Sauvegardes hors du téléphone : chaque sauvegarde (.dnbackup) est aussi envoyée dans un stockage en
// ligne, pour tout retrouver si le téléphone est perdu, volé ou cassé.
//
//   - WebDAV : Nextcloud, ownCloud, Koofr, pCloud, un NAS (Synology, QNAP…), Apache/Nginx WebDAV ;
//   - S3 : Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO, Scaleway… (signature AWS v4).
//
// Chiffrement facultatif mais conseillé (une sauvegarde contient secrets et tokens) : AES-256-GCM avec
// une clé tirée d'une phrase secrète (scrypt). Le stockage ne voit que des octets illisibles ; la phrase
// n'est jamais envoyée. Format : « SDENC1 » + sel (16) + iv (12) + tag (16) + données chiffrées ; pour un
// fichier envoyé au fil de l'eau (sauvegarde complète) : « SDENC2 » + sel + iv + données chiffrées + tag.
//
// Réglages dans settings.json (clé « cloud ») ; mots de passe et clés masqués dans l'API.
const crypto = require('crypto');
const fs = require('fs');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const settings = require('./settings');
const log = require('./logger');

const MASK = '••••••';
const SECRET = ['password', 'secretKey', 'passphrase'];
const MAGIC = Buffer.from('SDENC1');
const FILE_RE = /^[\w.-]+\.dnbackup$/;
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

function conf() { return settings.get('cloud', null); }
function view() {
  const c = conf();
  if (!c) return { configured: false };
  const v = { configured: true, ...c };
  for (const k of SECRET) if (v[k]) v[k] = MASK;
  v.encrypted = !!c.passphrase;
  return v;
}

function update(body) {
  if (body === null || (body && body.type === null)) { settings.set('cloud', null); return view(); }
  const cur = conf() || {};
  const c = { ...cur };
  for (const k of ['type', 'url', 'user', 'password', 'endpoint', 'region', 'bucket', 'accessKey', 'secretKey', 'prefix', 'passphrase']) {
    if (!(k in body)) continue;
    if (body[k] === MASK) continue;
    c[k] = body[k] == null ? '' : String(body[k]).trim();
  }
  if ('auto' in body) c.auto = !!body.auto;
  if ('keep' in body) c.keep = Math.max(1, Math.min(365, Number(body.keep) || 14));
  if (c.keep == null) c.keep = 14;
  if (c.auto == null) c.auto = true;
  if (c.type === 'webdav') {
    try { const u = new URL(c.url); if (!/^https?:$/.test(u.protocol)) throw 0; } catch (_) { throw bad('Adresse WebDAV invalide (https://…)'); }
    c.url = c.url.replace(/\/+$/, '') + '/';
  } else if (c.type === 's3') {
    if (!c.bucket || !/^[a-z0-9][a-z0-9.-]{1,62}$/.test(c.bucket)) throw bad('Nom de bucket invalide');
    if (!c.accessKey || !c.secretKey) throw bad('Clé d’accès et clé secrète requises');
    if (c.endpoint) { try { const u = new URL(/^https?:\/\//.test(c.endpoint) ? c.endpoint : `https://${c.endpoint}`); c.endpoint = u.origin; } catch (_) { throw bad('Adresse du service S3 invalide'); } }
    c.region = c.region || (c.endpoint && /r2\.cloudflarestorage\.com/.test(c.endpoint) ? 'auto' : 'us-east-1');
  } else throw bad('Type de stockage inconnu (webdav ou s3)');
  c.prefix = String(c.prefix || 'stackdroid').replace(/^\/+|\/+$/g, '').replace(/[^\w./-]/g, '_');
  if (c.passphrase && c.passphrase.length < 8) throw bad('Phrase secrète trop courte (8 caractères au moins)');
  settings.set('cloud', c);
  return view();
}

// ---------- chiffrement ----------
function encrypt(buf, passphrase) {
  const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const ci = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([ci.update(buf), ci.final()]);
  return Buffer.concat([MAGIC, salt, iv, ci.getAuthTag(), data]);
}
const isEncrypted = (buf) => buf.length > 50 && buf.subarray(0, 6).equals(MAGIC);
function decrypt(buf, passphrase) {
  if (!isEncrypted(buf)) return buf;
  if (!passphrase) throw bad('Sauvegarde chiffrée : indiquez la phrase secrète dans les réglages du stockage');
  const salt = buf.subarray(6, 22); const iv = buf.subarray(22, 34); const tag = buf.subarray(34, 50);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const de = crypto.createDecipheriv('aes-256-gcm', key, iv); de.setAuthTag(tag);
  try { return Buffer.concat([de.update(buf.subarray(50)), de.final()]); } catch (_) { throw bad('Phrase secrète incorrecte (ou fichier abîmé)'); }
}

// Fichiers de plusieurs Go : chiffrés et déchiffrés par morceaux, sans passer par la mémoire.
const MAGIC2 = Buffer.from('SDENC2');
const keyOf = (passphrase, salt) => crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
/** Contenu à envoyer pour un fichier : { stream(), size }. */
function source(file, passphrase) {
  const { size } = fs.statSync(file);
  if (!passphrase) return { size, stream: () => fs.createReadStream(file, { highWaterMark: 1 << 20 }) };
  return { size: size + 50, stream: () => {
    const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12);
    const ci = crypto.createCipheriv('aes-256-gcm', keyOf(passphrase, salt), iv);
    const t = new Transform({ transform(b, _, cb) { cb(null, ci.update(b)); }, flush(cb) { this.push(ci.final()); this.push(ci.getAuthTag()); cb(); } });
    t.push(Buffer.concat([MAGIC2, salt, iv]));
    const src = fs.createReadStream(file, { highWaterMark: 1 << 20 }); src.on('error', (e) => t.destroy(e)); t.on('close', () => src.destroy());
    return src.pipe(t);
  } };
}
/** Déchiffre un fichier téléchargé, sur place (les deux formats ; sans effet s'il n'est pas chiffré). */
async function decryptFile(file, passphrase) {
  const { size } = fs.statSync(file); const fd = fs.openSync(file, 'r'); const head = Buffer.alloc(34); const tag = Buffer.alloc(16);
  try { fs.readSync(fd, head, 0, 34, 0); if (size >= 50) fs.readSync(fd, tag, 0, 16, size - 16); } finally { fs.closeSync(fd); }
  if (size > 50 && head.subarray(0, 6).equals(MAGIC)) { fs.writeFileSync(file, decrypt(fs.readFileSync(file), passphrase)); return; }
  if (size < 50 || !head.subarray(0, 6).equals(MAGIC2)) return;
  if (!passphrase) throw bad('Sauvegarde chiffrée : indiquez la phrase secrète dans les réglages du stockage');
  const de = crypto.createDecipheriv('aes-256-gcm', keyOf(passphrase, head.subarray(6, 22)), head.subarray(22, 34)); de.setAuthTag(tag);
  const out = `${file}.clair.part`;
  try {
    await pipeline(size > 50 ? fs.createReadStream(file, { start: 34, end: size - 17, highWaterMark: 1 << 20 }) : [], de, fs.createWriteStream(out, { mode: 0o600 }));
    fs.renameSync(out, file);
  } catch (e) { fs.rmSync(out, { force: true }); throw e.code === 'ENOSPC' ? e : bad('Phrase secrète incorrecte (ou fichier abîmé)'); }
}
/** PUT d'un flux de taille connue. Abandon après 2 minutes sans le moindre octet, pas après 2 minutes d'envoi. */
function upload(url, headers, { stream, size }) {
  return new Promise((resolve, reject) => {
    const src = stream();
    const req = require(url.startsWith('https:') ? 'https' : 'http').request(url, { method: 'PUT', headers: { 'User-Agent': 'StackDroid', ...headers, 'Content-Length': size } }, (r) => {
      r.resume(); r.on('error', reject); r.on('end', () => resolve({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode }));
    });
    const fail = (e) => { src.destroy(); req.destroy(); reject(bad(`Envoi interrompu : ${e.message}`, 502)); };
    req.setTimeout(120000, () => fail(new Error('le stockage ne répond plus')));
    req.on('error', fail); src.on('error', fail); src.pipe(req);
  });
}

// ---------- WebDAV ----------
function davAuth(c) { return c.user ? { Authorization: `Basic ${Buffer.from(`${c.user}:${c.password || ''}`).toString('base64')}` } : {}; }
async function dav(c, method, rel, body, headers = {}, { src = null, signal = AbortSignal.timeout(120000) } = {}) {
  const url = new URL(rel.split('/').map(encodeURIComponent).join('/'), c.url).toString();
  if (src) return upload(url, { ...davAuth(c), ...headers }, src);
  const r = await fetch(url, { method, headers: { 'User-Agent': 'StackDroid', ...davAuth(c), ...headers }, body, signal });
  return r;
}
const httpErr = (r, what) => bad(`${what} : HTTP ${r.status}${r.status === 401 || r.status === 403 ? ' (identifiants refusés)' : r.status === 404 ? ' (dossier introuvable)' : r.status === 507 ? ' (stockage plein)' : ''}`, 502);

// ---------- S3 (signature v4) ----------
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
const s3enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
function s3url(c, key = '', query = {}) {
  const base = c.endpoint || `https://s3.${c.region}.amazonaws.com`;
  const p = `/${c.bucket}${key ? '/' + key.split('/').map(s3enc).join('/') : ''}`;
  const qs = Object.keys(query).sort().map((k) => `${s3enc(k)}=${s3enc(query[k])}`).join('&');
  return { url: `${base}${p}${qs ? '?' + qs : ''}`, path: p, qs, host: new URL(base).host };
}
async function s3(c, method, key, body = null, query = {}, { src = null, signal = AbortSignal.timeout(120000) } = {}) {
  const { url, path: p, qs, host } = s3url(c, key, query);
  const now = new Date(); const amz = now.toISOString().replace(/[-:]|\.\d{3}/g, ''); const day = amz.slice(0, 8);
  const payload = src ? 'UNSIGNED-PAYLOAD' : sha(body || '');
  const headers = { host, 'x-amz-content-sha256': payload, 'x-amz-date': amz };
  const signed = Object.keys(headers).sort();
  const canon = [method, p, qs, signed.map((h) => `${h}:${headers[h]}\n`).join(''), signed.join(';'), payload].join('\n');
  const scope = `${day}/${c.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amz, scope, sha(canon)].join('\n');
  const kSig = hmac(hmac(hmac(hmac(`AWS4${c.secretKey}`, day), c.region), 's3'), 'aws4_request');
  const auth = `AWS4-HMAC-SHA256 Credential=${c.accessKey}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${crypto.createHmac('sha256', kSig).update(toSign).digest('hex')}`;
  const { host: _h, ...send } = headers;
  if (src) return upload(url, { ...send, Authorization: auth }, src);
  return fetch(url, { method, headers: { ...send, Authorization: auth, 'User-Agent': 'StackDroid' }, body, signal });
}

// ---------- opérations ----------
function need() { const c = conf(); if (!c) throw bad('Aucun stockage en ligne configuré'); return c; }

/** Envoie un contenu en mémoire, ou un fichier (chemin) sans le charger. */
async function put(name, what, c = need()) {
  const src = typeof what === 'string' ? source(what, c.passphrase) : null;
  const data = src ? null : c.passphrase ? encrypt(what, c.passphrase) : what;
  const size = src ? src.size : data.length;
  if (src && c.type === 's3' && size > 5 * 1024 ** 3) throw bad('Plus de 5 Go : S3 refuse ce fichier en un seul envoi, enregistrez-le ailleurs', 413);
  if (c.type === 'webdav') {
    // dossier créé au besoin (MKCOL renvoie 405 s'il existe déjà)
    let acc = '';
    for (const part of c.prefix.split('/').filter(Boolean)) { acc += part + '/'; await dav(c, 'MKCOL', acc).catch(() => {}); }
    const r = await dav(c, 'PUT', `${c.prefix}/${name}`, data, { 'Content-Type': 'application/octet-stream' }, { src });
    if (!r.ok) throw httpErr(r, 'Envoi refusé');
  } else {
    const r = await s3(c, 'PUT', `${c.prefix}/${name}`, data, {}, { src });
    if (!r.ok) throw httpErr(r, `Envoi refusé${r.status === 403 ? '' : ''}`);
  }
  return { name, size, encrypted: !!c.passphrase };
}

async function list(c = need()) {
  const out = [];
  if (c.type === 'webdav') {
    const r = await dav(c, 'PROPFIND', `${c.prefix}/`, '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>', { Depth: '1', 'Content-Type': 'application/xml' });
    if (r.status === 404) return [];
    if (!r.ok) throw httpErr(r, 'Lecture du dossier refusée');
    const xml = await r.text();
    for (const m of xml.matchAll(/<(?:\w+:)?response\b[\s\S]*?<\/(?:\w+:)?response>/gi)) {
      const href = decodeURIComponent(((m[0].match(/<(?:\w+:)?href>([^<]+)</i) || [])[1] || '').trim());
      const name = href.replace(/\/+$/, '').split('/').pop();
      if (!FILE_RE.test(name)) continue;
      const size = Number((m[0].match(/getcontentlength>(\d+)</i) || [])[1] || 0);
      const mod = (m[0].match(/getlastmodified>([^<]+)</i) || [])[1];
      out.push({ name, size, at: mod ? new Date(mod).toISOString() : null });
    }
  } else {
    let token = null;
    do {
      const q = { 'list-type': '2', prefix: `${c.prefix}/`, ...(token ? { 'continuation-token': token } : {}) };
      const r = await s3(c, 'GET', '', null, q);
      if (!r.ok) throw httpErr(r, 'Liste refusée');
      const xml = await r.text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = (m[1].match(/<Key>([^<]+)<\/Key>/) || [])[1] || '';
        const name = key.split('/').pop();
        if (!FILE_RE.test(name)) continue;
        out.push({ name, size: Number((m[1].match(/<Size>(\d+)/) || [])[1] || 0), at: (m[1].match(/<LastModified>([^<]+)/) || [])[1] || null });
      }
      token = /<IsTruncated>true/.test(xml) ? ((xml.match(/<NextContinuationToken>([^<]+)/) || [])[1] || null) : null;
    } while (token);
  }
  return out.sort((a, b) => String(b.at || b.name).localeCompare(String(a.at || a.name)));
}

async function get(name, c = need()) {
  if (!FILE_RE.test(String(name))) throw bad('Nom de sauvegarde invalide');
  const r = c.type === 'webdav' ? await dav(c, 'GET', `${c.prefix}/${name}`) : await s3(c, 'GET', `${c.prefix}/${name}`);
  if (!r.ok) throw httpErr(r, 'Téléchargement refusé');
  return decrypt(Buffer.from(await r.arrayBuffer()), c.passphrase);
}

/** Télécharge une sauvegarde dans un fichier (déchiffrée), sans la charger en mémoire. */
async function getFile(name, file, c = need()) {
  if (!FILE_RE.test(String(name))) throw bad('Nom de sauvegarde invalide');
  const stop = new AbortController(); let timer; const alive = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(new Error('le stockage ne répond plus')), 120000); };
  alive();
  try {
    const opt = { signal: stop.signal };
    const r = c.type === 'webdav' ? await dav(c, 'GET', `${c.prefix}/${name}`, undefined, {}, opt) : await s3(c, 'GET', `${c.prefix}/${name}`, null, {}, opt);
    if (!r.ok) throw httpErr(r, 'Téléchargement refusé');
    await pipeline(r.body, new Transform({ transform(b, _, cb) { alive(); cb(null, b); } }), fs.createWriteStream(file, { mode: 0o600 }));
  } finally { clearTimeout(timer); }
  await decryptFile(file, c.passphrase);
}

async function remove(name, c = need()) {
  if (!FILE_RE.test(String(name))) throw bad('Nom de sauvegarde invalide');
  const r = c.type === 'webdav' ? await dav(c, 'DELETE', `${c.prefix}/${name}`) : await s3(c, 'DELETE', `${c.prefix}/${name}`);
  if (!r.ok && r.status !== 404) throw httpErr(r, 'Suppression refusée');
  return { ok: true };
}

/** Garde les `keep` sauvegardes automatiques les plus récentes en ligne. */
async function prune(c = need()) {
  const autos = (await list(c)).filter((x) => x.name.startsWith('auto-'));
  let removed = 0;
  for (const x of autos.slice(c.keep || 14)) { await remove(x.name, c).catch(() => {}); removed++; }
  return removed;
}

/** Garde en ligne les `keep` fichiers les plus récents dont le nom commence ainsi (la date est dans le nom). */
async function prunePrefix(prefix, keep, c = need()) {
  const old = (await list(c)).map((x) => x.name).filter((n) => n.startsWith(prefix)).sort().reverse().slice(keep);
  for (const n of old) await remove(n, c);
  return old.length;
}

/** Envoie un petit fichier, le relit, l'efface : identifiants, droits et phrase secrète vérifiés. */
async function test() {
  const c = need(); const name = `test-${Date.now()}.dnbackup`;
  const payload = Buffer.from(`StackDroid ${new Date().toISOString()}`);
  await put(name, payload, c);
  const back = await get(name, c);
  await remove(name, c);
  if (!back.equals(payload)) throw bad('Le fichier relu ne correspond pas', 502);
  return { ok: true, files: (await list(c)).length };
}

/** Après chaque sauvegarde (manuelle, ou automatique si « auto ») : envoi, puis ménage. */
async function afterBackup(file, data, { auto = false } = {}) {
  const c = conf();
  if (!c || (auto && !c.auto)) return null;
  try {
    const r = await put(file, data, c);
    if (auto) await prune(c).catch(() => {});
    settings.set('cloudLast', { at: new Date().toISOString(), file, ok: true });
    log.info('sauvegarde', `${file} envoyée en ligne (${c.type}${c.passphrase ? ', chiffrée' : ''})`);
    return r;
  } catch (e) {
    settings.set('cloudLast', { at: new Date().toISOString(), file, ok: false, error: e.message });
    log.warn('sauvegarde', `${file} non envoyée en ligne : ${e.message}`);
    throw e;
  }
}
function last() { return settings.get('cloudLast', null); }

module.exports = { view, update, put, list, get, getFile, remove, prune, prunePrefix, test, afterBackup, last, encrypt, decrypt, isEncrypted, MASK };
