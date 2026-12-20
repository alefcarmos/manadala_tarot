require('dotenv').config();
const { Pool } = require('pg');

const sourceConnectionString = process.env.DATABASE_URL;
if (!sourceConnectionString) {
  throw new Error('DATABASE_URL must point to the Neon database.');
}

const sourceHost = new URL(sourceConnectionString).hostname;
if (['localhost', '127.0.0.1', '::1'].includes(sourceHost)) {
  throw new Error('DATABASE_URL must point to Neon, not the local database.');
}

const localHost = process.env.LOCAL_PGHOST || '127.0.0.1';
if (!['localhost', '127.0.0.1', '::1'].includes(localHost)) {
  throw new Error('LOCAL_PGHOST must be a loopback address.');
}

for (const name of ['POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD']) {
  if (!process.env[name]) {
    throw new Error(`${name} must be configured for the local PostgreSQL database.`);
  }
}

const intervalMs = Number(process.env.LOCAL_SYNC_INTERVAL_MS || 5 * 60 * 1000);
if (!Number.isSafeInteger(intervalMs) || intervalMs < 60 * 1000) {
  throw new Error('LOCAL_SYNC_INTERVAL_MS must be at least 60000 milliseconds.');
}

const sourcePool = new Pool({
  connectionString: sourceConnectionString,
  max: 2
});
const localPool = new Pool({
  host: localHost,
  port: Number(process.env.LOCAL_PGPORT || process.env.POSTGRES_PORT || 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
  max: 2
});

async function ensureLocalSchema() {
  await localPool.query(`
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
  await localPool.query('ALTER TABLE readings ADD COLUMN IF NOT EXISTS consulente TEXT');
  await localPool.query('ALTER TABLE readings ADD COLUMN IF NOT EXISTS data TEXT');
  await localPool.query('ALTER TABLE readings ADD COLUMN IF NOT EXISTS hora TEXT');
  await localPool.query('ALTER TABLE readings ADD COLUMN IF NOT EXISTS periodo_valido TEXT');
  await localPool.query(`
    ALTER TABLE readings
      ADD COLUMN IF NOT EXISTS comentarios_por_trigono JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS comentarios_por_filtro JSONB NOT NULL DEFAULT '{}'::jsonb
  `);
  await localPool.query(`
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
  await localPool.query(`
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
  await localPool.query(`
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
  await localPool.query(`
    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function ensureNeonRetentionSchema() {
  await sourcePool.query(`
    CREATE TABLE IF NOT EXISTS local_sync_retention (
      reading_id TEXT PRIMARY KEY,
      source_updated_at TIMESTAMPTZ NOT NULL,
      synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function readNeonSnapshot() {
  const client = await sourcePool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const readings = await client.query(`
      SELECT id, consulente, data, hora, periodo_valido,
             comentarios_por_trigono, comentarios_por_filtro, payload, updated_at
      FROM readings
    `);
    const houses = await client.query(`
      SELECT reading_id, house_id, arcano_maior, arcano_menor,
             lenormand, numero_cigano, notas
      FROM reading_houses
    `);
    const states = await client.query(`
      SELECT key, payload, updated_at
      FROM app_state
    `);
    await client.query('COMMIT');
    return {
      readings: readings.rows,
      houses: houses.rows,
      states: states.rows
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function applySnapshot(snapshot) {
  const client = await localPool.connect();
  try {
    await client.query('BEGIN');
    if (snapshot.readings.length > 0) {
      await client.query(`
        INSERT INTO readings (
          id, consulente, data, hora, periodo_valido,
          comentarios_por_trigono, comentarios_por_filtro, payload, updated_at
        )
        SELECT id, consulente, data, hora, periodo_valido,
               comentarios_por_trigono, comentarios_por_filtro, payload, updated_at
        FROM jsonb_to_recordset($1::jsonb) AS source(
          id TEXT,
          consulente TEXT,
          data TEXT,
          hora TEXT,
          periodo_valido TEXT,
          comentarios_por_trigono JSONB,
          comentarios_por_filtro JSONB,
          payload JSONB,
          updated_at TIMESTAMPTZ
        )
        ON CONFLICT (id) DO UPDATE
        SET consulente = EXCLUDED.consulente,
            data = EXCLUDED.data,
            hora = EXCLUDED.hora,
            periodo_valido = EXCLUDED.periodo_valido,
            comentarios_por_trigono = EXCLUDED.comentarios_por_trigono,
            comentarios_por_filtro = EXCLUDED.comentarios_por_filtro,
            payload = EXCLUDED.payload,
            updated_at = EXCLUDED.updated_at
      `, [JSON.stringify(snapshot.readings)]);
    }

    if (snapshot.houses.length > 0) {
      await client.query(`
        INSERT INTO reading_houses (
          reading_id, house_id, arcano_maior, arcano_menor,
          lenormand, numero_cigano, notas
        )
        SELECT reading_id, house_id, arcano_maior, arcano_menor,
               lenormand, numero_cigano, notas
        FROM jsonb_to_recordset($1::jsonb) AS source(
          reading_id TEXT,
          house_id INTEGER,
          arcano_maior TEXT,
          arcano_menor TEXT,
          lenormand TEXT,
          numero_cigano TEXT,
          notas TEXT
        )
        ON CONFLICT (reading_id, house_id) DO UPDATE
        SET arcano_maior = EXCLUDED.arcano_maior,
            arcano_menor = EXCLUDED.arcano_menor,
            lenormand = EXCLUDED.lenormand,
            numero_cigano = EXCLUDED.numero_cigano,
            notas = EXCLUDED.notas
      `, [JSON.stringify(snapshot.houses)]);
    }

    if (snapshot.states.length > 0) {
      await client.query(`
        INSERT INTO app_state (key, payload, updated_at)
        SELECT key, payload, updated_at
        FROM jsonb_to_recordset($1::jsonb) AS source(
          key TEXT,
          payload JSONB,
          updated_at TIMESTAMPTZ
        )
        ON CONFLICT (key) DO UPDATE
        SET payload = EXCLUDED.payload,
            updated_at = EXCLUDED.updated_at
      `, [JSON.stringify(snapshot.states)]);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function markSyncedVersions(snapshot) {
  if (snapshot.readings.length === 0) return 0;

  const result = await sourcePool.query(`
    INSERT INTO local_sync_retention (reading_id, source_updated_at, synced_at)
    SELECT synced.id, synced.updated_at, NOW()
    FROM jsonb_to_recordset($1::jsonb) AS synced(
      id TEXT,
      updated_at TIMESTAMPTZ
    )
    JOIN readings AS source ON source.id = synced.id
      AND source.updated_at = synced.updated_at
    ON CONFLICT (reading_id) DO UPDATE
    SET source_updated_at = EXCLUDED.source_updated_at,
        synced_at = EXCLUDED.synced_at
    WHERE local_sync_retention.source_updated_at
      IS DISTINCT FROM EXCLUDED.source_updated_at
  `, [JSON.stringify(snapshot.readings)]);
  return result.rowCount;
}

async function deleteExpiredNeonReadings() {
  const client = await sourcePool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    await client.query(`
      DELETE FROM reading_houses AS house
      USING readings AS reading
      JOIN local_sync_retention AS retention
        ON retention.reading_id = reading.id
       AND retention.source_updated_at = reading.updated_at
      WHERE house.reading_id = reading.id
        AND retention.synced_at <= NOW() - INTERVAL '30 days'
    `);
    const deleted = await client.query(`
      DELETE FROM readings AS reading
      USING local_sync_retention AS retention
      WHERE retention.reading_id = reading.id
        AND retention.source_updated_at = reading.updated_at
        AND retention.synced_at <= NOW() - INTERVAL '30 days'
    `);
    await client.query(`
      DELETE FROM local_sync_retention AS retention
      WHERE NOT EXISTS (
        SELECT 1 FROM readings AS reading WHERE reading.id = retention.reading_id
      )
    `);
    await client.query('COMMIT');
    return deleted.rowCount;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

let syncing = false;
let stopping = false;

async function syncOnce() {
  if (syncing || stopping) return;
  syncing = true;
  try {
    const snapshot = await readNeonSnapshot();
    await applySnapshot(snapshot);
    const newlySyncedVersions = await markSyncedVersions(snapshot);
    const deletedReadings = await deleteExpiredNeonReadings();
    console.log(
      `[${new Date().toISOString()}] Synced ${snapshot.readings.length} readings, ` +
      `${snapshot.houses.length} houses, and ${snapshot.states.length} state records; ` +
      `marked ${newlySyncedVersions} reading versions as locally synced and deleted ` +
      `${deletedReadings} Neon readings past the 30-day retention period.`
    );
    return true;
  } catch (error) {
    console.error(`[${new Date().toISOString()}] Sync failed:`, error.message);
    return false;
  } finally {
    syncing = false;
  }
}

async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await Promise.all([sourcePool.end(), localPool.end()]);
  console.log('Neon-to-local sync stopped.');
}

let timer;

async function start() {
  await ensureLocalSchema();
  await ensureNeonRetentionSchema();
  console.log(`Starting Neon-to-local sync every ${intervalMs / 1000} seconds.`);
  timer = setInterval(syncOnce, intervalMs);
  await syncOnce();
}

async function runOnce() {
  await ensureLocalSchema();
  await ensureNeonRetentionSchema();
  const succeeded = await syncOnce();
  await stop();
  if (!succeeded) process.exitCode = 1;
}

process.on('SIGINT', () => stop().catch(error => {
  console.error('Could not stop sync worker:', error.message);
  process.exitCode = 1;
}));
process.on('SIGTERM', () => stop().catch(error => {
  console.error('Could not stop sync worker:', error.message);
  process.exitCode = 1;
}));

const run = process.argv.includes('--once') ? runOnce : start;
run().catch(async error => {
  console.error('Could not start Neon-to-local sync:', error.message);
  await Promise.all([sourcePool.end(), localPool.end()]);
  process.exitCode = 1;
});
