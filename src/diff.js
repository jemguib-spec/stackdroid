'use strict';
// Différences ligne à ligne (algorithme de Myers, O(ND)) pour l'onglet Git : « ce que j'ai changé ».
// Renvoie des blocs (hunks) au format proche de `git diff -U3`.

function lines(text) {
  if (!text) return [];
  const l = String(text).split('\n');
  if (l[l.length - 1] === '') l.pop();
  return l;
}

/** Script d'édition : [{ op: ' '|'-'|'+', text }] */
function diffLines(a, b) {
  const n = a.length; const m = b.length; const max = n + m;
  const v = new Map([[1, 0]]); const trace = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1))) ? (v.get(k + 1) ?? 0) : (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v.set(k, x);
      if (x >= n && y >= m) break outer;
    }
    if (d > 4000) return null; // trop différent : on n'affiche pas le détail
  }
  // remontée du chemin
  const out = []; let x = n; let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vv = trace[d]; const k = x - y;
    const prevK = (k === -d || (k !== d && (vv.get(k - 1) ?? -1) < (vv.get(k + 1) ?? -1))) ? k + 1 : k - 1;
    const prevX = vv.get(prevK) ?? 0; const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { out.push({ op: ' ', text: a[x - 1] }); x--; y--; }
    if (d > 0) {
      if (x === prevX) out.push({ op: '+', text: b[y - 1] });
      else out.push({ op: '-', text: a[x - 1] });
    }
    x = prevX; y = prevY;
  }
  return out.reverse();
}

/** Blocs avec `context` lignes autour de chaque changement. */
function hunks(oldText, newText, context = 3) {
  const a = lines(oldText); const b = lines(newText);
  const ops = diffLines(a, b);
  if (!ops) return { tooBig: true, hunks: [], added: 0, removed: 0 };
  let ai = 1; let bi = 1;
  const rows = ops.map((o) => {
    const r = { ...o, a: o.op === '+' ? null : ai, b: o.op === '-' ? null : bi };
    if (o.op !== '+') ai++;
    if (o.op !== '-') bi++;
    return r;
  });
  const out = []; let cur = null; let lastChange = -Infinity;
  rows.forEach((r, i) => {
    if (r.op === ' ') return;
    const start = Math.max(0, i - context);
    if (cur && start <= lastChange + context + 1) {
      for (let j = Math.max(cur.end, start); j <= i; j++) cur.rows.push(rows[j]);
      cur.end = i + 1;
    } else {
      if (cur) { for (let j = cur.end; j < Math.min(rows.length, lastChange + context + 1); j++) cur.rows.push(rows[j]); }
      cur = { rows: rows.slice(start, i + 1), end: i + 1 };
      out.push(cur);
    }
    lastChange = i;
  });
  if (cur) for (let j = cur.end; j < Math.min(rows.length, lastChange + context + 1); j++) cur.rows.push(rows[j]);
  return {
    hunks: out.map((h) => h.rows.map(({ op, text, a: la, b: lb }) => ({ op, text, a: la, b: lb }))),
    added: rows.filter((r) => r.op === '+').length,
    removed: rows.filter((r) => r.op === '-').length,
  };
}

module.exports = { hunks, diffLines, lines };
