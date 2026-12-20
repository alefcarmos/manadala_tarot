const path = require('node:path');
require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');

const app = express();
const port = Number(process.env.PORT || 3000);
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL })
  : new Pool();

app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));

app.get('/api/health', async (_req, res, next) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  } catch (error) {
    next(error);
  }
});

app.get('/api/state', async (_req, res, next) => {
  try {
    const readings = await pool.query(
      'SELECT payload FROM readings ORDER BY updated_at DESC'
    );
    const draft = await pool.query(
      "SELECT payload FROM app_state WHERE key = 'active_draft'"
    );

    res.json({
      readings: readings.rows.map(row => row.payload),
      activeDraft: draft.rows[0] ? draft.rows[0].payload : null
    });
  } catch (error) {
    next(error);
  }
});

app.put('/api/state', async (req, res, next) => {
  const { readings, activeDraft } = req.body || {};
  if (!Array.isArray(readings) || readings.length > 1000) {
    return res.status(400).json({ error: 'Leituras inválidas.' });
  }
  if (activeDraft !== null && activeDraft !== undefined &&
      (typeof activeDraft !== 'object' || Array.isArray(activeDraft))) {
    return res.status(400).json({ error: 'Rascunho inválido.' });
  }
  if (readings.some(reading =>
    !reading || typeof reading !== 'object' || Array.isArray(reading) ||
    typeof reading.id !== 'string' || reading.id.length === 0 ||
    reading.id.length > 200
  )) {
    return res.status(400).json({ error: 'Leitura inválida.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM readings');
    for (const reading of readings) {
      const updatedAt = Date.parse(reading.updatedAt || '');
      await client.query(
        'INSERT INTO readings (id, payload, updated_at) VALUES ($1, $2::jsonb, $3)',
        [
          reading.id,
          JSON.stringify(reading),
          Number.isFinite(updatedAt) ? new Date(updatedAt) : new Date()
        ]
      );
    }

    if (activeDraft) {
      await client.query(
        `INSERT INTO app_state (key, payload)
         VALUES ('active_draft', $1::jsonb)
         ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
        [JSON.stringify(activeDraft)]
      );
    } else {
      await client.query("DELETE FROM app_state WHERE key = 'active_draft'");
    }

    await client.query('COMMIT');
    res.json({ status: 'saved' });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
});

app.use(express.static(path.join(__dirname)));

app.use((error, _req, res, _next) => {
  console.error('API error:', error);
  if (res.headersSent) return;
  res.status(error.type === 'entity.parse.failed' ? 400 : 500).json({
    error: error.type === 'entity.parse.failed'
      ? 'JSON inválido.'
      : 'Erro interno do servidor.'
  });
});

async function start() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS readings (
      id TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  app.listen(port, '0.0.0.0', () => {
    console.log(`Mandala server listening on port ${port}`);
  });
}

start().catch(error => {
  console.error('Could not start the server:', error);
  process.exitCode = 1;
});

async function shutdown() {
  await pool.end();
  process.exit();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
