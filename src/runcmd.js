'use strict';
// Exécution d'une commande d'installation / de build (npm ci, npm run build, pip install…).
//
// Pourquoi pas un simple spawn + on('close') : 'close' n'arrive que quand TOUS les processus qui
// partagent la sortie l'ont fermée. Un dépôt imparfait suffit à bloquer l'installation pour
// toujours, alors que le travail est fini :
//  - un sous-processus laissé derrière (watcher, worker, service esbuild…) garde stdout ouvert
//    après la fin du shell → 'close' n'arrive jamais ;
//  - le build lui-même ne rend pas la main après avoir réussi (plugin qui garde un timer, un
//    worker ou une socket ouverte : « ✓ built in 470ms » puis plus rien).
//
// Ici :
//  1. la commande a son propre groupe de processus (detached) : on peut tout arrêter d'un coup ;
//  2. la fin du shell ('exit') fait foi : on laisse un court délai à la sortie restante, puis
//     on ferme les tuyaux et on arrête ce qui traîne dans le groupe ;
//  3. un chien de garde repère une commande qui a fini son travail sans rendre la main : plus
//     aucune sortie ni aucun temps CPU dans tout le groupe, avec un message de réussite à la
//     fin du log → considérée comme terminée (avec un avertissement dans les logs). Sans message
//     de réussite, une commande totalement inactive très longtemps est déclarée bloquée (échec
//     clair au lieu d'un « installation… » éternel).
const fs = require('fs');
const { spawn } = require('child_process');

// dernières lignes typiques d'une commande qui a réussi (Vite, webpack, Next, tsc, npm, pip, cargo…)
const SUCCESS_RE = new RegExp([
  String.raw`built in \d[\d.,]*\s*(ms|s|m)\b`,
  String.raw`compiled successfully`,
  String.raw`compiled (client and server )?successfully`,
  String.raw`build (complete|completed|finished|succeeded|successful|success)\b`,
  String.raw`successfully (built|compiled|generated|installed)`,
  String.raw`export (complete|successful)`,
  String.raw`generated .* in \d[\d.,]*\s*(ms|s)\b`,
  String.raw`done in \d[\d.,]*\s*(ms|s)\b`,
  String.raw`\b(added|removed|changed) \d+ packages?\b.* in \d`,
  String.raw`up to date.* in \d`,
  String.raw`finished .* target\(s\) in`,
].join('|'), 'i');

// /proc/<pid>/stat : groupe de processus (champ 5) et temps CPU (utime + stime, champs 14-15)
function readStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = s.slice(s.lastIndexOf(')') + 2).split(' '); // f[0] = champ 3 (état)
    return { state: f[0], pgid: Number(f[2]), cpu: Number(f[11]) + Number(f[12]) };
  } catch (_) { return null; }
}

/** Temps CPU cumulé et nombre de processus vivants du groupe, ou null si /proc est illisible. */
function groupUsage(pgid) {
  let names;
  try { names = fs.readdirSync('/proc'); } catch (_) { return null; }
  let cpu = 0; let count = 0;
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    const st = readStat(n);
    if (!st || st.pgid !== pgid || st.state === 'Z') continue;
    cpu += st.cpu; count++;
  }
  return count ? { cpu, count } : null;
}

const human = (ms) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

function killGroup(child, sig) {
  try { process.kill(-child.pid, sig); return; } catch (_) { /* pas de groupe à soi */ }
  try { child.kill(sig); } catch (_) { /* déjà mort */ }
}

/**
 * Lance `command` via `shell -c`. Résout quand le travail est fini, rejette sur un code ≠ 0.
 * opts : cwd, env, shell, onData(texte), onNote(texte) pour les remarques de StackDroid,
 * drainMs (sortie restante après la fin du shell), idleMs (inactivité après un message de
 * réussite), hangMs (inactivité totale avant d'abandonner), tickMs.
 */
