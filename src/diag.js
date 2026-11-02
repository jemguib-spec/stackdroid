'use strict';
// Diagnostic de vitesse d'une app : temps de réponse mesurés depuis le téléphone et traitement des
// processus par Android (cœurs autorisés, « timer slack », priorité, groupe de processus).
const fs = require('fs');
const os = require('os');
const http = require('http');

const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; } };

function procInfo(pid, label) {
  const status = read(`/proc/${pid}/status`) || '';
  const stat = read(`/proc/${pid}/stat`) || '';
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); // après « (nom) »
  const slack = read(`/proc/${pid}/timerslack_ns`);
  const cgroup = (read(`/proc/${pid}/cgroup`) || '').trim().split('\n').map((l) => l.split(':').slice(2).join(':')).filter(Boolean);
  return {
    pid, label,
    name: (status.match(/^Name:\s*(.+)$/m) || [])[1] || '?',
    cpus: (status.match(/^Cpus_allowed_list:\s*(.+)$/m) || [])[1] || '?',
    nice: fields.length > 16 ? Number(fields[16]) : null,
    timerslackNs: slack ? Number(slack.trim()) : null,
    rssMb: Math.round(Number((status.match(/^VmRSS:\s*(\d+)/m) || [])[1] || 0) / 1024),
    cgroup: [...new Set(cgroup)].join(' '),
  };
}

/** pid et tous ses descendants (lus dans /proc). */
function tree(root) {
  const children = new Map();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    const st = read(`/proc/${d}/stat`); if (!st) continue;
    const ppid = Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[1]);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(Number(d));
  }
  const out = []; const todo = [root];
  while (todo.length) { const p = todo.shift(); out.push(p); todo.push(...(children.get(p) || [])); }
  return out;
}

function timeGet(port, path) {
  return new Promise((resolve) => {
    const t = process.hrtime.bigint();
    const req = http.get({ host: '127.0.0.1', port, path, headers: { 'accept-encoding': 'gzip' } }, (r) => {
      r.resume();
      r.on('end', () => resolve({ ms: Number(process.hrtime.bigint() - t) / 1e6, status: r.statusCode }));
    });
    req.on('error', (e) => resolve({ ms: null, error: e.code || e.message }));
    req.setTimeout(10000, () => req.destroy(new Error('délai dépassé')));
  });
}

async function measure(port, path, n = 12) {
  await timeGet(port, path); // premier appel (cache, compilation) non compté
  const times = []; let status = null; let error = null;
  for (let i = 0; i < n; i++) {
    const r = await timeGet(port, path);
    if (r.ms == null) { error = r.error; break; }
    times.push(r.ms); status = r.status;
  }
  times.sort((a, b) => a - b);
  const q = (f) => (times.length ? Math.round(times[Math.min(times.length - 1, Math.floor(f * times.length))] * 10) / 10 : null);
  return { port, path, status, error, median: q(0.5), p90: q(0.9), max: q(1) };
}

/** Boucle d'événements : retard d'un minuteur de 1 ms (révèle le « timer slack » et la charge). */
function timerLag(n = 20) {
  return new Promise((resolve) => {
    const lags = [];
    const tick = () => {
      const t = process.hrtime.bigint();
      setTimeout(() => {
        lags.push(Number(process.hrtime.bigint() - t) / 1e6 - 1);
        if (lags.length < n) tick(); else { lags.sort((a, b) => a - b); resolve(Math.round(lags[Math.floor(n / 2)] * 10) / 10); }
      }, 1);
    };
    tick();
  });
}

async function diagnose({ app, ports, pid, pgPid }) {
  const res = { app, at: new Date().toISOString(), cpus: os.cpus().length, loadavg: os.loadavg().map((x) => Math.round(x * 100) / 100), http: [], procs: [] };
  for (const p of ports) {
    res.http.push(await measure(p, '/'));
  }
  res.timerLagMs = await timerLag();
  res.procs.push(procInfo(process.pid, 'démon StackDroid'));
  if (pid) for (const p of tree(pid)) res.procs.push(procInfo(p, p === pid ? 'app (shell)' : 'app'));
  if (pgPid) res.procs.push(procInfo(pgPid, 'PostgreSQL'));
  // verdict
  const all = `0-${res.cpus - 1}`;
  const slow = [];
  if (res.procs.some((p) => p.timerslackNs && p.timerslackNs >= 1e6)) slow.push('Android retarde les minuteurs (timer slack ≥ 1 ms) : app traitée comme en arrière-plan');
  if (res.procs.some((p) => p.cpus !== '?' && p.cpus !== all)) slow.push(`cœurs limités (${[...new Set(res.procs.map((p) => p.cpus))].join(', ')} sur ${all})`);
  if (res.procs.some((p) => p.nice != null && p.nice > 0)) slow.push('priorité abaissée (nice > 0)');
  if (res.timerLagMs > 5) slow.push(`minuteurs en retard de ${res.timerLagMs} ms`);
  if (res.http.some((h) => h.median > 300)) slow.push('le serveur de l\'app répond lentement (> 300 ms)');
  res.verdict = slow;
  return res;
}

module.exports = { diagnose };
