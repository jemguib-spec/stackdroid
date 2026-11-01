'use strict';
// Fichiers d'une app : parcourir, lire, modifier, créer, renommer, supprimer — sans sortir de son dossier.
const fs = require('fs');
const path = require('path');

const MAX_EDIT = 2 * 1024 * 1024; // au-delà, le fichier n'est pas ouvert dans l'éditeur
const HIDDEN = new Set(['.git']); // jamais listé ni modifiable (l'historique Git reste intact)
const HEAVY = new Set(['node_modules']); // listé, mais signalé (généré par npm install)

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Chemin relatif propre ('' = racine), sans « .. » ni dossier caché interdit. */
function clean(rel) {
  const parts = String(rel || '').replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) throw err('Chemin invalide');
  if (parts.some((p) => HIDDEN.has(p))) throw err('Le dossier .git ne peut pas être modifié ici', 403);
  return parts.join('/');
}

/** Résout un chemin dans le dossier de l'app, en refusant les liens qui en sortent. */
function resolve(root, rel) {
  const r = clean(rel);
  const base = fs.realpathSync(root);
  const abs = path.join(base, r);
  // le fichier peut ne pas exister encore : on vérifie le plus proche parent existant
  let probe = abs;
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const real = fs.realpathSync(probe);
  if (real !== base && !real.startsWith(base + path.sep)) throw err('Chemin hors du dossier de l’app', 403);
  return { abs, rel: r };
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Dossier → { type:'dir', entries } ; fichier → { type:'file', content | binary }. */
function read(root, rel) {
  const { abs, rel: r } = resolve(root, rel);
  let st;
  try { st = fs.statSync(abs); } catch (_) { throw err(`Introuvable : ${r || '/'}`, 404); }
  if (st.isDirectory()) {
    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .filter((d) => !HIDDEN.has(d.name))
      .map((d) => {
        let s = null; try { s = fs.statSync(path.join(abs, d.name)); } catch (_) { /* lien cassé */ }
        return { name: d.name, type: s && s.isDirectory() ? 'dir' : 'file', size: s ? s.size : 0, mtime: s ? s.mtimeMs : 0, heavy: HEAVY.has(d.name) || undefined };
      })
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'fr', { numeric: true }) : a.type === 'dir' ? -1 : 1));
    return { type: 'dir', path: r, entries };
  }
  const out = { type: 'file', path: r, size: st.size, mtime: st.mtimeMs };
  if (st.size > MAX_EDIT) return { ...out, tooBig: true };
  const buf = fs.readFileSync(abs);
  if (isBinary(buf)) return { ...out, binary: true };
  return { ...out, content: buf.toString('utf8') };
}

/**
 * Écrit un fichier (crée les dossiers parents). `mtime` : date connue par l'éditeur ; si le fichier a
 * changé depuis (git pull, l'app elle-même…), l'écriture est refusée (409) sauf `force`.
 */
function write(root, rel, { content, mtime, force, dir } = {}) {
  const { abs, rel: r } = resolve(root, rel);
  if (!r) throw err('Nom de fichier manquant');
  if (dir) { fs.mkdirSync(abs, { recursive: true }); return { ok: true, path: r, type: 'dir' }; }
  if (typeof content !== 'string') throw err('Contenu manquant');
  if (Buffer.byteLength(content) > MAX_EDIT) throw err('Fichier trop gros', 413);
  let st = null; try { st = fs.statSync(abs); } catch (_) { /* nouveau fichier */ }
  if (st && st.isDirectory()) throw err('C’est un dossier');
  if (st && mtime != null && !force && Math.abs(st.mtimeMs - Number(mtime)) > 1) {
    throw err('Le fichier a été modifié ailleurs depuis son ouverture', 409);
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.droidnode-${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, st ? { mode: st.mode } : undefined);
  fs.renameSync(tmp, abs);
  return { ok: true, path: r, type: 'file', created: !st, size: Buffer.byteLength(content), mtime: fs.statSync(abs).mtimeMs };
}

function rename(root, rel, to) {
  const a = resolve(root, rel); const b = resolve(root, to);
  if (!a.rel || !b.rel) throw err('Chemin invalide');
  if (!fs.existsSync(a.abs)) throw err(`Introuvable : ${a.rel}`, 404);
  if (fs.existsSync(b.abs)) throw err(`Existe déjà : ${b.rel}`, 409);
  fs.mkdirSync(path.dirname(b.abs), { recursive: true });
  fs.renameSync(a.abs, b.abs);
  return { ok: true, path: b.rel };
}

function remove(root, rel) {
  const { abs, rel: r } = resolve(root, rel);
  if (!r) throw err('Impossible de supprimer le dossier de l’app');
  if (!fs.existsSync(abs) && !fs.lstatSync(abs, { throwIfNoEntry: false })) throw err(`Introuvable : ${r}`, 404);
  fs.rmSync(abs, { recursive: true, force: true });
  return { ok: true, path: r };
}

/** Recherche de texte dans les fichiers (hors node_modules), pour « où est défini… ». */
function search(root, q, { limit = 200 } = {}) {
  q = String(q || '');
  if (q.length < 2) throw err('Recherche trop courte (2 caractères minimum)');
  const base = fs.realpathSync(root); const needle = q.toLowerCase();
  const results = []; let scanned = 0;
  const walk = (dir, rel) => {
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const d of list) {
      if (results.length >= limit || scanned > 5000) return;
      if (HIDDEN.has(d.name) || HEAVY.has(d.name)) continue;
      const abs = path.join(dir, d.name); const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) { walk(abs, r); continue; }
      if (!d.isFile()) continue;
      scanned++;
      let buf; try { const st = fs.statSync(abs); if (st.size > 512 * 1024) continue; buf = fs.readFileSync(abs); } catch (_) { continue; }
      if (isBinary(buf)) continue;
      const lines = buf.toString('utf8').split('\n');
      for (let i = 0; i < lines.length && results.length < limit; i++) {
        if (lines[i].toLowerCase().includes(needle)) results.push({ path: r, line: i + 1, text: lines[i].trim().slice(0, 200) });
      }
    }
  };
  walk(base, '');
  return { q, results, truncated: results.length >= limit };
}

module.exports = { read, write, rename, remove, search, clean, MAX_EDIT };