function runCommand(command, opts = {}) {
  const {
    cwd, env = process.env, shell = 'sh', onData = () => {}, onNote = () => {},
    drainMs = 1500, idleMs = 15_000, hangMs = 10 * 60_000, tickMs = 1000,
  } = opts;
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(shell, ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { reject(e); return; }
    let settled = false;
    let tail = '';
    let lastActivity = Date.now();
    let lastCpu = -1;
    let exitCode = null;
    let drainTimer = null;
    let shellExited = false;
    let lastOutput = Date.now();
    const procOk = fs.existsSync(`/proc/${process.pid}/stat`);

    const out = (d) => {
      const s = d;
      lastActivity = lastOutput = Date.now();
      tail = (tail + s).slice(-2000);
      onData(s);
    };
    child.stdout.setEncoding('utf8').on('data', out);
    child.stderr.setEncoding('utf8').on('data', out);

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearInterval(watch);
      clearTimeout(drainTimer);
      // plus rien ne doit rester : ni tuyaux ouverts, ni processus du groupe
      try { child.stdout.destroy(); } catch (_) { /* ignore */ }
      try { child.stderr.destroy(); } catch (_) { /* ignore */ }
      if (!shellExited || groupUsage(child.pid)) {
        killGroup(child, 'SIGTERM');
        setTimeout(() => { if (groupUsage(child.pid)) killGroup(child, 'SIGKILL'); }, 3000).unref();
      }
      if (err) reject(err); else resolve();
    };
    const failed = (code) => new Error(`« ${command} » a échoué (code ${code}) — voir les logs`);

    child.on('error', (e) => finish(e));
    // le shell est fini : c'est son code qui compte, même si un sous-processus garde la sortie ouverte
    child.on('exit', (code, signal) => {
      shellExited = true;
      if (settled) return;
      exitCode = code ?? (signal ? 128 : 1);
      const done = () => {
        if (groupUsage(child.pid)) onNote(`Des processus lancés par « ${command} » tournaient encore après sa fin : arrêtés`);
        finish(exitCode === 0 ? null : failed(signal ? `signal ${signal}` : exitCode));
      };
      drainTimer = setTimeout(done, drainMs);
      child.once('close', () => { clearTimeout(drainTimer); done(); });
    });

    // chien de garde : travail fini mais processus qui ne rend pas la main
    const watch = setInterval(() => {
      if (settled || shellExited) return;
      const usage = procOk ? groupUsage(child.pid) : null;
      // un processus en attente consomme quelques tics de temps en temps (timer, sondage) :
      // seul un vrai travail (≥ 3 % d'un cœur) compte comme activité
      if (usage) {
        if (lastCpu >= 0 && usage.cpu - lastCpu >= Math.max(1, Math.round(tickMs / 333))) lastActivity = Date.now();
        lastCpu = usage.cpu;
      }
      const idle = Date.now() - lastActivity;
      const silent = Date.now() - lastOutput;
      // sans /proc lisible on ne voit pas le CPU ; et un processus qui tourne en boucle après
      // son message de réussite ne doit pas bloquer non plus : silence prolongé suffit alors
      const quiet = usage ? idle >= idleMs || silent >= idleMs * 8 : silent >= idleMs * 4;
      if (quiet && SUCCESS_RE.test(tail.split('\n').filter((l) => l.trim()).slice(-8).join('\n'))) {
        onNote(`« ${command} » a terminé son travail mais ne rendait pas la main (inactif depuis ${human(silent)}) : arrêté, étape considérée comme réussie`);
        exitCode = 0;
        finish(null);
      } else if (idle >= hangMs && silent >= hangMs) {
        onNote(`« ${command} » ne fait plus rien depuis ${human(idle)} : arrêté`);
        exitCode = 1;
        finish(new Error(`« ${command} » est resté bloqué sans rien faire (${human(idle)}) — voir les logs`));
      }
    }, tickMs);
    watch.unref();
  });
}

module.exports = { runCommand, SUCCESS_RE, groupUsage };
