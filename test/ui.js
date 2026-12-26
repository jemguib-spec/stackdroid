'use strict';
// Interface : chaque écran s'ouvre sans erreur, un écran quitté n'écrit plus dans le suivant, la page
// sans token n'insiste pas. Nécessite Playwright (absent des dépendances) : sans lui, test sauté.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

let chromium; try { ({ chromium } = require('playwright')); } catch (_) { console.log('- interface : Playwright absent, test sauté'); process.exit(0); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'droidnode-ui-'));
const HOME = path.join(tmp, 'home'); fs.mkdirSync(HOME);
const PORT = 18720; const TOKEN = 'ui'; const URL0 = `http://127.0.0.1:${PORT}/`;
fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: PORT, token: TOKEN }));
const api = async (method, p, body) => { const r = await fetch(URL0 + p.slice(1), { method, headers: { Authorization: `Bearer ${TOKEN}` }, body: body && JSON.stringify(body) }); const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const d = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { ...process.env, DROIDNODE_HOME: HOME }, stdio: 'ignore' });
  let br;
  try {
    for (let i = 0; i < 100; i++) { try { await api('GET', '/api/info'); break; } catch (_) { await sleep(100); } }
    try { br = await chromium.launch(); } catch (_) { console.log('- interface : navigateur absent, test sauté'); return; }
    const errs = [];
    const open = async (token, init) => {
      const ctx = await br.newContext({ viewport: { width: 390, height: 844 } }); if (init) await ctx.addInitScript(init);
      const p = await ctx.newPage(); p.on('pageerror', (e) => errs.push(e.message)); p.on('dialog', (x) => x.accept()); p.setDefaultTimeout(8000);
      await p.goto(URL0 + (token ? `#token=${token}` : '')); await p.waitForTimeout(500); return p;
    };

    // ---------- token ----------
    let calls = 0;
    let p = await open('');
    p.on('request', (r) => { if (r.url().includes('/api/')) calls++; });
    assert.ok(await p.isVisible('#login')); await p.waitForTimeout(4000);
    assert.strictEqual(calls, 0, 'page sans token : aucune requête');
    await p.fill('#tokIn', 'faux'); await p.click('#tokBtn'); await p.waitForTimeout(4000);
    assert.ok(calls < 8, `mauvais token : on n'insiste pas (${calls} requêtes)`); assert.ok(await p.isVisible('#login'));
    await p.fill('#tokIn', `${URL0}#token=${TOKEN}`); await p.click('#tokBtn'); await p.waitForSelector('.empty h2');
    assert.ok(!(await p.isVisible('#login')));
    console.log('✔ token : page muette tant qu\'il manque, mauvais token signalé, lien complet accepté');

    // ---------- accueil vide puis apps ----------
    await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    assert.strictEqual(await p.locator('#apps .kind .tpl').count(), 3);
    const dir = path.join(tmp, 'site'); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"site","scripts":{"start":"node s.js"}}');
    fs.writeFileSync(path.join(dir, 's.js'), "require('http').createServer((q,r)=>{r.setHeader('content-type','text/html');r.end('<title>Mon site</title>ok')}).listen(process.env.PORT,()=>console.log('prêt'))");
    await api('POST', '/api/apps', { name: 'site', dir, port: 18721, start: true });
    await p.waitForSelector('.item[data-n=site] a.btn', { timeout: 20000 });
    assert.match(await p.textContent('.item[data-n=site] .sub'), /en ligne/);
    // une ligne inchangée n'est pas recréée à chaque rafraîchissement (appuis perdus sinon)
    await p.evaluate(() => { document.querySelector('.item[data-n=site]').marque = 1; return refresh(); });
    assert.ok(await p.evaluate(() => document.querySelector('.item[data-n=site]').marque === 1));
    console.log('✔ liste : état en clair, bouton Ouvrir, lignes stables');
    // avancement : le pourcentage bouge sur place, à côté de la barre
    let pct = 41; const busyApp = async (r) => { const x = await (await r.fetch()).json(); Object.assign(x.find((a) => a.name === 'site'), { busy: 'téléchargement de l’image', progress: pct }); await r.fulfill({ json: x }); };
    await p.route(/\/api\/apps$/, busyApp); await p.evaluate(() => refresh()); await p.waitForSelector('.item[data-n=site] .pctb');
    assert.strictEqual(await p.textContent('.item[data-n=site] .pctb b'), '41 %'); await p.evaluate(() => { document.querySelector('.item[data-n=site]').marque = 2; });
    pct = 42; await p.evaluate(() => refresh()); assert.strictEqual(await p.textContent('.item[data-n=site] .pctb b'), '42 %');
    assert.strictEqual(await p.evaluate(() => { const x = document.querySelector('.item[data-n=site]'); return x.marque + x.querySelector('.prog i').style.width; }), '242%');
    await p.unroute(/\/api\/apps$/, busyApp); await p.evaluate(() => refresh()); await p.waitForSelector('.item[data-n=site] .pctb', { state: 'detached' });
    console.log('✔ avancement : barre et pourcentage mis à jour sans redessiner la ligne');

    // ---------- fiche d'app : tous les onglets ----------
    await p.click('.item[data-n=site] .title');
    for (const t of ['files', 'settings', 'more', 'logs']) { await p.click(`.tabs [data-t=${t}]`); await p.waitForTimeout(150); }
    for (const t of ['git', 'act', 'tasks', 'term']) {
      await p.click('.tabs [data-t=more]'); await p.click(`#pane .rowb[data-t=${t}]`); await p.waitForTimeout(400);
      assert.ok((await p.textContent('#pane')).length > 40, `onglet ${t}`); await p.click('.backrow');
    }
    await p.click('.tabs [data-t=settings]');
    for (const a of ['env', 'adv', 'wifi', 'net', 'sec', 'db', 'pow', 'dbg']) await p.click(`[data-acc=${a}] > summary`);
    await p.fill('[name=env]', 'A=1\nB=deux'); await p.fill('[name=healthPath]', '/');
    await p.click('#fSet button.primary'); await p.waitForTimeout(500);
    const conf = await api('GET', '/api/apps/site');
    assert.deepStrictEqual(conf.env, { A: '1', B: 'deux' }); assert.strictEqual(conf.healthPath, '/'); assert.strictEqual(conf.port, 18721); assert.strictEqual(conf.autorestart, true);
    await p.click('#aDots'); assert.ok(await p.isVisible('#aRestart')); await p.click('#dlgX'); await p.waitForTimeout(300);
    console.log('✔ fiche d\'app : tous les onglets et sections, réglages enregistrés');

    // ---------- partage ----------
    await p.click('[data-v=share]');
    await p.click('.shr[data-n=site] [data-w]'); await p.waitForSelector('.shr[data-n=site] [data-w].on');
    assert.strictEqual((await api('GET', '/api/network')).shares.filter((x) => x.app === 'site' && x.enabled).length, 1);
    await p.click('.shr[data-n=site] [data-w]'); await p.waitForSelector('.shr[data-n=site] [data-w]:not(.on)');
    assert.strictEqual((await api('GET', '/api/network')).shares.filter((x) => x.enabled).length, 0);
    await p.click('.shr[data-n=site] [data-i]'); assert.ok(await p.isVisible('#appTun'), 'Internet : le mot de passe est proposé avant'); await p.click('#dlgX'); await p.waitForTimeout(300);
    console.log('✔ partage : Wi-Fi en un geste, Internet avec mot de passe proposé');

    // ---------- toutes les entrées des pages ----------
    for (const [v, list] of [['share', ['net', 'internet', 'proxy', 'status', 'devices']], ['settings', ['update', 'backups', 'alerts', 'git', 'ai', 'power', 'containers', 'stacks', 'db', 'langs', 'journal', 'news', 'welcome', 'system']]]) {
      await p.click(`[data-v=${v}]`); await p.click('.adv > summary:visible');
      for (const g of list) {
        await p.click(`.rowb[data-go=${g}]`); await p.waitForSelector('#dlg[open]'); await p.waitForFunction(() => document.querySelector('#dlgB').textContent.trim().length > 20, null, { timeout: 15000 });
        assert.ok((await p.textContent('#dlgB')).trim().length > 20, `écran ${g}`); assert.ok(!/undefined|\[object|NaN/.test(await p.textContent('#dlgB')), `écran ${g} : valeur manquante`);
        await p.click('#dlgX'); await p.waitForTimeout(220);
      }
    }
    await p.click('[data-v=apps]'); await p.click('#btnAdd'); assert.strictEqual(await p.locator('#dlgB .kind .tpl').count(), 3);
    await p.click('#dlgB [data-k=app]'); await p.waitForSelector('.srcs');
    for (const s of ['zip', 'dir', 'tpl', 'npm', 'url']) await p.click(`.srcs [data-s=${s}]`);
    await p.click('#dlgX'); await p.waitForTimeout(300);
    console.log('✔ toutes les entrées de Partage, Réglages et Ajouter s\'ouvrent');

    // ---------- affichage : chemins longs, tablette et téléphone ----------
    const json = (o) => (r) => r.fulfill({ json: o });
    await p.route('**/api/git/probe', json({ branches: ['main', 'dev'], defaultBranch: 'main' }));
    await p.route('**/api/containers/git-scan', json({ commit: '7b2e5bc1234', branch: 'main', dockerfiles: [], composes: ['deploy/compose.ai.yaml', 'deploy/compose.contact.yaml'] }));
    for (const [width, height] of [[1174, 751], [800, 1180], [390, 844], [340, 700]]) {
      await p.setViewportSize({ width, height });
      await p.evaluate(() => openAddContainer(null, { mode: 'git' })); await p.fill('#fCt [name=repo]', 'https://github.com/moi/projet.git'); await p.waitForSelector('#ctFiles .tpl');
      const m = await p.evaluate(() => {
        const box = (s) => document.querySelector(s).getBoundingClientRect(); const tpl = [...document.querySelectorAll('#ctFiles .tpl')];
        const text = document.createRange(); text.selectNodeContents([...document.querySelector('#ctScan').childNodes].find((n) => n.nodeType === 3 && n.textContent.trim())); const t = text.getClientRects()[0]; const c = box('#ctScan svg');
        return { over: tpl.some((x) => x.scrollWidth > x.clientWidth), free: box('#ctFiles').right - Math.max(...tpl.map((x) => x.getBoundingClientRect().right)), gap: box('#ctFiles').top - box('#ctScan').bottom, check: Math.abs((t.top + t.bottom - c.top - c.bottom) / 2) };
      });
      assert.ok(!m.over, `${width} px : un nom de fichier déborde de sa carte`); assert.ok(m.free < 2, `${width} px : cartes sur toute la largeur`);
      assert.ok(m.gap >= 8, `${width} px : texte collé aux cartes`); assert.ok(m.check < 2.5, `${width} px : coche alignée avec le texte (${m.check})`);
      await p.click('#dlgX'); await p.waitForTimeout(300);
    }
    await p.setViewportSize({ width: 390, height: 844 });
    console.log('✔ affichage : cartes de fichiers sans débordement, tablette et téléphone');

    // ---------- écran quitté pendant son chargement ----------
    await p.route('**/api/alerts', async (r) => { await sleep(700); await r.continue(); });
    await p.evaluate(() => { openAlerts(); setTimeout(openJournal, 100); }); await p.waitForTimeout(1300);
    assert.strictEqual(await p.textContent('#dlgT'), 'Journal du démon'); assert.ok(await p.isVisible('#jl'), 'le journal n\'est pas écrasé par les alertes'); await p.click('#dlgX');
    // bouton retour d'Android
    await p.waitForTimeout(300); await p.click('[data-v=settings]');
    assert.strictEqual(await p.evaluate(() => window.dnBack()), true); assert.ok(await p.isVisible('#pgApps')); assert.strictEqual(await p.evaluate(() => window.dnBack()), false);
    console.log('✔ écran quitté : n\'écrase pas le suivant ; bouton retour');

    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'pas de défilement horizontal');
    assert.deepStrictEqual(errs, []);
    console.log('\nInterface : tous les tests passent.');
  } catch (e) { console.error('✖', e.stack || e.message); process.exitCode = 1; } finally {
    if (br) await br.close(); await new Promise((r) => { d.once('exit', r); d.kill('SIGTERM'); });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
