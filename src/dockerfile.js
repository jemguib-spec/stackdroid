'use strict';
// Construction d'une image à partir d'un Dockerfile, directement sur le téléphone (ni Docker, ni root).
//
//  - FROM : l'image de base est téléchargée comme pour un conteneur normal (containers.js), ou reprise
//    d'une étape précédente (multi-étapes : « FROM … AS build », « COPY --from=build … »), ou vide (scratch).
//  - RUN : la commande est lancée DANS le système de fichiers en construction, avec proot (comme le
//    terminal d'un conteneur) : apt-get, apk, npm, pip… fonctionnent.
//  - COPY / ADD : fichiers du dépôt (en respectant .dockerignore), d'une autre étape, d'une adresse web,
//    archives .tar(.gz) décompressées par ADD, « heredocs » (COPY <<EOF /chemin).
//  - ENV, ARG, WORKDIR, USER, EXPOSE, VOLUME, CMD, ENTRYPOINT, SHELL, LABEL : retenus pour le lancement.
//
// Contrairement à Docker, il n'y a pas de couches intermédiaires : le résultat est directement le
// système de fichiers du conteneur. Reconstruire = repartir de l'image de base.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const containers = require('./containers');

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DOCKERFILES = /(^|\/)(Dockerfile|Containerfile)([.-][\w.-]+)?$|\.(dockerfile|containerfile)$/i;
const COMPOSES = /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/i;

// ---------- lecture du Dockerfile ----------
/**
 * Dockerfile → { args: [ARG globaux], stages: [{ name, from, platform, steps: [{ cmd, args, flags, json, heredocs, line }] }] }.
 * Gère les suites de lignes (\ ou ` avec « # escape=` »), commentaires, heredocs (<<EOF … EOF).
 */
