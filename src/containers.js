'use strict';
// Conteneurs : n'importe quelle image Docker / OCI (Docker Hub, ghcr.io, quay.io…) lancée sur le
// téléphone SANS root et SANS machine virtuelle.
//
//  - Téléchargement : API standard des registres (v2), la variante de l'image qui correspond au
//    processeur du téléphone (arm64 en général) est choisie toute seule.
//  - Système de fichiers : les couches de l'image sont extraites l'une sur l'autre dans
//    <app>/rootfs (fichiers « .wh. » de suppression gérés comme Docker).
//  - Lancement : proot (paquet Termux, livré dans l'APK) fait croire au programme qu'il tourne
//    dans ce dossier comme racine, en utilisateur root. Pas d'isolation réseau : les ports ouverts
//    par le conteneur le sont directement sur le téléphone.
//  - Données : les dossiers « VOLUME » de l'image (et ceux ajoutés à la main) vivent dans
//    <app>/volumes et sont conservés quand le conteneur est recréé ou que l'image est mise à jour.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { HOME, isAndroid } = require('./paths');

const CACHE = path.join(HOME, 'containers');
const BLOBS = path.join(CACHE, 'blobs');
const DOCKER_HUB = 'registry-1.docker.io';
const UA = 'StackDroid';
const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const INDEX_TYPES = /manifest\.list|image\.index/;
// ports interdits sans root sur Android : proot (option -p de Termux) les décale de +2000 (80 → 2080)
const LOW_PORT_SHIFT = 2000;

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

// Images proposées dans l'interface (toutes existent en arm64)
const SUGGESTIONS = [
  { image: 'keyfactor/ejbca-ce', title: 'EJBCA', description: 'Autorité de certification (PKI)', ports: [8080, 8443], env: { TLS_SETUP_ENABLED: 'simple' } },
  { image: 'nginx:alpine', title: 'Nginx', description: 'Serveur web / proxy', ports: [80] },
  { image: 'redis:alpine', title: 'Redis', description: 'Base clé-valeur en mémoire', ports: [6379] },
  { image: 'mariadb', title: 'MariaDB', description: 'Base de données MySQL', ports: [3306] },
  { image: 'louislam/uptime-kuma', title: 'Uptime Kuma', description: 'Surveillance de sites', ports: [3001] },
  { image: 'n8nio/n8n', title: 'n8n', description: 'Automatisations', ports: [5678] },
  { image: 'node:22-alpine', title: 'Node.js (Alpine)', description: 'Node avec compilateur via apk', ports: [] },
  { image: 'python:3-alpine', title: 'Python', description: 'Python 3', ports: [] },
  { image: 'alpine', title: 'Alpine Linux', description: 'Linux minimal (apk)', ports: [] },
  { image: 'debian:stable-slim', title: 'Debian', description: 'Linux complet (apt)', ports: [] },
];

// ---------- références d'image ----------
/**
 * « nginx », « nginx:1.27 », « keyfactor/ejbca-ce », « ghcr.io/moi/app@sha256:… »,
 * « docker pull redis » ou une adresse hub.docker.com/r/… → { registry, repo, tag, digest, name }.
 */
