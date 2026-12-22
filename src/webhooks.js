'use strict';
// Mise à jour instantanée : à chaque « git push », le serveur Git prévient StackDroid, qui met l'app à jour.
//
// - GitHub (compte connecté) : StackDroid crée lui-même le webhook du dépôt (le token « repo » le permet)
//   et le tient à jour quand l'adresse du tunnel change. Signature HMAC-SHA256 vérifiée.
// - Autres serveurs (GitLab, Gitea…) : adresse + secret à coller dans les réglages du dépôt
//   (en-tête X-Gitlab-Token, ou ?key=<secret> dans l'adresse).
//
// Les requêtes arrivent sur un petit serveur HTTP séparé (127.0.0.1, port aléatoire) qui ne sert que
// /hooks/… : c'est lui, et lui seul, qui est exposé sur Internet par le tunnel « hooks ».
const http = require('http');
const crypto = require('crypto');
const credentials = require('./credentials');
const log = require('./logger');

const API = () => process.env.DROIDNODE_GITHUB_API || 'https://api.github.com';
const HOOK_KEY = 'hooks';

function githubRepo(url) {
  const m = String(url || '').match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

async function gh(method, p, body) {
  const acc = credentials.getAccount('github.com');
  if (!acc) throw Object.assign(new Error('Connectez votre compte GitHub (Comptes Git) pour créer le webhook'), { status: 400 });
  const res = await fetch(`${API()}${p}`, {
    method,
    headers: { Authorization: `Bearer ${acc.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'droidnode', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const j = await res.json().catch(() => ({}));
  if (res.status === 404 && method !== 'POST') return Object.assign(j, { notFound: true });
  if (res.status === 404 || res.status === 403) throw Object.assign(new Error('GitHub refuse de créer le webhook : il faut être administrateur du dépôt et un token avec le droit « repo » (ou « admin:repo_hook »)'), { status: 400 });
  if (!res.ok) throw Object.assign(new Error(`GitHub : ${j.message || 'HTTP ' + res.status}${j.errors ? ' — ' + JSON.stringify(j.errors).slice(0, 200) : ''}`), { status: 400 });
  return j;
}

class Webhooks {
  /**
   * @param {import('./manager').Manager} manager
   * @param {import('./tunnel').Tunnels} tunnels
   */
  constructor(manager, tunnels) {
    this.manager = manager;
    this.tunnels = tunnels;
    this.port = null;
    this.server = http.createServer((req, res) => this.handle(req, res));
    // adresse du tunnel changée (redémarrage) : webhooks GitHub mis à jour
    tunnels.onUrl((key) => { if (key === HOOK_KEY) return this.syncAll(); return undefined; });
  }

  listen() {
    return new Promise((resolve) => {
      // port demandé déjà pris : un autre, au hasard (l'adresse publique ne change pas pour autant)
      this.server.on('error', (e) => { log.warn('webhooks', `Écoute impossible : ${e.message}`); if (!this.port && this.wanted) { this.wanted = 0; this.server.listen(0, '127.0.0.1'); } else resolve(this.port); });
      this.server.once('listening', () => { this.port = this.server.address().port; resolve(this.port); });
      this.wanted = Number(process.env.DROIDNODE_HOOKS_PORT) || 0;
      this.server.listen(this.wanted, '127.0.0.1');
    });
  }
  close() { return new Promise((r) => this.server.close(() => r())); }

  baseUrl() { return this.tunnels.url(HOOK_KEY); }
  hookUrl(name) { const b = this.baseUrl(); return b ? `${b}/hooks/update/${encodeURIComponent(name)}` : null; }

  /** Active la mise à jour instantanée d'une app : tunnel « hooks » + webhook GitHub (si dépôt GitHub). */
  async enable(name) {
    const app = this.manager.get(name);
    if (!app.repo) throw Object.assign(new Error('Cette app ne vient pas d’un dépôt Git'), { status: 400 });
    const wh = app.webhook = { ...(app.webhook || {}), enabled: true };
    if (!wh.secret) wh.secret = crypto.randomBytes(20).toString('hex');
    wh.repo = githubRepo(app.repo);
    this.manager.save();
    if (!this.tunnels.conf[HOOK_KEY] || !this.tunnels.conf[HOOK_KEY].enabled) await this.tunnels.set(HOOK_KEY, { kind: 'hooks' });
    // l'adresse arrive en quelques secondes ; la synchro est aussi relancée quand elle change
    for (let i = 0; i < 60 && !this.baseUrl(); i++) await new Promise((r) => setTimeout(r, 500));
    if (this.baseUrl()) await this.sync(name);
    return this.info(name);
  }

  async disable(name) {
    const app = this.manager.get(name);
    const wh = app.webhook;
    if (wh && wh.hookId && wh.repo) await gh('DELETE', `/repos/${wh.repo}/hooks/${wh.hookId}`).catch((e) => log.warn(name, `Webhook GitHub non supprimé : ${e.message}`));
    delete app.webhook;
    this.manager.save();
    // plus aucune app en mise à jour instantanée : on ferme le tunnel
    if (!Object.values(this.manager.apps).some((a) => a.webhook && a.webhook.enabled)) await this.tunnels.remove(HOOK_KEY).catch(() => {});
    return { enabled: false };
  }

  info(name) {
    const app = this.manager.get(name);
    const wh = app.webhook || {};
    return {
      enabled: !!wh.enabled, github: !!wh.repo, repo: wh.repo || null, hookId: wh.hookId || null,
      url: wh.enabled ? this.hookUrl(name) : null, secret: wh.enabled && !wh.repo ? wh.secret : undefined,
      error: wh.error || null, lastDelivery: wh.lastDelivery || null,
      tunnel: this.tunnels.view(HOOK_KEY), available: this.tunnels.available(),
    };
  }

  /** Crée ou corrige le webhook GitHub de l'app pour qu'il pointe vers l'adresse actuelle du tunnel. */
  async sync(name) {
    const app = this.manager.apps[name];
    const wh = app && app.webhook;
    if (!wh || !wh.enabled || !wh.repo) return;
    const url = this.hookUrl(name);
    if (!url) return;
    const config = { url, content_type: 'json', secret: wh.secret, insecure_ssl: '0' };
    try {
      let hook = null;
      if (wh.hookId) {
        hook = await gh('PATCH', `/repos/${wh.repo}/hooks/${wh.hookId}`, { active: true, events: ['push'], config });
        if (hook && hook.notFound) hook = null;
      }
      if (!hook) hook = await gh('POST', `/repos/${wh.repo}/hooks`, { name: 'web', active: true, events: ['push'], config });
      wh.hookId = hook.id; wh.url = url; delete wh.error;
      log.info(name, `Webhook GitHub ${wh.repo} → ${url}`);
    } catch (e) {
      wh.error = e.message;
      log.warn(name, `Webhook GitHub : ${e.message}`);
    }
    this.manager.save();
  }
  async syncAll() { for (const n of Object.keys(this.manager.apps)) await this.sync(n); }

  // ---------- réception ----------
  handle(req, res) {
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const u = new URL(req.url, 'http://x');
    const m = u.pathname.match(/^\/hooks\/update\/([^/]+)\/?$/);
    if (req.method === 'GET' && u.pathname === '/') return reply(200, { droidnode: 'hooks' });
    if (!m || req.method !== 'POST') return reply(404, { error: 'introuvable' });
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 5e6) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      let name; try { name = decodeURIComponent(m[1]); } catch (_) { return reply(400, { error: 'nom invalide' }); }
      const app = this.manager.apps[name];
      const wh = app && app.webhook;
      if (!wh || !wh.enabled || !wh.secret) return reply(404, { error: 'introuvable' });
      if (!this.verify(req, u, raw, wh.secret)) {
        log.warn(name, `Webhook refusé (signature invalide) depuis ${req.headers['x-forwarded-for'] || req.socket.remoteAddress}`);
        return reply(401, { error: 'signature invalide' });
      }
      const event = req.headers['x-github-event'] || req.headers['x-gitlab-event'] || req.headers['x-gitea-event'] || 'push';
      let body = {}; try { body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch (_) { /* corps non JSON : déclenchement simple */ }
      wh.lastDelivery = { at: new Date().toISOString(), event };
      if (event === 'ping') { this.manager.save(); return reply(200, { ok: true, pong: true }); }
      // push sur une autre branche que celle de l'app : ignoré
      const ref = body.ref || null;
      if (ref && app.branch && ref !== `refs/heads/${app.branch}`) {
        wh.lastDelivery.ignored = `branche ${ref.replace('refs/heads/', '')}`;
        this.manager.save();
        return reply(202, { ok: true, ignored: wh.lastDelivery.ignored });
      }
      this.manager.save();
      log.info(name, `Webhook ${event}${ref ? ' ' + ref : ''} : mise à jour instantanée`);
      reply(202, { ok: true, updating: true });
      // le dépôt distant peut mettre un instant à exposer le nouveau commit : petit délai, puis mise à jour
      setTimeout(() => this.manager.update(name, { auto: true }).catch((e) => this.manager.sys(name, `Mise à jour (webhook) : ${e.message}`)), 1000);
      return undefined;
    });
  }

  verify(req, u, raw, secret) {
    const eq = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
    const sig = req.headers['x-hub-signature-256'] || (req.headers['x-gitea-signature'] ? 'sha256=' + req.headers['x-gitea-signature'] : null);
    if (sig) return eq(sig, 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex'));
    if (req.headers['x-gitlab-token']) return eq(req.headers['x-gitlab-token'], secret);
    if (u.searchParams.get('key')) return eq(u.searchParams.get('key'), secret);
    return false;
  }
}

module.exports = { Webhooks, githubRepo, HOOK_KEY };
