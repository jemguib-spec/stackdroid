'use strict';
// Webhooks GitHub : création par l'API, mise à jour quand l'adresse du tunnel change, recréation s'il a
// été supprimé sur GitHub, suppression. L'API GitHub est simulée par un serveur local.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-gh-'));
process.env.DROIDNODE_HOME = tmp;
fs.writeFileSync(path.join(tmp, 'credentials.json'), JSON.stringify({ accounts: { 'github.com': { token: 'ghp_test', username: 'moi', login: 'moi' } } }));

const calls = []; let nextId = 7; const hooks = new Map();
const gh = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const body = b ? JSON.parse(b) : null;
    calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
    const j = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(o === undefined ? '' : JSON.stringify(o)); };
    const m = req.url.match(/^\/repos\/moi\/projet\/hooks(?:\/(\d+))?$/);
    if (!m) return j(404, { message: 'Not Found' });
    if (req.method === 'POST') { const id = nextId++; hooks.set(id, body); return j(201, { id, ...body }); }
    const id = Number(m[1]);
    if (!hooks.has(id)) return j(404, { message: 'Not Found' });
    if (req.method === 'PATCH') { hooks.set(id, { ...hooks.get(id), ...body }); return j(200, { id, ...hooks.get(id) }); }
    if (req.method === 'DELETE') { hooks.delete(id); res.writeHead(204); return res.end(); }
    return j(405, {});
  });
});

(async () => {
  await new Promise((r) => gh.listen(0, '127.0.0.1', r));
  process.env.DROIDNODE_GITHUB_API = `http://127.0.0.1:${gh.address().port}`;
  const { Webhooks, githubRepo } = require('../src/webhooks');
  assert.strictEqual(githubRepo('https://github.com/moi/projet.git'), 'moi/projet');
  assert.strictEqual(githubRepo('https://gitlab.com/moi/projet.git'), null);

  let url = 'https://un.trycloudflare.com'; let onUrl;
  const tunnels = {
    conf: {}, available: () => true, url: () => url, view: () => ({ status: 'online', url }),
    onUrl: (fn) => { onUrl = fn; }, set: async (k) => { tunnels.conf[k] = { enabled: true }; }, remove: async (k) => { delete tunnels.conf[k]; },
  };
  const manager = {
    apps: { web: { name: 'web', repo: 'https://github.com/moi/projet.git', branch: 'main' } },
    get(n) { return this.apps[n]; }, save() {}, sys() {}, update: async () => ({}),
  };
  const w = new Webhooks(manager, tunnels);
  try {
    const info = await w.enable('web');
    assert.ok(info.enabled && info.github && info.hookId === 7 && info.secret === undefined, JSON.stringify(info));
    const created = calls.find((c) => c.method === 'POST');
    assert.strictEqual(created.auth, 'Bearer ghp_test');
    assert.deepStrictEqual(created.body.events, ['push']);
    assert.strictEqual(created.body.config.url, 'https://un.trycloudflare.com/hooks/update/web');
    assert.strictEqual(created.body.config.secret, manager.apps.web.webhook.secret);
    assert.ok(tunnels.conf.hooks, 'tunnel des webhooks ouvert');
    console.log('✔ webhook GitHub créé (push, secret, adresse du tunnel)');

    url = 'https://deux.trycloudflare.com';
    await onUrl('hooks', url);
    const patched = calls.filter((c) => c.method === 'PATCH').pop();
    assert.strictEqual(patched.url, '/repos/moi/projet/hooks/7');
    assert.strictEqual(hooks.get(7).config.url, 'https://deux.trycloudflare.com/hooks/update/web');
    console.log('✔ nouvelle adresse du tunnel : webhook mis à jour');

    hooks.delete(7); // supprimé à la main sur GitHub
    url = 'https://trois.trycloudflare.com';
    await onUrl('hooks', url);
    assert.strictEqual(manager.apps.web.webhook.hookId, 8);
    assert.strictEqual(hooks.get(8).config.url, 'https://trois.trycloudflare.com/hooks/update/web');
    console.log('✔ webhook supprimé sur GitHub : recréé');

    await w.disable('web');
    assert.ok(!hooks.has(8) && !manager.apps.web.webhook && !tunnels.conf.hooks);
    console.log('✔ désactivation : webhook supprimé, tunnel fermé');
  } finally {
    gh.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
