const path = require('node:path');
const { timingSafeEqual } = require('node:crypto');
require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');

const app = express();
const port = Number(process.env.PORT || 3000);
const appUser = process.env.APP_USER || 'mandala';
const appPassword = process.env.APP_PASSWORD;
const isProduction = process.env.NODE_ENV === 'production';
if (isProduction && !appPassword) {
  throw new Error('APP_PASSWORD must be configured in production.');
}
if (isProduction && !process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL must be configured in production.');
}
const databaseStorageScope = isProduction ? (() => {
  const connectionUrl = new URL(process.env.DATABASE_URL);
  if (['localhost', '127.0.0.1', '::1'].includes(connectionUrl.hostname)) {
    return 'legacy';
  }
  const databaseName = connectionUrl.pathname.replace(/^\/+/, '');
  return `${connectionUrl.hostname}_${databaseName}`.replace(/[^a-zA-Z0-9_-]/g, '_');
})() : 'local_postgres';
const pool = isProduction
  ? new Pool({ connectionString: process.env.DATABASE_URL })
  : new Pool({
      host: process.env.LOCAL_PGHOST || process.env.PGHOST || '127.0.0.1',
      port: Number(process.env.LOCAL_PGPORT || process.env.PGPORT ||
        process.env.POSTGRES_PORT || 5432),
      database: process.env.POSTGRES_DB || process.env.PGDATABASE || 'mandala',
      user: process.env.POSTGRES_USER || process.env.PGUSER || 'mandala',
      password: process.env.POSTGRES_PASSWORD || process.env.PGPASSWORD
    });

app.disable('x-powered-by');

app.get('/healthz', async (_req, res, next) => {
  try {
    await pool.query('SELECT 1');
    res.sendStatus(200);
  } catch (error) {
    next(error);
  }
});

