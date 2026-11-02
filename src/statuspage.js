'use strict';
// Page d'état publique : une page simple (sans token) qui montre si vos services sont en ligne, avec leur
// disponibilité sur 30 jours — à partager avec vos utilisateurs. Elle n'affiche que les apps choisies,
// sans aucun détail technique (ni logs, ni ports, ni adresses).
//
// Petit serveur HTTP sur 127.0.0.1:<port> (8095 par défaut) : on l'ouvre au Wi-Fi par un partage, ou à
// Internet par un tunnel (adresse https), comme une app.
const http = require('http');
const settings = require('./settings');
const log = require('./logger');

const DEFAULT_PORT = 8095;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function conf() { return { enabled: false, port: DEFAULT_PORT, title: 'État des services', apps: [], ...(settings.get('statusPage', {}) || {}) }; }

class StatusPage {
  constructor(manager, history) { this.manager = manager; this.history = history; this.server = null; this.error = null; }

  data() {
    const c = conf(); const m = this.manager;
    const names = (c.apps && c.apps.length ? c.apps : Object.keys(m.apps)).filter((n) => m.apps[n]);
    const services = names.map((n) => {
      const rt = m.rt[n] || {};
      const healthy = !rt.health || rt.health.ok !== false;
      const state = rt.child && rt.status === 'running' ? (healthy ? 'up' : 'degraded') : rt.powerPaused ? 'paused' : 'down';
      const label = (c.labels && c.labels[n]) || n;
      return { name: label, state, uptime30: this.history.uptime(n, 30 * 864e5), uptime24: this.history.uptime(n, 864e5), days: this.history.daily(n, 30) };
    });
    const overall = services.every((s) => s.state === 'up') ? 'up' : services.some((s) => s.state === 'up') ? 'partial' : 'down';
    return { title: c.title, updatedAt: new Date().toISOString(), overall, services };
  }

  html() {
    const d = this.data();
    const word = { up: 'En ligne', degraded: 'Ralenti', paused: 'En pause', down: 'Hors ligne' };
    const head = { up: 'Tous les services fonctionnent', partial: 'Certains services sont perturbés', down: 'Services indisponibles' }[d.overall];
    const bar = (x) => `<i class="${x.uptime == null ? 'na' : x.uptime >= 99.5 ? 'ok' : x.uptime >= 95 ? 'mid' : 'bad'}" title="${esc(x.day)} : ${x.uptime == null ? 'pas de mesure' : x.uptime + ' %'}"></i>`;
    return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="60">
<title>${esc(d.title)}</title><style>
:root{--bg:#fafaf9;--fg:#1c1917;--mut:#78716c;--line:#e7e5e4;--card:#fff;--ok:#16a34a;--mid:#d97706;--bad:#dc2626;--na:#d6d3d1}
@media (prefers-color-scheme:dark){:root{--bg:#0c0c0d;--fg:#ededec;--mut:#a1a09c;--line:#26262a;--card:#161618;--ok:#4ade80;--mid:#fbbf24;--bad:#f87171;--na:#3a3a3e}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 16px}h1{font-size:24px;margin:0 0 18px}
.sum{padding:16px 18px;border-radius:14px;color:#fff;font-weight:600;margin-bottom:22px;background:var(--${d.overall === 'up' ? 'ok' : d.overall === 'partial' ? 'mid' : 'bad'})}
.svc{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin-bottom:10px}
.row{display:flex;justify-content:space-between;align-items:center;gap:10px}.st{font-size:13px;font-weight:600}
.st.up{color:var(--ok)}.st.degraded,.st.paused{color:var(--mid)}.st.down{color:var(--bad)}
.bars{display:flex;gap:2px;margin:10px 0 4px}.bars i{flex:1;height:26px;border-radius:3px;background:var(--na)}
.bars i.ok{background:var(--ok)}.bars i.mid{background:var(--mid)}.bars i.bad{background:var(--bad)}
small{color:var(--mut);font-size:12px}footer{color:var(--mut);font-size:12px;margin-top:24px;text-align:center}
</style></head><body><main><h1>${esc(d.title)}</h1><div class="sum">${esc(head)}</div>
${d.services.map((s) => `<div class="svc"><div class="row"><b>${esc(s.name)}</b><span class="st ${s.state}">${word[s.state]}</span></div>
<div class="bars">${s.days.map(bar).join('')}</div><div class="row"><small>il y a 30 jours</small><small>${s.uptime30 == null ? '—' : s.uptime30 + ' % de disponibilité'}</small><small>aujourd’hui</small></div></div>`).join('') || '<p>Aucun service.</p>'}
<footer>Mis à jour ${esc(new Date(d.updatedAt).toLocaleString('fr-FR'))} · propulsé par StackDroid</footer></main></body></html>`;
  }

  view() { const c = conf(); return { ...c, listening: !!this.server, error: this.error }; }

  update(body = {}) {
    const c = conf();
    if ('enabled' in body) c.enabled = !!body.enabled;
    if ('title' in body) c.title = String(body.title || '').trim().slice(0, 80) || 'État des services';
    if ('apps' in body) c.apps = (Array.isArray(body.apps) ? body.apps : []).map(String).filter((n) => this.manager.apps[n]);
    if ('labels' in body && body.labels && typeof body.labels === 'object') c.labels = Object.fromEntries(Object.entries(body.labels).map(([k, v]) => [k, String(v).slice(0, 60)]).filter(([, v]) => v));
    if ('port' in body) {
      const p = Number(body.port);
      if (!(p >= 1024 && p < 65536)) throw Object.assign(new Error('Port invalide (1024–65535)'), { status: 400 });
      c.port = p;
    }
    settings.set('statusPage', c);
    return this.apply().then(() => this.view());
  }

  async apply() {
    const c = conf();
    if (this.server && (!c.enabled || this.server.port !== c.port)) await this.close();
    if (c.enabled && !this.server) await this.listen(c.port);
  }

  listen(port) {
    return new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        const u = (req.url || '/').split('?')[0];
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
        if (u === '/status.json' || u === '/api/status') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
          return res.end(JSON.stringify(this.data()));
        }
        if (u !== '/' && u !== '/index.html') { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Introuvable'); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.end(this.html());
      });
      srv.conns = new Set();
      srv.on('connection', (c) => { srv.conns.add(c); c.on('close', () => srv.conns.delete(c)); });
      srv.once('error', (e) => { this.error = e.code === 'EADDRINUSE' ? `Port ${port} déjà utilisé` : e.message; log.warn('état', this.error); resolve(); });
      srv.listen(port, '127.0.0.1', () => { srv.port = port; this.server = srv; this.error = null; log.info('état', `Page d'état sur 127.0.0.1:${port}`); resolve(); });
    });
  }
  close() {
    const s = this.server; this.server = null;
    if (!s) return Promise.resolve();
    return new Promise((r) => { s.close(() => r()); for (const c of s.conns) c.destroy(); });
  }
  port() { return this.server ? this.server.port : conf().port; }
}

module.exports = { StatusPage };
