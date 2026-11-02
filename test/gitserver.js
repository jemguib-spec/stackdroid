'use strict';
// Serveur Git HTTP local pour les tests (git http-backend en CGI), avec authentification Basic optionnelle.
// Le binaire git n'est utilisé QUE par les tests pour fabriquer les dépôts ; StackDroid utilise isomorphic-git.
const { execFileSync, spawn } = require('child_process');
const http = require('http');
const path = require('path');

const backend = path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');

/** Crée un dépôt nu servi depuis `root` à partir d'un dossier de travail `work` (déjà initialisé). */
function publish(root, name, work) {
  const bare = path.join(root, `${name}.git`);
  execFileSync('git', ['clone', '-q', '--bare', work, bare]);
  execFileSync('git', ['-C', bare, 'config', 'http.receivepack', 'true']);
  return bare;
}

function start(root, auth) {
  const server = http.createServer((req, res) => {
    if (auth) {
      const given = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
      if (given !== `${auth.user}:${auth.token}`) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }); return res.end(); }
    }
    const u = new URL(req.url, 'http://x');
    const cgi = spawn(backend, [], { env: { ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers['content-type'] || '', GIT_PROTOCOL: req.headers['git-protocol'] || '' } });
    req.pipe(cgi.stdin);
    let buf = Buffer.alloc(0); let headDone = false;
    cgi.stdout.on('data', (d) => {
      if (headDone) return res.write(d);
      buf = Buffer.concat([buf, d]); const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
      let status = 200; const headers = {};
      for (const l of buf.slice(0, i).toString().split('\r\n')) { const [k, ...v] = l.split(': '); if (k === 'Status') status = parseInt(v[0], 10); else headers[k] = v.join(': '); }
      res.writeHead(status, headers); res.write(buf.slice(i + 4)); headDone = true;
    });
    cgi.on('close', () => res.end());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const host = `127.0.0.1:${server.address().port}`;
    resolve({ host, url: (name) => `http://${host}/${name}.git`, close: () => server.close() });
  }));
}

module.exports = { start, publish };
