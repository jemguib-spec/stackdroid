'use strict';
// Mise à jour de StackDroid lui-même : nouvelle version publiée sur GitHub → prévenir, télécharger l'APK de
// cet appareil, contrôler le fichier. L'installation est faite par l'app Android (Updates.kt).
//
// Android refuse un APK signé avec une autre clé que l'app installée, et désinstaller effacerait les données :
// la signature est donc lue AVANT de télécharger (quelques ko à la fin du fichier publié), et contrôlée à
// nouveau sur le fichier reçu.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { isAndroid } = require('./paths');
const settings = require('./settings');
const bus = require('./events');
const log = require('./logger');

const API = () => process.env.DROIDNODE_UPDATE_API || 'https://api.github.com/repos/jemguib-spec/stackdroid/releases/tags/latest';
const DIR = process.env.DROIDNODE_UPDATE_DIR || path.join(os.tmpdir(), 'stackdroid-update');
const ABI = { arm64: 'arm64-v8a', arm: 'armeabi-v7a', x64: 'x86_64' }[process.arch];
const EVERY = 6 * 3600e3; const RETRY = 30 * 60e3;
const err = (m, status = 400) => Object.assign(new Error(m), { status });
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const mb = (n) => `${Math.ceil(n / 1048576)} Mo`;

