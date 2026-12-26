'use strict';
// Archive .tar.gz écrite et lue au fil de l'eau (quelques Mo de mémoire, quelle que soit la taille) :
// sauvegardes complètes (fullbackup.js). Droits, dates, liens symboliques et liens durs sont gardés ;
// le fichier s'ouvre aussi avec n'importe quel « tar ».
// Les chemins sont manipulés octet par octet (latin1) : un nom qui n'est pas de l'UTF-8 est gardé intact.
const fs = require('fs');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');

const CHUNK = 1024 * 1024;
const raw = (s) => Buffer.from(s, 'utf8').toString('latin1');
/** Chemin réel (octets) d'un élément : base en UTF-8, reste en latin1. */
const at = (base, rel) => (rel ? Buffer.concat([Buffer.from(`${base}/`), Buffer.from(rel, 'latin1')]) : Buffer.from(base));
const plain = (s) => s.length <= 100 && /^[\x20-\x7e]*$/.test(s);

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`; let len = body.length + 1;
  while (String(len).length + body.length !== len) len = String(len).length + body.length;
  return `${len}${body}`;
}
function block(name, { size = 0, mode = 0o644, mtime = 0, type = '0', link = '' }) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'latin1');
  h.write((mode & 0o7777).toString(8).padStart(7, '0'), 100);
  h.write('0000000', 108); h.write('0000000', 116);
  h.write((size > 0o77777777777 ? 0 : size).toString(8).padStart(11, '0'), 124);
  h.write(Math.max(0, Math.floor(mtime)).toString(8).padStart(11, '0'), 136);
  h.write('        ', 148); h.write(type, 156);
  h.write(link.slice(0, 100), 157, 'latin1');
  h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (let i = 0; i < 512; i++) sum += h[i];
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}
const padding = (n) => Buffer.alloc((512 - (n % 512)) % 512);

class Writer {
  constructor(file) {
    this.entries = 0; this.bytes = 0; this.inodes = new Map();
    this.gz = zlib.createGzip({ level: 3, chunkSize: 256 * 1024 });
    this.failed = null;
    this.done = pipeline(this.gz, fs.createWriteStream(file, { mode: 0o600 }));
    this.done.catch((e) => { this.failed = e; if (this.wake) this.wake(); });
  }
  async write(buf) {
    if (this.failed) throw this.failed;
    if (this.gz.write(buf)) return;
    await new Promise((r) => { this.wake = r; this.gz.once('drain', r); });
    this.wake = null;
    if (this.failed) throw this.failed;
  }
  async head(name, o) {
    let pax = '';
    if (!plain(name)) pax += paxRecord('path', name);
    if (o.link && !plain(o.link)) pax += paxRecord('linkpath', o.link);
    if (o.size > 0o77777777777) pax += paxRecord('size', o.size);
    if (pax) { const b = Buffer.from(pax, 'latin1'); await this.write(Buffer.concat([block('pax', { size: b.length, type: 'x' }), b, padding(b.length)])); }
    await this.write(block(name, o));
    this.entries++;
  }
  /** Petit fichier dont le contenu est déjà en mémoire. */
  async data(name, buf) {
    await this.head(raw(name), { size: buf.length, mode: 0o600, mtime: Date.now() / 1000 });
    await this.write(Buffer.concat([buf, padding(buf.length)]));
  }
  /** Élément du disque (st : lstat). Renvoie « changed » s'il a été modifié pendant sa lecture, « skipped » s'il n'a pas de contenu (tube, socket). */
  async add(name, file, st, onBytes) {
    const o = { mode: st.mode, mtime: st.mtimeMs / 1000 };
    if (st.isDirectory()) { await this.head(`${name}/`, { ...o, type: '5' }); return null; }
    if (st.isSymbolicLink()) { await this.head(name, { ...o, type: '2', link: fs.readlinkSync(file, { encoding: 'buffer' }).toString('latin1') }); return null; }
    if (!st.isFile()) return 'skipped';
    const id = st.nlink > 1 ? `${st.dev}:${st.ino}` : null;
    if (id && this.inodes.has(id)) { await this.head(name, { ...o, type: '1', link: this.inodes.get(id) }); return null; }
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch (e) {
      if (e.code !== 'EACCES') throw e;
      fs.chmodSync(file, st.mode | 0o400); // fichier à nous, mais fermé à la lecture
      try { fd = fs.openSync(file, 'r'); } finally { fs.chmodSync(file, st.mode & 0o7777); }
    }
    try {
      const { size, mtimeMs } = fs.fstatSync(fd); let pos = 0; let short = false;
      await this.head(name, { ...o, size });
      while (pos < size) {
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - pos));
        const n = short ? 0 : fs.readSync(fd, buf, 0, buf.length, pos);
        if (n < buf.length && !n) { short = true; buf.fill(0); } // fichier raccourci entre-temps : complété pour garder l'archive lisible
        const got = n || buf.length;
        await this.write(buf.subarray(0, got)); pos += got; this.bytes += got;
        if (onBytes) onBytes(got);
      }
      await this.write(padding(size));
      if (id) this.inodes.set(id, name);
      const end = fs.fstatSync(fd);
      return short || end.size !== size || end.mtimeMs !== mtimeMs ? 'changed' : null;
    } finally { fs.closeSync(fd); }
  }
  async end() { await this.write(Buffer.alloc(1024)); this.gz.end(); await this.done; }
  abort() { this.gz.destroy(new Error('abandon')); return this.done.catch(() => {}); }
}

const cut = (e) => (/^Z_|unexpected end/i.test(`${e.code || ''}`) || /unexpected end|incorrect/i.test(e.message)
  ? Object.assign(new Error('Fichier de sauvegarde incomplet ou abîmé : copiez-le à nouveau'), { status: 400 }) : e);
const oct = (b, off, len) => parseInt(b.toString('latin1', off, off + len).replace(/\0.*$/s, '').trim() || '0', 8);
const str = (b, off, len) => { const s = b.toString('latin1', off, off + len); const z = s.indexOf('\0'); return z < 0 ? s : s.slice(0, z); };

class Reader {
  constructor(file) {
    this.src = fs.createReadStream(file, { highWaterMark: CHUNK });
    this.gz = zlib.createGunzip({ chunkSize: 256 * 1024 });
    this.src.on('error', (e) => this.gz.destroy(e));
    this.src.pipe(this.gz);
    this.it = this.gz[Symbol.asyncIterator]();
    this.buf = Buffer.alloc(0); this.left = 0; this.pad = 0; this.read = 0;
  }
  async more() {
    let r; try { r = await this.it.next(); } catch (e) { throw cut(e); }
    if (r.done) return false;
    this.buf = r.value; return true;
  }
  /** Lit exactement n octets, morceau par morceau. */
  async take(n, fn) {
    while (n > 0) {
      if (!this.buf.length && !(await this.more())) throw cut(new Error('unexpected end'));
      const part = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(part.length); n -= part.length; this.read += part.length;
      if (fn) fn(part);
    }
  }
  async bytes(n) { const l = []; await this.take(n, (b) => l.push(Buffer.from(b))); return Buffer.concat(l); }
  /** Élément suivant { name, type, mode, mtime, size, link }, ou null à la fin. Le contenu non lu est sauté. */
  async next() {
    let pax = {};
    for (;;) {
      await this.take(this.left + this.pad); this.left = this.pad = 0;
      const h = await this.bytes(512);
      if (h.every((b) => b === 0)) { while (await this.more()); return null; } // jusqu'au bout : la somme de contrôle gzip est vérifiée
      let sum = 256; for (let i = 0; i < 512; i++) if (i < 148 || i > 155) sum += h[i];
      if (sum !== oct(h, 148, 8)) throw Object.assign(new Error('Fichier de sauvegarde abîmé'), { status: 400 });
      const type = String.fromCharCode(h[156] || 48);
      const size = pax.size ? Number(pax.size) : oct(h, 124, 12);
      if (type === 'x') {
        if (size > CHUNK) throw Object.assign(new Error('Fichier de sauvegarde abîmé'), { status: 400 });
        const b = (await this.bytes(size)).toString('latin1'); this.pad = (512 - (size % 512)) % 512;
        pax = {};
        for (let i = 0; i < b.length;) { const len = parseInt(b.slice(i), 10); if (!len) break; const rec = b.slice(b.indexOf(' ', i) + 1, i + len - 1); const eq = rec.indexOf('='); pax[rec.slice(0, eq)] = rec.slice(eq + 1); i += len; }
        continue;
      }
      this.left = size; this.pad = (512 - (size % 512)) % 512;
      return { name: pax.path || str(h, 0, 100), link: pax.linkpath || str(h, 157, 100), type, size, mode: oct(h, 100, 8) & 0o7777, mtime: oct(h, 136, 12) };
    }
  }
  async body(fn) { const n = this.left; this.left = 0; await this.take(n, fn); }
  async content() { const l = []; await this.body((b) => l.push(Buffer.from(b))); return Buffer.concat(l); }
  close() { this.src.destroy(); this.gz.destroy(); }
}

module.exports = { Writer, Reader, at, raw };
