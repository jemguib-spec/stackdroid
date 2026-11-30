'use strict';
// Dossiers du téléphone (stockage partagé /sdcard, carte SD…) : parcourus pour en choisir un et le
// monter dans un conteneur (volume « /dossier/du/téléphone:/dans/le/conteneur »).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isAndroid } = require('./paths');

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Point de départ et raccourcis : stockage interne, dossiers courants, cartes SD (Android) ; dossier personnel ailleurs. */
function roots() {
  const out = [];
  const add = (p, label) => { try { if (fs.statSync(p).isDirectory() && !out.some((r) => r.path === p)) out.push({ path: p, label }); } catch (_) { /* absent */ } };
  if (isAndroid || fs.existsSync('/sdcard')) {
    add('/sdcard', 'Stockage interne');
    for (const [d, l] of [['Download', 'Téléchargements'], ['Documents', 'Documents'], ['DCIM', 'Photos (DCIM)'], ['Pictures', 'Images'], ['Music', 'Musique'], ['Movies', 'Vidéos']]) add(`/sdcard/${d}`, l);
    // cartes SD et clés USB : /storage/XXXX-XXXX
    let list = []; try { list = fs.readdirSync('/storage'); } catch (_) { /* illisible */ }
    for (const n of list) if (/^[0-9A-F]{4}-[0-9A-F]{4}$/i.test(n)) add(`/storage/${n}`, `Carte SD (${n})`);
  }
  add(os.homedir(), 'Dossier personnel');
  return out;
}

/** Contenu d'un dossier : sous-dossiers (et nombre de fichiers), pour choisir quoi monter. */
function list(p) {
  const r = roots();
  const dir = path.resolve(String(p || (r[0] && r[0].path) || os.homedir()));
  let st;
  try { st = fs.statSync(dir); } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') return { path: dir, parent: path.dirname(dir), dirs: [], files: 0, denied: true, roots: r };
    throw bad(`Dossier introuvable : ${dir}`, 404);
  }
  if (!st.isDirectory()) throw bad(`Ce n'est pas un dossier : ${dir}`);
  let entries = []; let denied = false;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { denied = true; }
  const dirs = []; let files = 0;
  for (const e of entries) {
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) { try { isDir = fs.statSync(path.join(dir, e.name)).isDirectory(); } catch (_) { isDir = false; } }
    if (isDir) dirs.push({ name: e.name, path: path.join(dir, e.name), hidden: e.name.startsWith('.') });
    else files++;
  }
  dirs.sort((a, b) => a.hidden - b.hidden || a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
  let writable = false; try { fs.accessSync(dir, fs.constants.W_OK); writable = true; } catch (_) { /* lecture seule */ }
  return { path: dir, parent: dir === '/' ? null : path.dirname(dir), dirs, files, denied, writable, roots: r };
}

/** Nouveau dossier (dans le dossier parcouru). */
function mkdir(parent, name) {
  const n = String(name || '').trim();
  if (!n || /[/\\\0]/.test(n) || n === '.' || n === '..') throw bad('Nom de dossier invalide');
  const p = path.join(path.resolve(String(parent || '')), n);
  try { fs.mkdirSync(p); } catch (e) {
    if (e.code === 'EEXIST') throw bad('Ce dossier existe déjà', 409);
    throw bad(`Création impossible : ${e.code === 'EACCES' || e.code === 'EPERM' ? 'accès refusé' : e.message}`, 403);
  }
  return { path: p };
}

module.exports = { roots, list, mkdir };
