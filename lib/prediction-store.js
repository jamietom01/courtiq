'use strict';

function createPredictionStore(options = {}) {
  const connectionString = options.connectionString === undefined ? process.env.DATABASE_URL : options.connectionString;
  if (!connectionString) {
    return {
      configured: false,
      async initialize() { return { configured: false, ready: false }; },
      async save() { return { saved: false, reason: 'database_not_configured' }; },
      async list() { return { available: false, reason: 'database_not_configured', rows: [] }; },
      async health() { return { configured: false, connected: false }; },
      async close() {}
    };
  }

  const Pool = options.PoolClass || require('pg').Pool;
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    ssl: process.env.DATABASE_SSL === 'disable' ? false : { rejectUnauthorized: false }
  });
  let schemaPromise;

  async function initialize() {
    if (!schemaPromise) {
      schemaPromise = pool.query(`
        CREATE TABLE IF NOT EXISTS prediction_runs (
          id BIGSERIAL PRIMARY KEY,
          source TEXT NOT NULL,
          payload JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `).then(() => ({ configured: true, ready: true }))
        .catch(error => {
          schemaPromise = null;
          throw error;
        });
    }
    return schemaPromise;
  }

  return {
    configured: true,
    initialize,
    async save(payload, source = 'historical_parlay_analysis') {
      try {
        await initialize();
        const result = await pool.query(
          'INSERT INTO prediction_runs (source, payload) VALUES ($1, $2::jsonb) RETURNING id, created_at',
          [String(source).slice(0, 80), JSON.stringify(payload)]
        );
        const row = result.rows[0];
        return { saved: true, id: String(row.id), createdAt: row.created_at };
      } catch (error) {
        return { saved: false, reason: 'database_write_failed' };
      }
    },
    async list(limit = 30) {
      try {
        await initialize();
        const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
        const result = await pool.query(
          'SELECT id, source, payload, created_at FROM prediction_runs ORDER BY created_at DESC, id DESC LIMIT $1',
          [safeLimit]
        );
        return {
          available: true,
          rows: result.rows.map(row => ({
            id: String(row.id),
            source: row.source,
            payload: row.payload,
            createdAt: row.created_at
          }))
        };
      } catch (error) {
        return { available: false, reason: 'database_read_failed', rows: [] };
      }
    },
    async health() {
      try {
        await initialize();
        await pool.query('SELECT 1');
        return { configured: true, connected: true };
      } catch (error) {
        return { configured: true, connected: false };
      }
    },
    async close() { await pool.end(); }
  };
}

module.exports = { createPredictionStore, predictionStore: createPredictionStore() };
