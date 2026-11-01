// API REST avec Express. Les notes sont gardées en mémoire (voir le modèle « API + PostgreSQL » pour une vraie base).
const express = require('express');

const app = express();
app.use(express.json());

let nextId = 1;
const notes = [{ id: nextId++, text: 'Bienvenue sur votre API !', at: new Date().toISOString() }];

app.get('/', (req, res) => res.json({ api: 'mon-api', routes: ['GET /api/notes', 'POST /api/notes {text}', 'DELETE /api/notes/:id', 'GET /health'] }));
app.get('/health', (req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));
app.get('/api/notes', (req, res) => res.json(notes));
app.post('/api/notes', (req, res) => {
  const text = String((req.body && req.body.text) || '').trim();
  if (!text) return res.status(400).json({ error: 'Le champ « text » est obligatoire' });
  const note = { id: nextId++, text, at: new Date().toISOString() };
  notes.push(note);
  return res.status(201).json(note);
});
app.delete('/api/notes/:id', (req, res) => {
  const i = notes.findIndex((n) => n.id === Number(req.params.id));
  if (i < 0) return res.status(404).json({ error: 'Note introuvable' });
  notes.splice(i, 1);
  return res.status(204).end();
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => console.log(`API prête sur http://127.0.0.1:${port}`));
