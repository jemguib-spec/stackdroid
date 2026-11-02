// API Express + PostgreSQL. StackDroid crée la base de l'app et fournit DATABASE_URL automatiquement.
const express = require('express');
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const app = express();
app.use(express.json());

async function migrate() {
  await pool.query(`CREATE TABLE IF NOT EXISTS notes (
    id SERIAL PRIMARY KEY, text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
}

app.get('/', (req, res) => res.json({ api: 'mon-api-pg', routes: ['GET /api/notes', 'POST /api/notes {text}', 'DELETE /api/notes/:id', 'GET /health'] }));
app.get('/health', async (req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true, database: 'ok' }); } catch (e) { res.status(503).json({ ok: false, error: e.message }); }
});
app.get('/api/notes', async (req, res, next) => {
  try { res.json((await pool.query('SELECT * FROM notes ORDER BY id DESC LIMIT 100')).rows); } catch (e) { next(e); }
});
app.post('/api/notes', async (req, res, next) => {
  const text = String((req.body && req.body.text) || '').trim();
  if (!text) return res.status(400).json({ error: 'Le champ « text » est obligatoire' });
  try { return res.status(201).json((await pool.query('INSERT INTO notes (text) VALUES ($1) RETURNING *', [text])).rows[0]); } catch (e) { return next(e); }
});
app.delete('/api/notes/:id', async (req, res, next) => {
  try {
    const r = await pool.query('DELETE FROM notes WHERE id = $1', [Number(req.params.id)]);
    res.status(r.rowCount ? 204 : 404).end();
  } catch (e) { next(e); }
});
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: err.message }); }); // eslint-disable-line no-unused-vars

const port = Number(process.env.PORT) || 3000;
migrate()
  .then(() => app.listen(port, () => console.log(`API + PostgreSQL prête sur http://127.0.0.1:${port}`)))
  .catch((e) => { console.error('Base de données injoignable :', e.message); process.exit(1); });