if (appPassword) {
  app.use((req, res, next) => {
    const authorization = req.get('authorization') || '';
    const match = authorization.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
    if (match) {
      const credentials = Buffer.from(match[1], 'base64').toString('utf8');
      const separator = credentials.indexOf(':');
      if (separator >= 0) {
        const username = Buffer.from(credentials.slice(0, separator));
        const password = Buffer.from(credentials.slice(separator + 1));
        const expectedUsername = Buffer.from(appUser);
        const expectedPassword = Buffer.from(appPassword);
        const validUsername = username.length === expectedUsername.length &&
          timingSafeEqual(username, expectedUsername);
        const validPassword = password.length === expectedPassword.length &&
          timingSafeEqual(password, expectedPassword);
        if (validUsername && validPassword) return next();
      }
    }

    res.set('WWW-Authenticate', 'Basic realm="Mandala", charset="UTF-8"');
    res.status(401).send('Autenticação necessária.');
  });
}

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
      activeDraft: draft.rows[0] ? draft.rows[0].payload : null,
      storageScope: databaseStorageScope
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
    reading.id.length > 200 ||
    (reading.consulente !== undefined && reading.consulente !== null &&
      typeof reading.consulente !== 'string')
  )) {
    return res.status(400).json({ error: 'Leitura inválida.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const reading of readings) {
      const updatedAt = Date.parse(reading.updatedAt || '');
      const incomingUpdatedAt = Number.isFinite(updatedAt) ? new Date(updatedAt) : new Date();
      const existing = await client.query(
        'SELECT updated_at FROM readings WHERE id = $1',
        [reading.id]
      );
      if (existing.rows.length > 0 &&
          new Date(existing.rows[0].updated_at) > incomingUpdatedAt) {
        continue;
      }
      await client.query(
        `INSERT INTO readings (
           id, consulente, data, hora, periodo_valido,
           comentarios_por_trigono, comentarios_por_filtro, payload, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9)
         ON CONFLICT (id) DO UPDATE
         SET consulente = EXCLUDED.consulente,
             data = EXCLUDED.data,
             hora = EXCLUDED.hora,
             periodo_valido = EXCLUDED.periodo_valido,
             comentarios_por_trigono = EXCLUDED.comentarios_por_trigono,
             comentarios_por_filtro = EXCLUDED.comentarios_por_filtro,
             payload = EXCLUDED.payload,
             updated_at = EXCLUDED.updated_at
         WHERE readings.updated_at IS NULL
            OR EXCLUDED.updated_at >= readings.updated_at`,
        [
          reading.id,
          reading.consulente || null,
          reading.data || null,
          reading.hora || null,
          reading.periodoValido || null,
          JSON.stringify(reading.comentariosPorTrigono || {}),
          JSON.stringify(reading.comentariosPorFiltro || {}),
          JSON.stringify(reading),
          Number.isFinite(updatedAt) ? new Date(updatedAt) : new Date()
        ]
      );
      await client.query(
        'DELETE FROM reading_houses WHERE reading_id = $1',
        [reading.id]
      );
      for (const house of reading.casas || []) {
        await client.query(
          `INSERT INTO reading_houses (
             reading_id, house_id, arcano_maior, arcano_menor,
             lenormand, numero_cigano, notas
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (reading_id, house_id) DO UPDATE
           SET arcano_maior = EXCLUDED.arcano_maior,
               arcano_menor = EXCLUDED.arcano_menor,
               lenormand = EXCLUDED.lenormand,
               numero_cigano = EXCLUDED.numero_cigano,
               notas = EXCLUDED.notas`,
          [
            reading.id,
            house.id,
            house.arcanoMaior || null,
            house.arcanoMenor || null,
            house.lenormand || null,
            house.numeroCigano || null,
            house.notas || null
          ]
        );
      }
    }

    if (activeDraft) {
      await client.query(
        `INSERT INTO app_state (key, payload)
         VALUES ('active_draft', $1::jsonb)
         ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
        [JSON.stringify(activeDraft)]
      );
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

app.delete('/api/readings/:id', async (req, res, next) => {
  const { id } = req.params;
  if (!id || id.length > 200) {
    return res.status(400).json({ error: 'Identificador de tiragem inválido.' });
  }
  try {
    const result = await pool.query('DELETE FROM readings WHERE id = $1', [id]);
    res.json({ status: result.rowCount > 0 ? 'deleted' : 'not_found' });
  } catch (error) {
    next(error);
  }
});

app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.set('Cache-Control', 'no-store');
  }
  next();
});

app.get(['/', '/index.html'], (_req, res) => {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0'
  });
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.use(express.static(path.join(__dirname), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
    }
  }
}));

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
      consulente TEXT,
      data TEXT,
      hora TEXT,
      periodo_valido TEXT,
      comentarios_por_trigono JSONB NOT NULL DEFAULT '{}'::jsonb,
      comentarios_por_filtro JSONB NOT NULL DEFAULT '{}'::jsonb,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query('ALTER TABLE readings ADD COLUMN IF NOT EXISTS consulente TEXT');
  await pool.query('ALTER TABLE readings ADD COLUMN IF NOT EXISTS data TEXT');
  await pool.query('ALTER TABLE readings ADD COLUMN IF NOT EXISTS hora TEXT');
  await pool.query('ALTER TABLE readings ADD COLUMN IF NOT EXISTS periodo_valido TEXT');
  await pool.query(`
    ALTER TABLE readings
      ADD COLUMN IF NOT EXISTS comentarios_por_trigono JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS comentarios_por_filtro JSONB NOT NULL DEFAULT '{}'::jsonb
  `);
  await pool.query(`
    UPDATE readings
    SET consulente = payload->>'consulente',
        data = payload->>'data',
        hora = payload->>'hora',
        periodo_valido = payload->>'periodoValido',
        comentarios_por_trigono = COALESCE(payload->'comentariosPorTrigono', '{}'::jsonb),
        comentarios_por_filtro = COALESCE(payload->'comentariosPorFiltro', '{}'::jsonb)
    WHERE consulente IS DISTINCT FROM payload->>'consulente'
       OR data IS DISTINCT FROM payload->>'data'
       OR hora IS DISTINCT FROM payload->>'hora'
       OR periodo_valido IS DISTINCT FROM payload->>'periodoValido'
       OR comentarios_por_trigono IS DISTINCT FROM COALESCE(payload->'comentariosPorTrigono', '{}'::jsonb)
       OR comentarios_por_filtro IS DISTINCT FROM COALESCE(payload->'comentariosPorFiltro', '{}'::jsonb)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reading_houses (
      reading_id TEXT NOT NULL REFERENCES readings(id) ON DELETE CASCADE,
      house_id INTEGER NOT NULL,
      arcano_maior TEXT,
      arcano_menor TEXT,
      lenormand TEXT,
      numero_cigano TEXT,
      notas TEXT,
      PRIMARY KEY (reading_id, house_id)
    )
  `);
  await pool.query(`
    INSERT INTO reading_houses (
      reading_id, house_id, arcano_maior, arcano_menor,
      lenormand, numero_cigano, notas
    )
    SELECT r.id,
           (house->>'id')::integer,
           house->>'arcanoMaior',
           house->>'arcanoMenor',
           house->>'lenormand',
           house->>'numeroCigano',
           house->>'notas'
    FROM readings AS r
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(r.payload->'casas') = 'array' THEN r.payload->'casas'
        ELSE '[]'::jsonb
      END
    ) AS house
    WHERE house->>'id' ~ '^-?[0-9]+$'
    ON CONFLICT (reading_id, house_id) DO UPDATE
    SET arcano_maior = EXCLUDED.arcano_maior,
        arcano_menor = EXCLUDED.arcano_menor,
        lenormand = EXCLUDED.lenormand,
        numero_cigano = EXCLUDED.numero_cigano,
        notas = EXCLUDED.notas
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