/** a > b ? (1.10.0 > 1.9.11) */
function newer(a, b) {
  const x = String(a).split('.').map(Number); const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

/**
 * Empreinte SHA-256 du certificat qui signe un APK (blocs de signature v2 / v3, juste avant le répertoire du
 * zip). read(début, longueur) → Buffer. null si le format n'est pas reconnu : Android tranchera à l'installation.
 */
async function apkCert(read, size) {
  const n = Math.min(size, 65557); const tail = await read(size - n, n);
  let e = tail.length - 22; while (e >= 0 && tail.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) return null;
  const cd = tail.readUInt32LE(e + 16); if (cd < 32 || cd > size) return null;
  const foot = await read(cd - 24, 24);
  if (foot.toString('latin1', 8) !== 'APK Sig Block 42') return null;
  const len = Number(foot.readBigUInt64LE(0)); if (len < 24 || len > 4 << 20 || len + 8 > cd) return null;
  const block = await read(cd - len, len - 24); // paires (longueur, identifiant, valeur)
  const found = {};
  for (let i = 0; i + 12 <= block.length;) {
    const l = Number(block.readBigUInt64LE(i)); if (l < 4 || i + 8 + l > block.length) break;
    found[block.readUInt32LE(i + 8)] = block.subarray(i + 12, i + 8 + l); i += 8 + l;
  }
  const v = found[0xf05368c0] || found[0x7109871a]; if (!v) return null;
  const part = (b) => b.subarray(4, 4 + b.readUInt32LE(0)); // élément précédé de sa longueur
  const signed = part(part(part(v))); // signataires → premier signataire → données signées
  const certs = part(signed.subarray(4 + signed.readUInt32LE(0))); // après les empreintes
  return sha256(part(certs));
}
const fileCert = async (file) => {
  const fd = await fs.promises.open(file);
  try { return await apkCert(async (at, n) => { const b = Buffer.alloc(n); await fd.read(b, 0, n, at); return b; }, (await fd.stat()).size); } catch (_) { return null; } finally { await fd.close(); }
};
async function urlCert(url, size) {
  try {
    return await apkCert(async (at, n) => {
      const r = await fetch(url, { headers: { Range: `bytes=${at}-${at + n - 1}` }, signal: AbortSignal.timeout(20000) });
      if (r.status !== 206) { await r.body?.cancel(); throw new Error(`HTTP ${r.status}`); }
      return Buffer.from(await r.arrayBuffer());
    }, size);
  } catch (_) { return null; }
}

class Updater {
  /** android, abi, certs : remplacés dans les tests. busy() : raison de ne pas installer maintenant, ou null. */
  constructor({ version, busy = () => null, android = isAndroid, abi = ABI, certs = process.env.DROIDNODE_CERTS }) {
    Object.assign(this, { version, busy, android, abi, latest: null, checkedAt: null, error: null, job: null, seenAt: 0 });
    this.certs = String(certs || '').split(',').filter(Boolean);
  }

  start(delay = 20000) {
    // l'app Android ne lit les événements qu'une fois le démon démarré : on attend un peu avant d'annoncer
    this.timer = setTimeout(() => {
      const before = settings.get('version', null);
      if (before !== this.version) settings.set('version', this.version);
      if (before && newer(this.version, before)) bus.emitEvent('stackdroid-updated', null, `StackDroid est à jour : version ${this.version}`, { notify: true });
      if (this.android) this.loop();
    }, delay);
    this.timer.unref();
  }
  stop() { clearTimeout(this.timer); if (this.job && this.job.abort) this.job.abort.abort(); }
  async loop() {
    let wait = EVERY;
    try { await this.check(); if (this.latest && !this.latest.url) wait = RETRY; } catch (_) { wait = RETRY; }
    this.timer = setTimeout(() => this.loop(), wait); this.timer.unref();
  }

  get available() { return !!this.latest && newer(this.latest.version, this.version); }
  file() { return path.join(DIR, `stackdroid-${this.latest.version}-${this.latest.sha256.slice(0, 12)}.apk`); }
  /** Fichier déjà téléchargé et contrôlé (il n'est renommé qu'après le contrôle). */
  ready() { try { return this.available && !!this.latest.url && fs.statSync(this.file()).size === this.latest.size; } catch (_) { return false; } }

  check() { this.checking ||= this.fetchLatest().finally(() => { this.checking = null; }); return this.checking; }
  async fetchLatest() {
    try {
      const r = await fetch(API(), { headers: { 'User-Agent': 'StackDroid', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(r.status === 403 || r.status === 429 ? 'GitHub limite les demandes : réessayez dans une heure' : `GitHub répond HTTP ${r.status}`);
      const rel = await r.json();
      const version = (String(rel.name).match(/\d+\.\d+\.\d+/) || [])[0]; if (!version) throw new Error('version publiée illisible');
      // publication en cours : l'APK n'est pas encore là
      const a = (rel.assets || []).find((x) => x.name === `stackdroid-${this.abi}.apk` && x.state !== 'starter');
      const sum = a && (String(a.digest).match(/^sha256:([0-9a-f]{64})$/) || [])[1];
      const latest = { version, page: rel.html_url, notes: String(rel.body || '').split(/\n---\s*\n/)[0].split('\n').map((l) => (l.match(/^\s*[-*]\s+(.+)$/) || [])[1]).filter(Boolean).map((l) => l.replace(/\*\*/g, '')), url: null, size: 0, sha256: null, cert: null };
      if (sum) Object.assign(latest, { url: a.browser_download_url, size: a.size, sha256: sum });
      const old = this.latest;
      if (old && old.sha256 === latest.sha256 && old.cert) latest.cert = old.cert;
      else if (latest.url && this.android && this.certs.length && newer(version, this.version)) latest.cert = await urlCert(latest.url, latest.size);
      // un téléchargement en cours garde la version qu'il a commencée
      if (!(this.job && this.job.state === 'running')) { this.latest = latest; if (old && old.sha256 !== latest.sha256) this.job = null; }
      this.checkedAt = new Date().toISOString(); this.error = null; this.clean();
    } catch (e) {
      this.error = /fetch failed|timeout|aborted/i.test(e.message) ? 'GitHub est injoignable : vérifiez la connexion' : e.message;
      throw err(this.error, 502);
    }
    if (this.android && this.available && this.latest.url && !this.blocked() && settings.get('updateNotified', null) !== this.latest.version) {
      settings.set('updateNotified', this.latest.version);
      bus.emitEvent('stackdroid-update', null, `StackDroid ${this.latest.version} est disponible. Ouvrez StackDroid pour l’installer.`, { notify: true });
    }
    bus.changed();
    return this.view();
  }
  /** Signée avec une autre clé que l'app installée : Android refuserait. */
  blocked() { return !!(this.latest && this.latest.cert && this.certs.length && !this.certs.includes(this.latest.cert)); }
  /** Anciens téléchargements. */
  clean() {
    let names = []; try { names = fs.readdirSync(DIR); } catch (_) { return; }
    const keep = this.available && this.latest.url && !this.blocked() ? path.basename(this.file()) : null;
    if (this.job && this.job.state === 'running') return;
    for (const n of names) if (!keep || (n !== keep && n !== `${keep}.part`)) fs.rmSync(path.join(DIR, n), { force: true, recursive: true });
  }

  view() {
    const l = this.latest; const j = this.job; const ready = this.ready();
    return {
      current: this.version, android: this.android, checkedAt: this.checkedAt, error: this.error, available: this.available,
      latest: l && { version: l.version, notes: l.notes, size: l.size, page: l.page, published: !!l.url },
      blocked: this.available && this.blocked(), ready, path: ready ? this.file() : null, busy: this.busy(),
      job: j && !ready ? { state: j.state, error: j.error, done: j.done, pct: l.size ? Math.min(99, Math.floor((j.done / l.size) * 100)) : 0 } : null,
    };
  }

  /** Téléchargement en arrière-plan ; une coupure reprend où il en était. */
  async download() {
    if (this.job && this.job.state === 'running') return this.view();
    if (!this.android) throw err('Mise à jour réservée à l’app Android');
    if (!this.latest) await this.check();
    if (!this.available) throw err('StackDroid est déjà à jour', 409);
    if (!this.latest.url) throw err('Cette version est en cours de publication : réessayez dans quelques minutes', 409);
    if (this.blocked()) throw err('Cette version est signée avec une autre clé : Android la refuserait', 409);
    if (this.ready()) return this.view();
    fs.mkdirSync(DIR, { recursive: true });
    const part = `${this.file()}.part`; const have = (() => { try { return fs.statSync(part).size; } catch (_) { return 0; } })();
    // le reste du fichier, puis sa copie par Android et l'app installée
    const st = fs.statfsSync(DIR); const need = this.latest.size * 3 - have;
    if (st.bavail * st.bsize < need) throw err(`Pas assez de place : libérez environ ${mb(need - st.bavail * st.bsize)}`, 507);
    const job = this.job = { state: 'running', done: have, error: null, abort: new AbortController() };
    this.run(job, part).then(() => {
      job.state = 'done'; log.info('mise à jour', `StackDroid ${this.latest.version} téléchargé`);
      // l'écran de mise à jour ouvert lance lui-même l'installation ; sinon, notification
      if (Date.now() - this.seenAt > 4000) bus.emitEvent('stackdroid-ready', null, `StackDroid ${this.latest.version} est téléchargé. Ouvrez StackDroid pour l’installer.`, { notify: true });
    }).catch((e) => {
      job.state = job.abort.signal.aborted ? 'cancelled' : 'error';
      job.error = job.state === 'cancelled' ? null : e.code === 'ENOSPC' ? 'Plus assez de place sur l’appareil' : e.message;
      if (job.error) log.warn('mise à jour', job.error);
    }).finally(() => bus.changed());
    return this.view();
  }
  cancel() { if (this.job && this.job.state === 'running') this.job.abort.abort(); return { ok: true }; }

  async run(job, part) {
    const { url, size, sha256: want } = this.latest; const signal = job.abort.signal;
    for (let fail = 0; ;) {
      const from = fs.existsSync(part) ? fs.statSync(part).size : 0;
      if (from > size) { fs.rmSync(part); continue; }
      job.done = from; if (from === size) break;
      const idle = new AbortController(); let t = null; const alive = () => { clearTimeout(t); t = setTimeout(() => idle.abort(), 30000); };
      try {
        alive();
        const r = await fetch(url, { headers: from ? { Range: `bytes=${from}-` } : {}, signal: AbortSignal.any([signal, idle.signal]) });
        if (!r.ok) { await r.body?.cancel(); throw new Error(`téléchargement refusé (HTTP ${r.status})`); }
        const append = r.status === 206; if (!append) job.done = 0;
        let pct = -1;
        const count = new Transform({ transform: (c, _, cb) => {
          alive(); job.done += c.length; const p = Math.floor((job.done / size) * 100);
          if (p !== pct) { pct = p; bus.changed(); }
          cb(null, c);
        } });
        await pipeline(Readable.fromWeb(r.body), count, fs.createWriteStream(part, { flags: append ? 'a' : 'w' }));
      } catch (e) {
        if (signal.aborted || e.code === 'ENOSPC') throw e;
        fail = job.done > from ? 1 : fail + 1;
        if (fail > 5) throw new Error('Téléchargement interrompu : vérifiez la connexion, il reprendra où il en était');
        await new Promise((ok) => { const w = setTimeout(ok, 1000 * 2 ** fail * (process.env.DROIDNODE_UPDATE_API ? 0.01 : 1)); signal.addEventListener('abort', () => { clearTimeout(w); ok(); }, { once: true }); });
        if (signal.aborted) throw e;
      } finally { clearTimeout(t); }
    }
    const h = crypto.createHash('sha256'); await pipeline(fs.createReadStream(part), h);
    if (h.digest('hex') !== want) { fs.rmSync(part); throw new Error('Fichier abîmé pendant le téléchargement : recommencez'); }
    const cert = await fileCert(part); if (cert) this.latest.cert = cert;
    if (this.blocked()) { fs.rmSync(part); throw new Error('Cette version est signée avec une autre clé : Android la refuserait'); }
    fs.renameSync(part, this.file());
  }
}

module.exports = { Updater, apkCert, fileCert, urlCert, newer, DIR };
