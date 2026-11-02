// Serveur HTTP minimal, sans dépendance. Modifiez-le depuis l'onglet Terminal ou poussez votre code sur Git.
const http = require('http');

const port = Number(process.env.PORT) || 3000;
const started = new Date();
let visits = 0;

const page = () => `<!doctype html><html lang="fr"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Ça marche !</title>
<body style="font:16px system-ui;max-width:560px;margin:15vh auto;padding:0 20px;line-height:1.5">
<h1 style="letter-spacing:-.02em">Ça marche 🎉</h1>
<p>Ce serveur Node.js tourne sur votre téléphone, grâce à StackDroid.</p>
<p style="color:#777">Node ${process.version} · démarré le ${started.toLocaleString('fr-FR')} · ${visits} visite(s)</p>
<p>Modifiez <code>server.js</code>, puis redémarrez l'app.</p>
</body></html>`;

http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}'); }
  if (req.url === '/') visits++;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page());
}).listen(port, () => console.log(`Serveur prêt sur http://127.0.0.1:${port}`));