function parse(text) {
  const raw = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  let escape = '\\';
  // directives d'analyse en tête de fichier (# escape=`, # syntax=…)
  for (const l of raw) {
    const m = l.match(/^\s*#\s*([a-z]+)\s*=\s*(\S+)\s*$/i);
    if (!m) break;
    if (m[1].toLowerCase() === 'escape' && (m[2] === '`' || m[2] === '\\')) escape = m[2];
  }
  const out = { args: [], stages: [] };
  let i = 0;
  while (i < raw.length) {
    let line = raw[i]; const start = i + 1; i++;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    // suite de ligne : « \ » en fin de ligne (les commentaires et lignes vides au milieu sont ignorés)
    while (line.trimEnd().endsWith(escape) && i < raw.length) {
      line = line.trimEnd().slice(0, -1);
      let next = raw[i++];
      while (next !== undefined && (/^\s*#/.test(next) || !next.trim()) && i < raw.length) next = raw[i++];
      line += next === undefined ? '' : next;
    }
    if (line.trimEnd().endsWith(escape)) line = line.trimEnd().slice(0, -1);
    const m = line.trim().match(/^(\w+)\s*([\s\S]*)$/);
    if (!m) continue;
    const cmd = m[1].toUpperCase(); let rest = m[2];
    // options « --nom=valeur » en tête (FROM, RUN, COPY, ADD)
    const flags = {};
    if (['FROM', 'RUN', 'COPY', 'ADD', 'HEALTHCHECK'].includes(cmd)) {
      let f;
      while ((f = rest.match(/^--([\w-]+)(?:=(\S*))?\s*/))) { flags[f[1]] = f[2] === undefined ? true : f[2]; rest = rest.slice(f[0].length); }
    }
    // heredocs : les lignes suivantes jusqu'au délimiteur
    const heredocs = [];
    if (['RUN', 'COPY', 'ADD'].includes(cmd)) {
      for (const h of rest.matchAll(/<<(-?)(["']?)([A-Za-z_][\w]*)\2/g)) {
        const body = [];
        while (i < raw.length) {
          const l = raw[i++];
          const cmp = h[1] ? l.replace(/^\t+/, '') : l;
          if (cmp === h[3]) break;
          body.push(cmp);
        }
        heredocs.push({ name: h[3], body: body.join('\n') + '\n', strip: !!h[1], quoted: !!h[2] });
      }
    }
    let json = null;
    if (/^\s*\[/.test(rest)) { try { const a = JSON.parse(rest); if (Array.isArray(a) && a.every((x) => typeof x === 'string')) json = a; } catch (_) { /* forme shell */ } }
    const step = { cmd, args: rest.trim(), flags, json, heredocs, line: start };
    if (cmd === 'FROM') {
      const fm = step.args.match(/^(\S+)(?:\s+as\s+(\S+))?\s*$/i);
      if (!fm) throw bad(`Dockerfile ligne ${start} : FROM invalide (${step.args})`);
      out.stages.push({ from: fm[1], name: fm[2] ? fm[2].toLowerCase() : null, platform: flags.platform || null, steps: [], line: start });
    } else if (!out.stages.length) {
      if (cmd === 'ARG') out.args.push(step);
      else throw bad(`Dockerfile ligne ${start} : ${cmd} avant le premier FROM`);
    } else out.stages[out.stages.length - 1].steps.push(step);
  }
  if (!out.stages.length) throw bad('Dockerfile sans FROM');
  return out;
}

/** $VAR, ${VAR}, ${VAR:-défaut}, ${VAR-défaut}, ${VAR:+alt}, ${VAR+alt} ; « \$ » reste un $. */
function expand(s, vars) {
  return String(s).replace(/\\\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-+])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, name, colon, op, word, bare) => {
    if (m === '\\$') return '$';
    const k = name || bare;
    const set = Object.prototype.hasOwnProperty.call(vars, k) && vars[k] != null;
    const v = set ? String(vars[k]) : '';
    if (op === '-') return set && (!colon || v !== '') ? v : expand(word, vars);
    if (op === '+') return set && (!colon || v !== '') ? expand(word, vars) : '';
    return v;
  });
}

/** « K=V K2="a b" » (ou ancienne forme « K valeur ») → [[k, v]], valeurs substituées avec vars. */
function pairs(args, vars) {
  const s = args.trim();
  const first = s.match(/^([^\s=]+)(\s|=|$)/);
  if (first && first[2] !== '=') return [[first[1], expand(s.slice(first[1].length).trim(), vars)]];
  const out = [];
  for (const tok of containers.splitArgs(s.replace(/\\\$/g, '\\\\$'))) {
    const i = tok.indexOf('=');
    if (i > 0) out.push([tok.slice(0, i), expand(tok.slice(i + 1), vars)]);
  }
  return out;
}

const words = (step, vars) => (step.json || containers.splitArgs(step.args)).map((x) => expand(x, vars));

// ---------- .dockerignore ----------
function globRe(p) {
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') { i++; if (p[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') { const j = p.indexOf(']', i); if (j > i) { re += p.slice(i, j + 1).replace(/^\[!/, '[^'); i = j; } else re += '\\['; }
    else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return re;
}
/** Filtre d'après .dockerignore : (chemin relatif au contexte) → exclu ? */
function ignoreFilter(context, dockerfile) {
  let text = '';
  for (const f of [dockerfile && `${dockerfile}.dockerignore`, path.join(context, '.dockerignore')]) {
    if (f && fs.existsSync(f)) { text = fs.readFileSync(f, 'utf8'); break; }
  }
  const rules = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const neg = l.startsWith('!'); const p = path.posix.normalize((neg ? l.slice(1) : l).trim()).replace(/^\/+|\/+$/g, '');
    return { neg, re: new RegExp(`^${globRe(p)}(?:/.*)?$`) };
  });
  if (!rules.length) return () => false;
  return (rel) => {
    let out = false;
    for (const r of rules) if (r.re.test(rel)) out = !r.neg;
    return out;
  };
}

// ---------- copie ----------
const hasGlob = (s) => /[*?[]/.test(s);
/** Chemins (dans base) correspondant à un motif relatif (« src/*.js », « . », « app/ »). */
function globIn(base, pattern) {
  const parts = pattern.split('/').filter((x) => x && x !== '.');
  let cur = [''];
  for (const part of parts) {
    if (part === '..') throw bad(`Chemin hors du contexte de build : ${pattern}`);
    const next = [];
    for (const rel of cur) {
      if (!hasGlob(part)) { next.push(rel ? `${rel}/${part}` : part); continue; }
      const re = new RegExp(`^${globRe(part)}$`);
      let list = []; try { list = fs.readdirSync(path.join(base, rel)); } catch (_) { /* absent */ }
      for (const n of list.sort()) if (re.test(n)) next.push(rel ? `${rel}/${n}` : n);
    }
    cur = next;
  }
  return cur.filter((rel) => { try { fs.lstatSync(path.join(base, rel)); return true; } catch (_) { return false; } });
}

/** Copie récursive (liens symboliques gardés tels quels), avec filtre et droits forcés (--chmod). */
function copyInto(src, dest, { skip = null, rel = '', mode = null, stats }) {
  const st = fs.lstatSync(src);
  if (skip && rel && skip(rel)) return;
  if (st.isSymbolicLink()) {
    containers.rmrf(dest); fs.symlinkSync(fs.readlinkSync(src), dest); stats.files++; return;
  }
  if (st.isDirectory()) {
    let dst = null; try { dst = fs.lstatSync(dest); } catch (_) { /* nouveau */ }
    if (dst && !dst.isDirectory()) containers.rmrf(dest);
    if (!dst || !dst.isDirectory()) fs.mkdirSync(dest, { recursive: true });
    try { fs.chmodSync(dest, (mode != null ? mode : st.mode & 0o7777) | 0o700); } catch (_) { /* ignore */ }
    for (const n of fs.readdirSync(src)) copyInto(path.join(src, n), path.join(dest, n), { skip, rel: rel ? `${rel}/${n}` : n, mode, stats });
    return;
  }
  if (!st.isFile()) return;
  let dst = null; try { dst = fs.lstatSync(dest); } catch (_) { /* nouveau */ }
  if (dst) containers.rmrf(dest);
  fs.copyFileSync(src, dest);
  try { fs.chmodSync(dest, (mode != null ? mode : st.mode & 0o7777) | 0o600); } catch (_) { /* ignore */ }
  stats.files++; stats.bytes += st.size;
}

function isArchive(file) {
  try {
    const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(512); const n = fs.readSync(fd, b, 0, 512, 0); fs.closeSync(fd);
    if (n >= 2 && b[0] === 0x1f && b[1] === 0x8b) return true;
    if (n >= 4 && b.readUInt32LE(0) === 0xfd2fb528) return true;
    return n >= 262 && b.toString('latin1', 257, 262) === 'ustar';
  } catch (_) { return false; }
}

// ---------- exécution (RUN) ----------
function runIn(stageDir, state, argv, { log, env }) {
  // sortie des commandes : telle quelle dans les logs de l'app
  const app = {
    name: 'build', dir: stageDir,
    container: { image: { env: [], workdir: state.workdir || '/', user: state.user || '', volumes: [], exposed: [] }, volumes: [] },
  };
  const l = containers.launch(app, env, argv);
  return new Promise((resolve, reject) => {
    const child = spawn(l.cmd, l.args, { env: l.env, cwd: l.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = ''; const last = [];
    const line = (s) => { s = s.replace(/\r/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''); if (!s.trim()) return; log(`  ${s}`); last.push(s); if (last.length > 15) last.shift(); };
    const onData = (d) => { buf += d.toString('utf8'); let k; while ((k = buf.indexOf('\n')) >= 0) { line(buf.slice(0, k)); buf = buf.slice(k + 1); } };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    child.on('error', (e) => reject(bad(`RUN impossible : ${e.message}`, 500)));
    child.on('close', (code, sig) => {
      if (buf) line(buf);
      if (code === 0) resolve();
      else reject(Object.assign(bad(`la commande a échoué (code ${code == null ? sig : code})`, 422), { output: last.join('\n') }));
    });
  });
}

// ---------- construction ----------
/** Étapes nécessaires pour la cible : elle-même, et celles dont elle dépend (FROM étape, COPY --from). */
function neededStages(df, targetIdx) {
  const byName = (ref) => {
    const r = String(ref).toLowerCase();
    if (/^\d+$/.test(r)) return Number(r);
    const i = df.stages.findIndex((s) => s.name === r);
    return i >= 0 ? i : null;
  };
  const need = new Set();
  const visit = (i) => {
    if (need.has(i)) return; need.add(i);
    const s = df.stages[i];
    const f = byName(s.from); if (f != null && f < i) visit(f);
    for (const st of s.steps) if ((st.cmd === 'COPY' || st.cmd === 'ADD') && st.flags.from) { const j = byName(st.flags.from); if (j != null && j < i) visit(j); }
    for (const st of s.steps) if (st.cmd === 'RUN' && typeof st.flags.mount === 'string') { const fm = st.flags.mount.match(/from=([^,]+)/); if (fm) { const j = byName(fm[1]); if (j != null && j < i) visit(j); } }
  };
  visit(targetIdx);
  return { need, byName };
}

/**
 * Construit l'image décrite par dockerfile (chemin) avec le dossier context.
 * dest : dossier rootfs à créer ; work : dossier de travail (effacé à la fin). log : étapes ; output : sortie des RUN.
 * onProgress(0 à 1) : étapes faites, pondérées par leur durée habituelle ; exact pendant le téléchargement d'une image.
 * Renvoie { config, layers, size, from, warnings, steps }.
 */
async function build({ context, dockerfile, target = null, args = {}, dest, work, log = () => {}, output = null, onProgress = () => {} }) {
  if (!fs.existsSync(dockerfile)) throw bad(`Dockerfile introuvable : ${dockerfile}`);
  if (!fs.existsSync(context) || !fs.statSync(context).isDirectory()) throw bad(`Dossier de build introuvable : ${context}`);
  const df = parse(fs.readFileSync(dockerfile, 'utf8'));
  const warnings = [];
  const buildArgs = Object.fromEntries(Object.entries(args || {}).map(([k, v]) => [k, String(v)]));
  const globalArgs = {};
  for (const a of df.args) for (const [k, v] of pairs(a.args.includes('=') ? a.args : `${a.args}=`, globalArgs)) globalArgs[k] = buildArgs[k] !== undefined ? buildArgs[k] : (a.args.includes('=') ? v : undefined);
  const plat = containers.platform();
  Object.assign(globalArgs, { TARGETPLATFORM: `${plat.os}/${plat.architecture}${plat.variant ? '/' + plat.variant : ''}`, TARGETOS: plat.os, TARGETARCH: plat.architecture, TARGETVARIANT: plat.variant || '', BUILDPLATFORM: `${plat.os}/${plat.architecture}`, BUILDOS: plat.os, BUILDARCH: plat.architecture });
  let targetIdx = df.stages.length - 1;
  if (target) {
    targetIdx = df.stages.findIndex((s) => s.name === String(target).toLowerCase());
    if (targetIdx < 0) throw bad(`Étape « ${target} » absente du Dockerfile (étapes : ${df.stages.map((s, i) => s.name || i).join(', ')})`);
  }
  const { need, byName } = neededStages(df, targetIdx);
  const skip = ignoreFilter(context, dockerfile);
  const states = []; const layers = new Map(); const pulled = {};
  const total = [...need].reduce((n, i) => n + 1 + df.stages[i].steps.length, 0);
  let stepNo = 0;
  const heavy = (step) => ({ RUN: 4, COPY: 1, ADD: 1 }[step.cmd] || 0.1);
  const local = (stage, si) => { const f = expand(stage.from, globalArgs); const j = byName(f); return (j != null && j < si) || f.toLowerCase() === 'scratch'; };
  const fromWeight = (stage, si) => (local(stage, si) ? 1 : 6);
  const weights = [...need].reduce((n, i) => n + fromWeight(df.stages[i], i) + df.stages[i].steps.reduce((x, step) => x + heavy(step), 0), 0);
  let past = 0; let now = 0;
  /** Étape suivante : la précédente est finie. */
  const enter = (w) => { past += now; now = w; onProgress(past / weights); };
  const within = (f) => onProgress((past + now * f) / weights);
  containers.rmrf(work);
  fs.mkdirSync(work, { recursive: true });

  /** Image externe (FROM, COPY --from=image) : téléchargée et extraite dans work. */
  const pullImage = async (ref) => {
    if (pulled[ref]) return pulled[ref];
    log(`Image ${ref} : lecture du registre`);
    const info = await containers.inspect(ref);
    log(`Variante ${info.platform} · ${info.layers.length} couche(s) · ${containers.fmt(info.size)} compressés`);
    await containers.pullLayers(info, { log, onProgress: (f) => within(f * 0.6) });
    for (const l of info.layers) layers.set(l.digest, l);
    const dir = path.join(work, 'img-' + crypto.createHash('sha1').update(ref).digest('hex').slice(0, 12));
    await containers.buildRootfs(info, path.join(dir, 'rootfs'), { log, onProgress: (f) => within(0.6 + f * 0.3) });
    pulled[ref] = { dir, info };
    return pulled[ref];
  };

  try {
    for (let si = 0; si < df.stages.length; si++) {
      if (!need.has(si)) continue;
      const stage = df.stages[si];
      const sdir = path.join(work, `stage-${si}`); const root = path.join(sdir, 'rootfs');
      const st = {
        env: {}, args: {}, workdir: '', user: '', cmd: null, entrypoint: null, exposed: [], volumes: [], labels: {},
        shell: ['/bin/sh', '-c'], cmdFromBase: false, from: null, root, dir: sdir,
      };
      const from = expand(stage.from, globalArgs);
      enter(fromWeight(stage, si));
      log(`Étape ${++stepNo}/${total} : FROM ${from}${stage.name ? ` AS ${stage.name}` : ''}`);
      const prev = byName(from);
      if (stage.platform && !/^\$/.test(stage.platform)) warnings.push(`FROM --platform=${stage.platform} ignoré : variante ${globalArgs.TARGETPLATFORM} utilisée`);
      if (prev != null && prev < si && states[prev]) {
        const p = states[prev];
        fs.cpSync(p.root, root, { recursive: true, verbatimSymlinks: true });
        Object.assign(st, { env: { ...p.env }, workdir: p.workdir, user: p.user, cmd: p.cmd, entrypoint: p.entrypoint, exposed: [...p.exposed], volumes: [...p.volumes], labels: { ...p.labels }, shell: [...p.shell], from: p.from });
      } else if (from.toLowerCase() === 'scratch') {
        fs.mkdirSync(root, { recursive: true });
        for (const d of ['tmp', 'etc', 'dev', 'proc', 'sys', 'root']) fs.mkdirSync(path.join(root, d), { recursive: true });
        st.from = 'scratch';
      } else {
        const img = await pullImage(from);
        fs.mkdirSync(sdir, { recursive: true });
        fs.cpSync(path.join(img.dir, 'rootfs'), root, { recursive: true, verbatimSymlinks: true });
        const c = img.info.config;
        for (const kv of c.env || []) { const i = kv.indexOf('='); if (i > 0) st.env[kv.slice(0, i)] = kv.slice(i + 1); }
        Object.assign(st, { workdir: c.workdir || '', user: c.user || '', cmd: c.cmd, entrypoint: c.entrypoint, exposed: [...(c.exposed || [])], volumes: [...(c.volumes || [])], labels: { ...(c.labels || {}) }, cmdFromBase: true, from: img.info.name, digest: img.info.digest });
      }
      const vars = () => ({ ...st.args, ...st.env });
      const inRoot = (p, followLast = true) => containers.within(root, p.split('/'), followLast);
      const abs = (p) => (p.startsWith('/') ? path.posix.normalize(p) : path.posix.join(st.workdir || '/', p));

      for (const step of stage.steps) {
        const label = `${step.cmd} ${Object.entries(step.flags).map(([k, v]) => `--${k}${v === true ? '' : '=' + v} `).join('')}${step.args.replace(/\s+/g, ' ')}`.slice(0, 160);
        enter(heavy(step));
        log(`Étape ${++stepNo}/${total} : ${label}`);
        try {
          switch (step.cmd) {
            case 'ARG': {
              const hasDef = /^[^\s=]+=/.test(step.args.trim());
              for (const [k, v] of pairs(hasDef ? step.args : `${step.args.trim()}=`, vars())) {
                st.args[k] = buildArgs[k] !== undefined ? buildArgs[k] : hasDef ? v : (globalArgs[k] !== undefined ? globalArgs[k] : undefined);
                if (st.args[k] === undefined) delete st.args[k];
              }
              break;
            }
            case 'ENV': for (const [k, v] of pairs(step.args, vars())) st.env[k] = v; break;
            case 'LABEL': for (const [k, v] of pairs(step.args, vars())) st.labels[k] = v; break;
            case 'WORKDIR': {
              st.workdir = abs(expand(step.args, vars()));
              fs.mkdirSync(inRoot(st.workdir), { recursive: true });
              break;
            }
            case 'USER': st.user = expand(step.args, vars()); break;
            case 'EXPOSE':
              for (const w of words(step, vars())) { const [p, proto] = w.split('/'); const k = `${p}/${(proto || 'tcp').toLowerCase()}`; if (/^\d+$/.test(p) && !st.exposed.includes(k)) st.exposed.push(k); }
              break;
            case 'VOLUME':
              for (const w of words(step, vars())) { const v = abs(w); if (!st.volumes.includes(v)) st.volumes.push(v); }
              break;
            case 'SHELL': if (!step.json || !step.json.length) throw bad('SHELL attend un tableau JSON'); st.shell = step.json; break;
            case 'CMD': st.cmd = step.json || [...st.shell, step.args]; st.cmdFromBase = false; break;
            case 'ENTRYPOINT':
              st.entrypoint = step.json || [...st.shell, step.args];
              if (st.cmdFromBase) { st.cmd = null; st.cmdFromBase = false; }
              break;
            case 'RUN': {
              if (step.flags.mount) warnings.push(`ligne ${step.line} : RUN --mount ignoré`);
              let argv;
              const only = step.heredocs.length === 1 && /^<<-?["']?\w+["']?$/.test(step.args);
              if (only) argv = [...st.shell, step.heredocs[0].body];
              else if (step.json) argv = step.json;
              else argv = [...st.shell, step.args + step.heredocs.map((h) => `\n${h.body}${h.name}`).join('')];
              const env = { ...Object.fromEntries(Object.entries(st.args).map(([k, v]) => [k, String(v)])), ...st.env };
              if (st.workdir) fs.mkdirSync(inRoot(st.workdir), { recursive: true });
              await runIn(sdir, st, argv, { log: output || log, env });
              break;
            }
            case 'COPY':
            case 'ADD': {
              const isAdd = step.cmd === 'ADD';
              const list = step.json ? step.json.map((x) => expand(x, vars())) : containers.splitArgs(step.args).map((x) => (/^<<-?["']?\w+["']?$/.test(x) ? x : expand(x, vars())));
              if (list.length < 2) throw bad(`${step.cmd} : source et destination attendues`);
              const destRaw = list.pop();
              const dest = abs(destRaw);
              const mode = step.flags.chmod && /^[0-7]{3,4}$/.test(step.flags.chmod) ? parseInt(step.flags.chmod, 8) : null;
              const stats = { files: 0, bytes: 0 };
              // origine : contexte, autre étape ou autre image
              let base = context; let filter = skip; let fromRoot = null;
              if (step.flags.from) {
                const ref = expand(step.flags.from, vars());
                const j = byName(ref);
                if (j != null && j < si && states[j]) fromRoot = states[j].root;
                else fromRoot = path.join((await pullImage(ref)).dir, 'rootfs');
                base = fromRoot; filter = null;
              }
              const sources = [];
              for (const s of list) {
                const h = s.match(/^<<-?["']?(\w+)["']?$/);
                if (h) { const doc = step.heredocs.find((x) => x.name === h[1]); if (doc) sources.push({ heredoc: doc }); continue; }
                if (isAdd && /^https?:\/\//i.test(s)) { sources.push({ url: s }); continue; }
                if (/^git@|\.git(#.*)?$/.test(s) && isAdd) throw bad('ADD d\'un dépôt Git non pris en charge : clonez-le dans un RUN');
                let rels;
                if (fromRoot) {
                  const p = path.posix.normalize('/' + s).split('/').filter(Boolean);
                  const host = containers.within(fromRoot, p, true);
                  rels = hasGlob(s) ? globIn(fromRoot, p.join('/')).map((r) => containers.within(fromRoot, r.split('/'), true)) : (fs.existsSync(host) ? [host] : []);
                } else {
                  const norm = path.posix.normalize(s);
                  if (norm.startsWith('../') || norm === '..') throw bad(`${s} : hors du dossier de build`);
                  rels = globIn(context, norm.replace(/^\/+/, '')).filter((r) => !r || !skip(r)).map((r) => path.join(context, r));
                }
                if (!rels.length) throw bad(`${s} : introuvable ${fromRoot ? `dans ${step.flags.from}` : 'dans le dossier de build'}`);
                for (const r of rels) sources.push({ path: r, rel: fromRoot ? '' : path.relative(context, r).split(path.sep).join('/') });
              }
              const multi = sources.length > 1 || list.some(hasGlob);
              const destIsDir = destRaw.endsWith('/') || multi || (() => { try { return fs.statSync(inRoot(dest)).isDirectory(); } catch (_) { return false; } })();
              for (const src of sources) {
                if (src.heredoc) {
                  const file = destIsDir ? path.posix.join(dest, src.heredoc.name) : dest;
                  const host = inRoot(file, false);
                  fs.mkdirSync(path.dirname(host), { recursive: true });
                  containers.rmrf(host);
                  fs.writeFileSync(host, src.heredoc.body, { mode: mode != null ? mode : 0o644 });
                  stats.files++; continue;
                }
                if (src.url) {
                  const name = decodeURIComponent(new URL(src.url).pathname.split('/').pop() || 'index.html');
                  const file = destIsDir ? path.posix.join(dest, name) : dest;
                  const host = inRoot(file, false);
                  fs.mkdirSync(path.dirname(host), { recursive: true });
                  log(`  téléchargement de ${src.url}`);
                  const res = await fetch(src.url, { redirect: 'follow', signal: AbortSignal.timeout(300000) }).catch((e) => { throw bad(`${src.url} injoignable : ${e.cause ? e.cause.code || e.cause.message : e.message}`, 502); });
                  if (!res.ok) throw bad(`${src.url} : HTTP ${res.status}`, 502);
                  const buf = Buffer.from(await res.arrayBuffer());
                  containers.rmrf(host); fs.writeFileSync(host, buf, { mode: mode != null ? mode : 0o600 });
                  stats.files++; stats.bytes += buf.length; continue;
                }
                const sst = fs.lstatSync(src.path);
                if (isAdd && sst.isFile() && isArchive(src.path)) {
                  // ADD archive.tar.gz /dossier : décompressée (comme Docker)
                  const host = inRoot(dest);
                  fs.mkdirSync(host, { recursive: true });
                  const s2 = await containers.applyLayer(containers.layerStream(src.path), host);
                  stats.files += s2.files; continue;
                }
                if (sst.isDirectory()) {
                  // dossier : son CONTENU est copié dans la destination
                  const host = inRoot(dest);
                  fs.mkdirSync(host, { recursive: true });
                  for (const n of fs.readdirSync(src.path)) {
                    const rel = src.rel ? `${src.rel}/${n}` : n;
                    copyInto(path.join(src.path, n), path.join(host, n), { skip: filter, rel, mode, stats });
                  }
                  continue;
                }
                const file = destIsDir ? path.posix.join(dest, path.basename(src.path)) : dest;
                const host = inRoot(file, false);
                fs.mkdirSync(path.dirname(host), { recursive: true });
                copyInto(src.path, host, { mode, stats, rel: '' });
              }
              if (step.flags.chown) warnings.push(`ligne ${step.line} : ${step.cmd} --chown ignoré (les fichiers appartiennent à l'utilisateur du conteneur)`);
              log(`  ${stats.files} fichier(s) copié(s)${stats.bytes ? ` (${containers.fmt(stats.bytes)})` : ''}`);
              break;
            }
            case 'HEALTHCHECK': case 'STOPSIGNAL': case 'MAINTAINER': break;
            case 'ONBUILD': warnings.push(`ligne ${step.line} : ONBUILD ignoré`); break;
            default: warnings.push(`ligne ${step.line} : instruction inconnue ${step.cmd} ignorée`);
          }
        } catch (e) {
          const err = bad(`Dockerfile ligne ${step.line} (${label.slice(0, 80)}) : ${e.message}`, e.status || 422);
          throw err;
        }
      }
      states[si] = st;
    }
    const fin = states[targetIdx];
    containers.rmrf(dest);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(fin.root, dest);
    for (const d of ['tmp', 'etc', 'dev', 'proc', 'sys', 'root']) fs.mkdirSync(containers.within(dest, [d]), { recursive: true });
    try { fs.chmodSync(containers.within(dest, ['tmp']), 0o777); } catch (_) { /* ignore */ }
    const layerList = [...layers.values()].map((l) => ({ digest: l.digest, size: l.size }));
    return {
      config: {
        env: Object.entries(fin.env).map(([k, v]) => `${k}=${v}`), entrypoint: fin.entrypoint, cmd: fin.cmd, workdir: fin.workdir,
        user: fin.user, exposed: fin.exposed, volumes: fin.volumes, labels: fin.labels,
      },
      from: fin.from, layers: layerList, size: layerList.reduce((n, l) => n + (l.size || 0), 0), warnings, steps: total,
    };
  } finally {
    containers.rmrf(work);
  }
}

/** Dockerfiles et fichiers compose d'une liste de chemins (dépôt), les plus proches de la racine d'abord. */
function detect(files) {
  const depth = (f) => f.split('/').length;
  const sort = (a) => a.sort((x, y) => depth(x) - depth(y) || x.length - y.length || x.localeCompare(y));
  const keep = files.filter((f) => !/(^|\/)(node_modules|vendor|\.git)\//.test(f));
  return { dockerfiles: sort(keep.filter((f) => DOCKERFILES.test(f))), composes: sort(keep.filter((f) => COMPOSES.test(f))) };
}

/** Liste les fichiers d'un dossier (relatifs, « / »), sans descendre dans .git / node_modules. */
function listFiles(dir, max = 5000) {
  const out = [];
  const walk = (rel) => {
    if (out.length >= max) return;
    let list = []; try { list = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch (_) { return; }
    for (const e of list) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!['.git', 'node_modules', 'vendor'].includes(e.name)) walk(r); } else out.push(r);
    }
  };
  walk('');
  return out;
}

/** Ports et image de base annoncés par un Dockerfile (affichés avant la construction). */
function summary(text) {
  try {
    const df = parse(text);
    const last = df.stages[df.stages.length - 1];
    const vars = {};
    for (const a of df.args) for (const [k, v] of pairs(a.args.includes('=') ? a.args : `${a.args}=`, vars)) vars[k] = v;
    const ports = [];
    for (const s of last.steps) if (s.cmd === 'EXPOSE') for (const w of words(s, vars)) { const p = Number(w.split('/')[0]); if (p && !ports.includes(p)) ports.push(p); }
    return { from: expand(last.from, vars), stages: df.stages.length, ports, steps: df.stages.reduce((n, s) => n + s.steps.length + 1, 0) };
  } catch (e) { return { error: e.message }; }
}

module.exports = { parse, expand, pairs, build, detect, listFiles, summary, ignoreFilter, DOCKERFILES, COMPOSES };
