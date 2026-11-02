'use strict';
// stackdroid deploy : envoie un dossier de l'ordinateur au téléphone (archive .tar.gz), qui crée l'app
// ou la met à jour (dépendances, build, redémarrage, retour automatique à la version d'avant si elle ne
// démarre plus). Sans Git ni compte : il suffit du lien « Piloter StackDroid depuis un autre appareil ».
//
// Fichiers ignorés : node_modules, .git, .venv, __pycache__… et ceux listés dans .stackdroidignore
// (un nom ou chemin par ligne, * accepté).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DEFAULT_IGNORE = ['node_modules', '.git', '.venv', 'venv', '__pycache__', '.DS_Store', '.next/cache', '.cache', '.turbo', 'target', '*.log', '.env.local'];

function globRe(p) {
  const s = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`(^|/)${s}(/|$)`);
}
function ignores(dir) {
  let extra = [];
  try { extra = fs.readFileSync(path.join(dir, '.stackdroidignore'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')); } catch (_) { /* aucun */ }
  const res = [...DEFAULT_IGNORE, ...extra].map((p) => globRe(p.replace(/^\/+|\/+$/g, '')));
  return (rel) => res.some((r) => r.test(rel));
}

/** Liste des fichiers à envoyer (chemins relatifs, « / »). */
function list(dir) {
  const skip = ignores(dir); const out = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (skip(r)) continue;
      if (e.isDirectory()) walk(r);
      else if (e.isFile() || e.isSymbolicLink()) out.push(r);
    }
  };
  walk('');
  return out.sort();
}

// ---------- tar (ustar + en-têtes PAX pour les noms longs) ----------
function header(name, size, mode, mtime, type = '0') {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write((mode & 0o7777).toString(8).padStart(7, '0') + '\0', 100);
  h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write(Math.floor(mtime).toString(8).padStart(11, '0') + '\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}
const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

/** Archive .tar.gz du dossier (en mémoire). */
function pack(dir, files = list(dir)) {
  const parts = [];
  for (const rel of files) {
    const abs = path.join(dir, rel);
    let st; try { st = fs.statSync(abs); } catch (_) { continue; } // lien cassé
    if (!st.isFile()) continue; // lien vers un dossier : ignoré
    const data = fs.readFileSync(abs);
    if (Buffer.byteLength(rel) > 99) {
      const pax = Buffer.from(paxRecord('path', rel));
      parts.push(header('PaxHeader/' + path.basename(rel).slice(0, 80), pax.length, 0o644, st.mtimeMs / 1000, 'x'), pax, pad(pax.length));
    }
    parts.push(header(rel, data.length, st.mode, st.mtimeMs / 1000), data, pad(data.length));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts), { level: 9 });
}

/** « http://192.168.1.20:8091/#token=… » → { base, token } */
function target(to, token) {
  let s = String(to || '').trim();
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  const u = new URL(s);
  return { base: `${u.protocol}//${u.host}`, token: token || new URLSearchParams(u.hash.slice(1)).get('token') || u.searchParams.get('token') || '' };
}

function upload({ base, token }, query, buf) {
  const u = new URL(`/api/deploy?${new URLSearchParams(query)}`, base);
  const mod = u.protocol === 'https:' ? require('https') : require('http');
  return new Promise((resolve, reject) => {
    const req = mod.request(u, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/gzip', 'Content-Length': buf.length }, timeout: 15 * 60 * 1000 }, (res) => {
      let b = ''; res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j; try { j = JSON.parse(b); } catch (_) { j = { error: b }; }
        if (res.statusCode === 401) return reject(new Error('Token refusé : recopiez le lien « Piloter StackDroid depuis un autre appareil »'));
        if (res.statusCode >= 400) return reject(new Error(j.error || `HTTP ${res.statusCode}`));
        resolve(j);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Délai dépassé')));
    req.on('error', reject);
    req.end(buf);
  });
}

module.exports = { list, pack, target, upload, ignores, DEFAULT_IGNORE };