function parseRef(input) {
  let s = String(input || '').trim().replace(/^docker\s+(pull|run)\s+/i, '').split(/\s+/)[0] || '';
  s = s.replace(/^https?:\/\//, '');
  const hub = s.match(/^hub\.docker\.com\/(?:r\/|_\/)?([^?#]+?)\/?(?:[?#].*)?$/);
  if (hub) s = hub[1].replace(/\/tags$/, '');
  if (!s) throw err('Indiquez une image (ex. nginx, keyfactor/ejbca-ce, ghcr.io/moi/app:1.0)');
  let digest = null;
  const at = s.indexOf('@');
  if (at >= 0) { digest = s.slice(at + 1); s = s.slice(0, at); if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw err('Empreinte invalide (sha256:…)'); }
  const parts = s.split('/');
  let registry = 'docker.io';
  if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === 'localhost')) registry = parts.shift().toLowerCase();
  let last = parts.pop(); let tag = null;
  const c = last.lastIndexOf(':');
  if (c > 0) { tag = last.slice(c + 1); last = last.slice(0, c); }
  parts.push(last);
  let repo = parts.join('/').toLowerCase();
  if (registry === 'docker.io' || registry === 'index.docker.io' || registry === DOCKER_HUB) {
    registry = 'docker.io';
    if (!repo.includes('/')) repo = `library/${repo}`;
  }
  if (!/^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$/.test(repo)) throw err(`Nom d'image invalide : ${repo}`);
  if (tag && !/^[\w][\w.-]{0,127}$/.test(tag)) throw err(`Étiquette invalide : ${tag}`);
  if (!tag && !digest) tag = 'latest';
  const short = registry === 'docker.io' ? repo.replace(/^library\//, '') : `${registry}/${repo}`;
  return { registry, repo, tag, digest, name: `${short}${tag ? ':' + tag : ''}${digest ? '@' + digest : ''}` };
}

function registryHost(ref) { return ref.registry === 'docker.io' ? DOCKER_HUB : ref.registry; }
function registryBase(ref) {
  const h = registryHost(ref);
  return `${/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(h) || process.env.DROIDNODE_REGISTRY_HTTP === '1' ? 'http' : 'https'}://${h}`;
}

/** Plateforme du téléphone, au sens des images (linux/arm64, linux/arm/v7, linux/amd64). */
function platform() {
  const forced = process.env.DROIDNODE_CONTAINER_ARCH;
  if (forced) { const [architecture, variant] = forced.split('/'); return { os: 'linux', architecture, variant: variant || null }; }
  const map = { arm64: ['arm64', null], arm: ['arm', 'v7'], x64: ['amd64', null], ia32: ['386', null], riscv64: ['riscv64', null], ppc64: ['ppc64le', null], s390x: ['s390x', null] };
  const [architecture, variant] = map[process.arch] || [process.arch, null];
  return { os: 'linux', architecture, variant };
}
const platformName = (p) => `${p.os}/${p.architecture}${p.variant ? '/' + p.variant : ''}`;

// ---------- registre ----------
class Registry {
  constructor(ref, auth = null) { this.ref = ref; this.base = registryBase(ref); this.auth = auth; this.token = null; }

  async fetch(url, { accept, method = 'GET' } = {}) {
    const headers = { 'User-Agent': UA };
    if (accept) headers.Accept = accept;
    const go = () => fetch(url, { method, headers: { ...headers, ...(this.token ? { Authorization: this.token } : {}) }, redirect: 'follow' })
      .catch((e) => { throw err(`Registre ${registryHost(this.ref)} injoignable : ${e.cause ? e.cause.code || e.cause.message : e.message}`, 502); });
    let res = await go();
    if (res.status === 401 && !this.triedAuth) {
      this.triedAuth = true;
      await this.login(res.headers.get('www-authenticate') || '');
      res = await go();
    }
    if (res.status === 401 || res.status === 403) throw err(`Accès refusé à ${this.ref.name} : image privée ou inexistante`, 404);
    if (res.status === 404) throw err(`Image introuvable : ${this.ref.name}`, 404);
    if (res.status === 429) {
      throw err(this.ref.registry === 'docker.io'
        ? 'Trop de téléchargements depuis Docker Hub pour l\'instant (limite des comptes anonymes) : réessayez dans quelques heures'
        : `Le registre ${registryHost(this.ref)} limite les téléchargements pour l'instant : réessayez plus tard`, 429);
    }
    if (!res.ok) throw err(`Registre : HTTP ${res.status} pour ${url}`, 502);
    return res;
  }

  /** Jeton d'accès (anonyme, ou avec identifiants) d'après l'en-tête WWW-Authenticate. */
  async login(header) {
    const basic = this.auth ? 'Basic ' + Buffer.from(`${this.auth.username}:${this.auth.password}`).toString('base64') : null;
    if (/^basic/i.test(header)) { if (basic) this.token = basic; return; }
    const params = {};
    for (const m of header.replace(/^bearer\s+/i, '').matchAll(/(\w+)="([^"]*)"/g)) params[m[1]] = m[2];
    if (!params.realm) return;
    const u = new URL(params.realm);
    if (params.service) u.searchParams.set('service', params.service);
    u.searchParams.set('scope', params.scope || `repository:${this.ref.repo}:pull`);
    const res = await fetch(u, { headers: { 'User-Agent': UA, ...(basic ? { Authorization: basic } : {}) } })
      .catch((e) => { throw err(`Authentification du registre impossible : ${e.cause ? e.cause.code : e.message}`, 502); });
    if (!res.ok) throw err(`Authentification refusée par le registre (HTTP ${res.status})`, 403);
    const j = await res.json();
    const t = j.token || j.access_token;
    if (t) this.token = 'Bearer ' + t;
  }

  async manifest(reference) {
    const res = await this.fetch(`${this.base}/v2/${this.ref.repo}/manifests/${reference}`, { accept: ACCEPT });
    const buf = Buffer.from(await res.arrayBuffer());
    const digest = res.headers.get('docker-content-digest') || 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
    const json = JSON.parse(buf.toString('utf8'));
    return { json, digest, type: json.mediaType || res.headers.get('content-type') || '' };
  }

  blobUrl(digest) { return `${this.base}/v2/${this.ref.repo}/blobs/${digest}`; }

  async blobJson(digest) {
    const res = await this.fetch(this.blobUrl(digest));
    const buf = Buffer.from(await res.arrayBuffer());
    if ('sha256:' + crypto.createHash('sha256').update(buf).digest('hex') !== digest) throw err('Configuration de l\'image corrompue (empreinte différente)', 502);
    return JSON.parse(buf.toString('utf8'));
  }
}

/**
 * Lit la description de l'image (sans télécharger les couches) : variante pour ce téléphone,
 * couches, ports, variables, volumes, commande.
 */
async function inspect(input, { auth = null } = {}) {
  const ref = typeof input === 'string' ? parseRef(input) : input;
  const reg = new Registry(ref, auth);
  let m = await reg.manifest(ref.digest || ref.tag);
  const plat = platform();
  let platforms = null;
  if (INDEX_TYPES.test(m.type) || Array.isArray(m.json.manifests)) {
    const list = (m.json.manifests || []).filter((x) => x.platform && x.platform.os !== 'unknown');
    platforms = list.map((x) => platformName({ os: x.platform.os, architecture: x.platform.architecture, variant: x.platform.variant }));
    const same = list.filter((x) => x.platform.os === 'linux' && x.platform.architecture === plat.architecture);
    const pick = same.find((x) => !plat.variant || !x.platform.variant || x.platform.variant === plat.variant)
      || (plat.architecture === 'arm' ? null : same[0]);
    if (!pick) {
      throw err(`« ${ref.name} » n'existe pas pour ce téléphone (${platformName(plat)}). Variantes publiées : ${[...new Set(platforms)].join(', ') || 'aucune'}. Cherchez une autre étiquette ou une autre image compatible ARM.`, 422);
    }
    m = await reg.manifest(pick.digest);
  }
  const man = m.json;
  if (!man.config || !Array.isArray(man.layers)) throw err('Format d\'image non pris en charge (manifeste v1 ?)', 422);
  const cfgBlob = await reg.blobJson(man.config.digest);
  const arch = cfgBlob.architecture;
  if (!platforms && arch && arch !== plat.architecture) {
    throw err(`« ${ref.name} » est publiée seulement pour ${cfgBlob.os || 'linux'}/${arch}, pas pour ce téléphone (${platformName(plat)}).`, 422);
  }
  const c = cfgBlob.config || {};
  return {
    ref, name: ref.name, digest: m.digest, configDigest: man.config.digest,
    platform: platformName({ os: cfgBlob.os || 'linux', architecture: arch || plat.architecture, variant: cfgBlob.variant || null }),
    platforms,
    layers: man.layers.map((l) => ({ digest: l.digest, size: l.size, mediaType: l.mediaType || '' })),
    size: man.layers.reduce((n, l) => n + (l.size || 0), 0),
    config: {
      env: c.Env || [], entrypoint: c.Entrypoint || null, cmd: c.Cmd || null, workdir: c.WorkingDir || '',
      user: c.User || '', exposed: Object.keys(c.ExposedPorts || {}), volumes: Object.keys(c.Volumes || {}),
      labels: c.Labels || {}, stopSignal: c.StopSignal || null,
    },
    created: cfgBlob.created || null,
  };
}

// ---------- couches ----------
const blobPath = (digest) => path.join(BLOBS, digest.replace(':', '-'));

/** Télécharge les couches manquantes dans le cache (empreinte vérifiée). log(message) : étapes ; onProgress(0 à 1) : octets reçus. */
async function pullLayers(info, { log = () => {}, auth = null, onProgress = () => {} } = {}) {
  fs.mkdirSync(BLOBS, { recursive: true });
  const reg = new Registry(info.ref, auth);
  const total = info.layers.reduce((n, l) => n + (l.size || 0), 0) || 1; let before = 0;
  let i = 0;
  for (const l of info.layers) {
    i++;
    const out = blobPath(l.digest);
    if (fs.existsSync(out) && fs.statSync(out).size === l.size) { log(`Couche ${i}/${info.layers.length} déjà présente (${fmt(l.size)})`); before += l.size; onProgress(before / total); continue; }
    log(`Téléchargement de la couche ${i}/${info.layers.length} (${fmt(l.size)})`);
    const res = await reg.fetch(reg.blobUrl(l.digest));
    const tmp = `${out}.${process.pid}.part`;
    const fd = fs.openSync(tmp, 'w');
    const hash = crypto.createHash('sha256');
    let got = 0; let next = 0.25;
    try {
      for await (const chunk of res.body) {
        const b = Buffer.from(chunk);
        hash.update(b); fs.writeSync(fd, b); got += b.length;
        onProgress((before + got) / total);
        if (l.size > 8e6 && got / l.size >= next) { log(`  … ${Math.round(next * 100)} %`); next += 0.25; }
      }
    } finally { fs.closeSync(fd); }
    if ('sha256:' + hash.digest('hex') !== l.digest) { fs.rmSync(tmp, { force: true }); throw err(`Couche ${i} corrompue pendant le téléchargement : réessayez`, 502); }
    fs.renameSync(tmp, out); before += got;
  }
}

function fmt(n) { return n >= 1e9 ? (n / 1e9).toFixed(1) + ' Go' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' Mo' : Math.max(1, Math.round(n / 1e3)) + ' Ko'; }

/** Flux décompressé d'une couche (gzip, zstd ou tar brut, d'après les premiers octets). onRead(octets lus du fichier). */
function layerStream(file, onRead = null) {
  const fd = fs.openSync(file, 'r'); const head = Buffer.alloc(4);
  fs.readSync(fd, head, 0, 4, 0); fs.closeSync(fd);
  const src = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  if (onRead) { const t = setInterval(() => onRead(src.bytesRead), 250); src.once('close', () => clearInterval(t)); }
  if (head[0] === 0x1f && head[1] === 0x8b) return src.pipe(zlib.createGunzip());
  if (head.readUInt32LE(0) === 0xfd2fb528) {
    if (!zlib.createZstdDecompress) throw err('Couche compressée en zstd : nécessite Node.js 22.15 ou plus récent', 422);
    return src.pipe(zlib.createZstdDecompress());
  }
  return src;
}

// ---------- extraction tar (avec chemins confinés au rootfs) ----------
/**
 * Chemin réel dans le rootfs, en suivant les liens symboliques des dossiers comme le ferait le
 * conteneur (un lien « /etc → /host » reste dans le rootfs : impossible d'écrire hors de lui).
 * Le dernier élément n'est suivi que si followLast (dossiers parents : toujours suivis).
 */
function within(root, parts, followLast = false) {
  const cur = []; const queue = parts.slice(); let hops = 0;
  while (queue.length) {
    const c = queue.shift();
    if (!c || c === '.') continue;
    if (c === '..') { cur.pop(); continue; }
    const p = path.join(root, ...cur, c);
    if (queue.length || followLast) {
      let st = null; try { st = fs.lstatSync(p); } catch (_) { /* n'existe pas encore */ }
      if (st && st.isSymbolicLink()) {
        if (++hops > 40) throw err('Trop de liens symboliques imbriqués dans l\'image', 422);
        const t = fs.readlinkSync(p);
        if (t.startsWith('/')) cur.length = 0;
        queue.unshift(...t.split('/'));
        continue;
      }
    }
    cur.push(c);
  }
  return path.join(root, ...cur);
}

/** Efface un dossier. Nouveaux essais : un processus du conteneur qui finit de s'arrêter peut encore y écrire (ENOTEMPTY). */
function rmrf(p) {
  const opt = { recursive: true, force: true, maxRetries: 4, retryDelay: 100 };
  try { fs.rmSync(p, opt); } catch (_) { chmodTree(p); fs.rmSync(p, opt); }
}
/** Rend un dossier effaçable (dossiers en lecture seule dans certaines images). */
function chmodTree(p) {
  try {
    const st = fs.lstatSync(p);
    if (!st.isDirectory()) return;
    fs.chmodSync(p, 0o700 | (st.mode & 0o777));
    for (const e of fs.readdirSync(p)) chmodTree(path.join(p, e));
  } catch (_) { /* ignore */ }
}

function parseOctal(buf, off, len) {
  if (buf[off] & 0x80) { // base 256 (fichiers > 8 Go)
    let n = 0; for (let i = off + 1; i < off + len; i++) n = n * 256 + buf[i];
    return n;
  }
  const s = buf.toString('latin1', off, off + len).replace(/\0.*$/s, '').trim();
  return s ? parseInt(s, 8) : 0;
}
const cstr = (buf, off, len) => { const b = buf.subarray(off, off + len); const z = b.indexOf(0); return b.toString('utf8', 0, z < 0 ? b.length : z); };

function parsePax(buf) {
  const out = {}; let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i); if (sp < 0) break;
    const len = parseInt(buf.toString('latin1', i, sp), 10); if (!len) break;
    const rec = buf.toString('utf8', sp + 1, i + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * Applique une couche (flux tar) sur le rootfs. Retourne des compteurs.
 * Suppressions Docker/OCI : « .wh.nom » efface nom ; « .wh..wh..opq » vide le dossier
 * (de ce qui venait des couches précédentes).
 */
async function applyLayer(stream, root) {
  const stats = { files: 0, dirs: 0, links: 0, removed: 0, skipped: 0 };
  const created = new Set();
  const opaque = [];
  const hdr = Buffer.alloc(512); let hdrLen = 0;
  let state = 'header'; let remaining = 0; let pad = 0;
  let entry = null; let fd = null; let meta = null; let metaChunks = null;
  let pax = {}; let longName = null; let longLink = null;

  const begin = () => {
    const type = String.fromCharCode(hdr[156] || 48);
    let size = parseOctal(hdr, 124, 12);
    if (pax.size) size = Number(pax.size);
    let name = cstr(hdr, 0, 100);
    const magic = hdr.toString('latin1', 257, 262);
    if (magic === 'ustar') { const prefix = cstr(hdr, 345, 155); if (prefix) name = `${prefix}/${name}`; }
    if (longName != null) name = longName;
    if (pax.path) name = pax.path;
    let link = cstr(hdr, 157, 100);
    if (longLink != null) link = longLink;
    if (pax.linkpath) link = pax.linkpath;
    const mode = parseOctal(hdr, 100, 8) & 0o7777;
    if (!['x', 'g', 'L', 'K'].includes(type)) { pax = {}; longName = null; longLink = null; }
    remaining = size; pad = (512 - (size % 512)) % 512;
    entry = { type, name, link, mode, size };
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') { meta = type; metaChunks = []; return; }
    meta = null;
    fd = null;
    handle(entry);
  };

  const handle = (e) => {
    const parts = e.name.split('/').filter((x) => x && x !== '.');
    if (!parts.length) return;
    if (parts.includes('..')) { stats.skipped++; return; }
    const base = parts[parts.length - 1];
    const dirParts = parts.slice(0, -1);
    if (base === '.wh..wh..opq') { opaque.push(dirParts.join('/')); return; }
    if (base.startsWith('.wh.')) {
      const target = path.join(within(root, dirParts, true), base.slice(4));
      if (fs.existsSync(target) || isLink(target)) { rmrf(target); stats.removed++; }
      return;
    }
    const parent = within(root, dirParts, true);
    fs.mkdirSync(parent, { recursive: true });
    const out = path.join(parent, base);
    const rel = parts.join('/');
    let st = null; try { st = fs.lstatSync(out); } catch (_) { /* nouveau */ }
    if (e.type === '5') {
      if (st && !st.isDirectory()) rmrf(out);
      if (!st || !st.isDirectory()) fs.mkdirSync(out);
      fs.chmodSync(out, (e.mode || 0o755) | 0o700);
      created.add(rel); stats.dirs++;
      return;
    }
    if (st) rmrf(out);
    created.add(rel);
    if (e.type === '0' || e.type === '\0' || e.type === '7') {
      fd = fs.openSync(out, 'w', (e.mode || 0o644) | 0o600);
      e.out = out; stats.files++;
    } else if (e.type === '2') {
      fs.symlinkSync(e.link, out); stats.links++;
    } else if (e.type === '1') {
      const lp = e.link.split('/').filter((x) => x && x !== '.');
      const src = path.join(within(root, lp.slice(0, -1), true), lp[lp.length - 1] || '');
      try { fs.linkSync(src, out); } catch (_) {
        // Android interdit souvent les liens « durs » : copie (ou lien symbolique si la cible est un lien)
        try { if (isLink(src)) fs.symlinkSync(fs.readlinkSync(src), out); else fs.copyFileSync(src, out); } catch (__) { stats.skipped++; }
      }
      stats.links++;
    } else {
      stats.skipped++; // périphériques, tubes nommés : inutiles (et interdits) ici
    }
  };

  const finish = () => {
    if (meta) {
      const data = Buffer.concat(metaChunks);
      if (meta === 'x') pax = parsePax(data);
      else if (meta === 'L') longName = cstr(data, 0, data.length);
      else if (meta === 'K') longLink = cstr(data, 0, data.length);
      meta = null; metaChunks = null;
    }
    if (fd != null) {
      fs.closeSync(fd); fd = null;
      try { fs.chmodSync(entry.out, (entry.mode || 0o644) | 0o600); } catch (_) { /* ignore */ }
    }
  };

  let zeros = 0;
  for await (const chunk of stream) {
    let off = 0;
    while (off < chunk.length) {
      if (state === 'header') {
        const n = Math.min(512 - hdrLen, chunk.length - off);
        chunk.copy(hdr, hdrLen, off, off + n); hdrLen += n; off += n;
        if (hdrLen < 512) break;
        hdrLen = 0;
        if (hdr.every((b) => b === 0)) { zeros++; continue; }
        zeros = 0;
        begin();
        state = remaining > 0 ? 'data' : 'header';
        if (state === 'header') finish();
      } else if (state === 'data') {
        const n = Math.min(remaining, chunk.length - off);
        if (meta) metaChunks.push(Buffer.from(chunk.subarray(off, off + n)));
        else if (fd != null) fs.writeSync(fd, chunk, off, n);
        remaining -= n; off += n;
        if (remaining === 0) { finish(); state = pad ? 'pad' : 'header'; }
      } else {
        const n = Math.min(pad, chunk.length - off);
        pad -= n; off += n;
        if (!pad) state = 'header';
      }
    }
  }
  if (fd != null) fs.closeSync(fd);
  // dossiers « opaques » : on retire ce que les couches précédentes y avaient mis
  for (const d of opaque) {
    const dir = within(root, d ? d.split('/') : [], true);
    let list = []; try { list = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of list) {
      const rel = d ? `${d}/${name}` : name;
      if (!created.has(rel)) { rmrf(path.join(dir, name)); stats.removed++; }
    }
  }
  void zeros;
  return stats;
}
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch (_) { return false; } };

/** Construit un rootfs neuf à partir des couches du cache (dans dest, qui doit ne pas exister). */
/** onProgress(0 à 1) : part des couches (compressées) déjà lue. */
async function buildRootfs(info, dest, { log = () => {}, onProgress = () => {} } = {}) {
  rmrf(dest);
  fs.mkdirSync(dest, { recursive: true });
  const total = info.layers.reduce((n, l) => n + fs.statSync(blobPath(l.digest)).size, 0) || 1; let before = 0;
  let i = 0;
  for (const l of info.layers) {
    i++;
    const file = blobPath(l.digest); const size = fs.statSync(file).size;
    const s = await applyLayer(layerStream(file, (read) => onProgress((before + read) / total)), dest);
    before += size; onProgress(before / total);
    log(`Couche ${i}/${info.layers.length} extraite : ${s.files} fichier(s), ${s.dirs} dossier(s), ${s.links} lien(s)${s.removed ? `, ${s.removed} supprimé(s)` : ''}`);
  }
  // indispensables au lancement
  for (const d of ['tmp', 'etc', 'dev', 'proc', 'sys', 'root']) fs.mkdirSync(within(dest, [d]), { recursive: true });
  try { fs.chmodSync(within(dest, ['tmp']), 0o777); } catch (_) { /* ignore */ }
}

// ---------- volumes ----------
const volumeSlug = (guest) => guest.replace(/^\/+|\/+$/g, '').replace(/[^\w.-]+/g, '_') || 'root';
/** Volumes de l'app : [{ guest, host }] (dossiers de l'image + ajoutés à la main, « /hôte:/conteneur » possible). */
function volumes(app) {
  const c = app.container || {};
  const out = []; const seen = new Set();
  const add = (guest, host) => {
    guest = '/' + String(guest).replace(/^\/+/, '').replace(/\/+$/, '');
    if (guest === '/' || seen.has(guest)) return;
    seen.add(guest);
    out.push({ guest, host: host || path.join(app.dir, 'volumes', volumeSlug(guest)), named: !host });
  };
  for (const v of c.volumes || []) {
    const s = String(v).trim(); if (!s) continue;
    const i = s.indexOf(':');
    if (i > 0 && s.startsWith('/') && s.slice(i + 1).startsWith('/')) add(s.slice(i + 1), s.slice(0, i));
    else add(s);
  }
  for (const v of (c.image && c.image.volumes) || []) add(v);
  return out;
}

/** Volume neuf : rempli avec le contenu de l'image à cet endroit (comme Docker). */
function seedVolumes(app, rootfs) {
  for (const v of volumes(app)) {
    if (!v.named) { fs.mkdirSync(v.host, { recursive: true }); continue; }
    const fresh = !fs.existsSync(v.host) || !fs.readdirSync(v.host).length;
    fs.mkdirSync(v.host, { recursive: true });
    const inImage = within(rootfs, v.guest.split('/'), true);
    if (fresh && fs.existsSync(inImage)) {
      try { fs.cpSync(inImage, v.host, { recursive: true, verbatimSymlinks: true, force: true }); } catch (_) { /* ignore */ }
    }
    fs.mkdirSync(inImage, { recursive: true });
  }
}

// ---------- proot ----------
let prootInfo;
/** proot : chemin et options disponibles (celui de l'APK sur Android, sinon celui du système). */
function proot() {
  if (prootInfo !== undefined) return prootInfo;
  let bin = process.env.DROIDNODE_PROOT || null;
  if (!bin) {
    for (const d of (process.env.PATH || '').split(':')) {
      const p = path.join(d || '.', 'proot');
      try { fs.accessSync(p, fs.constants.X_OK); bin = p; break; } catch (_) { /* suivant */ }
    }
  }
  if (!bin || !fs.existsSync(bin)) { prootInfo = null; return prootInfo; }
  const r = spawnSync(bin, ['--help'], { encoding: 'utf8', env: prootEnv({}), timeout: 10000 });
  const help = `${r.stdout || ''}${r.stderr || ''}`;
  const version = (spawnSync(bin, ['--version'], { encoding: 'utf8', env: prootEnv({}), timeout: 10000 }).stdout || '').match(/v?(\d+\.\d+[\w.-]*)/);
  prootInfo = {
    bin, version: version ? version[1] : null,
    link2symlink: /--link2symlink/.test(help), sysvipc: /--sysvipc/.test(help),
    ports: /protected ports/i.test(help), killOnExit: /--kill-on-exit/.test(help), ok: r.status === 0 || /Usage|proot/i.test(help),
  };
  return prootInfo;
}
function resetProot() { prootInfo = undefined; }

/** Variables propres à proot (dossier temporaire, chargeur livré dans l'APK). */
function prootEnv(env) {
  const tmp = path.join(CACHE, 'tmp');
  try { fs.mkdirSync(tmp, { recursive: true }); } catch (_) { /* ignore */ }
  const out = { ...env, PROOT_TMP_DIR: tmp };
  if (process.env.DROIDNODE_PROOT_LOADER) out.PROOT_LOADER = process.env.DROIDNODE_PROOT_LOADER;
  if (process.env.DROIDNODE_PROOT_LOADER32) out.PROOT_LOADER_32 = process.env.DROIDNODE_PROOT_LOADER32;
  // libtalloc de proot (Android) ; ces chemins n'existent pas dans le conteneur, sans effet pour lui
  if (process.env.DROIDNODE_PROOT_LIBS) out.LD_LIBRARY_PATH = process.env.DROIDNODE_PROOT_LIBS;
  return out;
}

const available = () => !!(proot() && proot().ok);
const rootfsOf = (app) => path.join(app.dir, 'rootfs');
const metaDir = (app) => path.join(app.dir, '.droidnode');
const ready = (app) => !!(app.container && app.container.image && fs.existsSync(path.join(rootfsOf(app), 'etc')));

/** « Cmd » de l'image (tableau ou forme shell) ou chaîne saisie → tableau d'arguments. */
function splitArgs(s) {
  if (Array.isArray(s)) return s.map(String);
  const out = []; let cur = ''; let q = null; let any = false;
  for (let i = 0; i < String(s || '').length; i++) {
    const ch = s[i];
    if (q) { if (ch === q) q = null; else if (ch === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (ch === '\\' && i + 1 < s.length) { cur += s[++i]; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

/** Commande lancée dans le conteneur : ENTRYPOINT + CMD (chacun remplaçable). */
function argv(app) {
  const a = imageArgv(app);
  // Image « système » (debian, ubuntu, alpine…) : sa commande n'est qu'un shell interactif, qui
  // s'arrête aussitôt sans clavier (comme docker run sans -it). Le conteneur reste donc allumé,
  // prêt, et on s'en sert par le Terminal (ou en réglant une commande).
  if (interactive(app)) {
    // attente sans aucun programme externe : l'entrée reste ouverte (le démon n'y écrit jamais)
    return ['/bin/sh', '-c', `echo "[StackDroid] Image système (${a.join(' ')}) : le conteneur reste prêt. Ouvrez le Terminal pour l'utiliser, ou réglez une commande à lancer."; while read -r _; do :; done`];
  }
  return a;
}
/** ENTRYPOINT + CMD tels que réglés (ou ceux de l'image). */
function imageArgv(app) {
  const c = app.container || {}; const img = c.image || {};
  const ep = c.entrypoint != null && c.entrypoint !== '' ? splitArgs(c.entrypoint) : (img.entrypoint || []);
  const cmd = c.cmd != null && c.cmd !== '' ? splitArgs(c.cmd) : (img.cmd || []);
  const a = [...ep, ...cmd];
  return a.length ? a : ['/bin/sh'];
}
const SHELL_RE = /^(\/usr)?(\/bin\/)?(bash|sh|ash|dash|zsh|fish|ksh|mksh)$/;
/** La commande n'est qu'un shell interactif (bash, sh -l…) : rien à lancer en service. */
function interactive(app) {
  const a = imageArgv(app);
  return SHELL_RE.test(a[0] || '') && a.slice(1).every((x) => /^-(l|i|il|li|-login)$/.test(x));
}

/** « 1000 », « 1000:1000 », « nginx », « app:app » → « uid:gid » d'après /etc/passwd et /etc/group du rootfs. */
function resolveUser(app, spec) {
  spec = String(spec || '').trim();
  if (!spec || spec === 'root' || spec === '0' || spec === '0:0') return '0:0';
  const [u, g] = spec.split(':');
  const read = (f) => { try { return fs.readFileSync(within(rootfsOf(app), ['etc', f], true), 'utf8').split('\n').map((l) => l.split(':')); } catch (_) { return []; } };
  let uid = /^\d+$/.test(u) ? u : null; let gid = null;
  const pw = read('passwd').find((x) => (uid != null ? x[2] === uid : x[0] === u));
  if (uid == null) uid = pw ? pw[2] : '0';
  if (g) gid = /^\d+$/.test(g) ? g : ((read('group').find((x) => x[0] === g) || [])[2] || '0');
  else gid = pw ? pw[3] : uid;
  return `${uid}:${gid}`;
}

/** Ports déclarés par l'image (« 8080/tcp ») et par l'app ; ceux < 1024 sont décalés sur Android. */
function ports(app) {
  const c = app.container || {};
  const list = [];
  for (const p of (c.image && c.image.exposed) || []) { const [n, proto] = String(p).split('/'); if (!proto || proto === 'tcp') list.push(Number(n)); }
  // port principal (réglé par l'utilisateur) en premier : c'est lui qu'ouvrent les partages et tunnels
  const main = Number(c.mainPort || app.port) || 0;
  if (main) { const i = list.indexOf(main); if (i >= 0) list.splice(i, 1); list.unshift(main); }
  const lowBlocked = isAndroid || process.env.DROIDNODE_CONTAINER_REMAP === '1';
  const pr = lowBlocked ? proot() : null;
  const shift = pr && pr.ports ? LOW_PORT_SHIFT : (process.env.DROIDNODE_CONTAINER_REMAP === '1' ? LOW_PORT_SHIFT : 0);
  return [...new Set(list.filter((n) => n > 0 && n < 65536))].map((p) => {
    if (!lowBlocked || p >= 1024) return { requested: p, port: p };
    // sans root, un port < 1024 est refusé : proot le décale (80 → 2080), sinon le service ne pourra pas l'ouvrir
    return shift ? { requested: p, port: p + shift } : { requested: p, port: p, blocked: true };
  });
}

/**
 * cgroups : Android n'en donne pas aux apps. Beaucoup d'images les lisent au démarrage pour régler
 * la mémoire (Java, EJBCA : « Expected cgroup file not found ») : on fournit des fichiers plausibles,
 * en v2 et en v1 — mémoire = RAM du téléphone, processeur sans limite.
 */
function fakeCgroup() {
  const real = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'].some((f) => { try { fs.readFileSync(f); return true; } catch (_) { return false; } });
  if (real && !isAndroid && process.env.DROIDNODE_FAKE_CGROUP !== '1') return null;
  const dir = path.join(CACHE, 'cgroup');
  const mem = String(os.totalmem());
  const cpus = Math.max(1, (os.cpus() || []).length);
  const files = {
    // v2 (racine unifiée)
    'cgroup.controllers': 'cpuset cpu io memory pids\n',
    'cgroup.subtree_control': '',
    'cgroup.procs': '',
    'memory.max': `${mem}\n`,
    'memory.high': 'max\n',
    'memory.low': '0\n',
    'memory.min': '0\n',
    'memory.current': `${Math.round(os.totalmem() - os.freemem())}\n`,
    'memory.swap.max': 'max\n',
    'memory.stat': 'anon 0\nfile 0\n',
    'cpu.max': 'max 100000\n',
    'cpu.weight': '100\n',
    'cpuset.cpus.effective': `0-${cpus - 1}\n`,
    'pids.max': 'max\n',
    // v1 (une hiérarchie par contrôleur)
    'memory/memory.limit_in_bytes': `${mem}\n`,
    'memory/memory.usage_in_bytes': `${Math.round(os.totalmem() - os.freemem())}\n`,
    'memory/memory.max_usage_in_bytes': `${mem}\n`,
    'memory/memory.soft_limit_in_bytes': '9223372036854771712\n',
    'memory/memory.memsw.limit_in_bytes': '9223372036854771712\n',
    'memory/memory.stat': 'cache 0\nrss 0\nhierarchical_memory_limit ' + mem + '\n',
    'cpu/cpu.cfs_quota_us': '-1\n',
    'cpu/cpu.cfs_period_us': '100000\n',
    'cpu/cpu.shares': '1024\n',
    'cpuacct/cpuacct.usage': '0\n',
    'cpuset/cpuset.cpus': `0-${cpus - 1}\n`,
    'pids/pids.max': 'max\n',
  };
  try {
    for (const [f, text] of Object.entries(files)) {
      const p = path.join(dir, f);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
    }
    // anciens noms combinés : cpu,cpuacct
    const combo = path.join(dir, 'cpu,cpuacct');
    if (!fs.existsSync(combo)) fs.symlinkSync('cpu', combo);
  } catch (_) { return null; }
  return dir;
}

/** /proc illisibles sur Android : remplacés par des fichiers plausibles (comme proot-distro). */
function fakeProc() {
  const dir = path.join(CACHE, 'proc');
  const files = {
    loadavg: '0.12 0.07 0.02 2/165 765\n',
    stat: 'cpu  1957 0 2877 93280 262 342 254 87 0 0\ncpu0 31 0 226 12027 82 10 4 9 0 0\nintr 63361 0\nctxt 38014093\nbtime 1694292441\nprocesses 26442\nprocs_running 1\nprocs_blocked 0\nsoftirq 75663 0 5903 6 25375 10774 0 243 11685 0 21677\n',
    uptime: '124.08 932.80\n',
    version: 'Linux version 6.1.0-stackdroid (stackdroid@localhost) #1 SMP PREEMPT_DYNAMIC\n',
    vmstat: 'nr_free_pages 1743136\nnr_zone_inactive_anon 179281\nnr_zone_active_anon 7183\n',
  };
  const binds = [];
  for (const [name, text] of Object.entries(files)) {
    try { fs.readFileSync(`/proc/${name}`); continue; } catch (_) { /* illisible : remplacé */ }
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) fs.writeFileSync(f, text);
    binds.push(`${f}:/proc/${name}`);
  }
  return binds;
}

/**
 * Programme à lancer (proot) avec ses arguments et son environnement.
 * @param env variables de l'app (réglages, secrets, base…) ajoutées à celles de l'image
 * @param command remplace la commande de l'image (terminal : ['/bin/sh', '-c', '…'])
 */
/** /etc/hosts du conteneur : réécrit sur place, donc pris en compte aussi par un conteneur en marche. */
function writeHosts(app) {
  const c = app.container || {};
  const aliases = [...new Set([app.name, ...(c.aliases || [])])].join(' ');
  fs.mkdirSync(metaDir(app), { recursive: true });
  fs.writeFileSync(path.join(metaDir(app), 'hosts'), `127.0.0.1 localhost ${aliases}\n::1 localhost ip6-localhost ip6-loopback\n${(c.hosts || []).map((h) => h + '\n').join('')}`);
}
function launch(app, env = {}, command = null, { raw = false } = {}) {
  const p = proot();
  if (!p) throw err('Conteneurs indisponibles : proot introuvable (inclus dans l\'app Android ; sur ordinateur : installez le paquet proot)', 503);
  const c = app.container || {}; const img = c.image || {};
  const root = rootfsOf(app);
  if (!fs.existsSync(root)) throw err('Conteneur pas encore créé : réessayez l\'installation', 409);
  const meta = metaDir(app);
  fs.mkdirSync(path.join(meta, 'shm'), { recursive: true });
  // DNS et nom d'hôte du conteneur (Android n'a pas de /etc/resolv.conf utilisable)
  fs.writeFileSync(path.join(meta, 'resolv.conf'), (process.env.DROIDNODE_DNS || '1.1.1.1 8.8.8.8').split(/[\s,]+/).filter(Boolean).map((d) => `nameserver ${d}`).join('\n') + '\n');
  // stack : les autres services sont joignables par leur nom (réseau partagé : tous sur 127.0.0.1)
  writeHosts(app);
  const args = [];
  if (p.killOnExit) args.push('--kill-on-exit');
  if (p.link2symlink) args.push('--link2symlink');
  if (p.sysvipc) args.push('--sysvipc');
  args.push('-r', root);
  const user = resolveUser(app, c.user != null && c.user !== '' ? c.user : img.user);
  args.push(user === '0:0' ? '-0' : `--change-id=${user}`);
  const binds = ['/dev', '/proc', '/sys', '/dev/urandom:/dev/random',
    `${path.join(meta, 'shm')}:/dev/shm`, `${path.join(meta, 'resolv.conf')}:/etc/resolv.conf`, `${path.join(meta, 'hosts')}:/etc/hosts`];
  if (isAndroid) binds.push(...fakeProc());
  const cg = fakeCgroup();
  if (cg) binds.push(`${cg}:/sys/fs/cgroup`);
  for (const v of volumes(app)) {
    try { fs.mkdirSync(v.host, { recursive: true }); } catch (e) {
      if (v.named) throw e;
      throw err(`Dossier ${v.host} inaccessible (${e.code}) : autorisez StackDroid à lire les fichiers du téléphone, ou retirez ce dossier des volumes`, 403);
    }
    // dossier du téléphone (/sdcard → /storage/emulated/0) : chemin réel, et point de montage créé dans le conteneur
    let host = v.host; try { host = fs.realpathSync(v.host); } catch (_) { /* tel quel */ }
    try { fs.mkdirSync(within(root, v.guest.split('/'), true), { recursive: true }); } catch (_) { /* proot crée le point de montage */ }
    binds.push(`${host}:${v.guest}`);
  }
  for (const b of binds) args.push('-b', b);
  if (p.ports && isAndroid) args.push('-p'); // ports < 1024 → +2000 (bind, et connexions à 127.0.0.1)
  args.push('-w', c.workdir || img.workdir || '/');
  const run = command || argv(app);
  args.push(...run);
  const base = {};
  for (const kv of img.env || []) { const i = kv.indexOf('='); if (i > 0) base[kv.slice(0, i)] = kv.slice(i + 1); }
  const fullEnv = prootEnv({
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: user === '0:0' ? '/root' : '/tmp', TERM: 'xterm', LANG: 'C.UTF-8', HOSTNAME: app.name,
    ...base, ...env,
  });
  // Sortie par un vrai tube (pipe) : Node donne des sockets, et beaucoup d'images écrivent dans
  // /dev/stdout ou /dev/stderr (nginx : error.log → /dev/stderr), ce qui échoue sur une socket.
  // raw : proot lancé directement (terminal interactif : la sortie est déjà un vrai terminal)
  if (raw) return { cmd: p.bin, args, env: fullEnv, cwd: app.dir, argv: run, user };
  const status = path.join(meta, 'exit-status');
  const script = `s=$1; shift; { "$@"; echo $? > "$s"; } 2>&1 | ${hostTool('cat')}; read c < "$s" 2>/dev/null; exit "\${c:-1}"`;
  return { cmd: hostTool('sh'), args: ['-c', script, 'droidnode-container', status, p.bin, ...args], env: fullEnv, cwd: app.dir, argv: run, user };
}

/** Outil du système hôte (Android : /system/bin), indépendant du PATH donné au conteneur. */
function hostTool(name) {
  for (const d of ['/system/bin', '/bin', '/usr/bin']) { const f = path.join(d, name); if (fs.existsSync(f)) return f; }
  return name;
}

/** Meilleur shell interactif présent dans le conteneur (bash, sinon ash/sh). */
function shellOf(app) {
  for (const sh of ['/bin/bash', '/usr/bin/bash', '/bin/ash', '/bin/sh']) {
    try { const p = within(rootfsOf(app), sh.split('/'), true); if (fs.existsSync(p)) return sh; } catch (_) { /* suivant */ }
  }
  return null;
}

/** Description courte de la commande, pour les logs. */
function describe(app) {
  const a = imageArgv(app);
  const txt = a.map((x) => (/[\s"']/.test(x) ? JSON.stringify(x) : x)).join(' ');
  return interactive(app) ? `${txt} (image système : reste prête, à utiliser par le Terminal)` : txt;
}

/** Garde de l'image ce qui sert au lancement (stocké dans apps.json). */
function imageConf(info) {
  return {
    ref: info.name, digest: info.digest, platform: info.platform, size: info.size, created: info.created,
    layers: info.layers.map((l) => ({ digest: l.digest, size: l.size })),
    env: info.config.env, entrypoint: info.config.entrypoint, cmd: info.config.cmd, workdir: info.config.workdir,
    user: info.config.user, exposed: info.config.exposed, volumes: info.config.volumes,
    title: info.config.labels['org.opencontainers.image.title'] || null,
    description: info.config.labels['org.opencontainers.image.description'] || null,
    url: info.config.labels['org.opencontainers.image.url'] || info.config.labels['org.opencontainers.image.source'] || null,
    pulledAt: new Date().toISOString(),
  };
}

/** Couches qui ne servent plus à aucun conteneur : effacées. */
function prune(apps) {
  const used = new Set();
  for (const a of Object.values(apps)) for (const l of (a.container && a.container.image && a.container.image.layers) || []) used.add(blobPath(l.digest));
  let freed = 0; let n = 0;
  let list = []; try { list = fs.readdirSync(BLOBS); } catch (_) { return { removed: 0, freed: 0 }; }
  for (const f of list) {
    const p = path.join(BLOBS, f);
    if (used.has(p)) continue;
    try { freed += fs.statSync(p).size; fs.rmSync(p, { force: true }); n++; } catch (_) { /* ignore */ }
  }
  return { removed: n, freed };
}

function cacheSize() {
  let size = 0; let n = 0;
  try { for (const f of fs.readdirSync(BLOBS)) { try { size += fs.statSync(path.join(BLOBS, f)).size; n++; } catch (_) { /* ignore */ } } } catch (_) { /* vide */ }
  return { size, layers: n };
}

function status() {
  const p = proot();
  return {
    available: available(), proot: p ? { bin: p.bin, version: p.version, link2symlink: p.link2symlink, ports: p.ports } : null,
    platform: platformName(platform()), cache: cacheSize(), suggestions: SUGGESTIONS,
  };
}

module.exports = {
  CACHE, BLOBS, SUGGESTIONS, parseRef, platform, inspect, pullLayers, buildRootfs, applyLayer, layerStream, within,
  volumes, seedVolumes, shellOf, interactive, proot, resetProot, available, ready, rootfsOf, launch, describe, argv, splitArgs, resolveUser,
  ports, imageConf, prune, cacheSize, status, fmt, rmrf, writeHosts, volumeSlug,
};
