'use strict';

function createPredictionStore(options = {}) {
  const connectionString = options.connectionString === undefined ? process.env.DATABASE_URL : options.connectionString;
  const resetHistoryOnInitialize = process.env.COURTIQ_RESET_PREDICTION_HISTORY === '1';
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
          owner_token TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `).then(async () => {
        await pool.query('ALTER TABLE prediction_runs ADD COLUMN IF NOT EXISTS owner_token TEXT');
        await pool.query('CREATE INDEX IF NOT EXISTS prediction_runs_owner_created_idx ON prediction_runs (owner_token, created_at DESC)');
        if (resetHistoryOnInitialize) {
          await pool.query('TRUNCATE TABLE prediction_runs RESTART IDENTITY');
          console.log('[COURTIQ] Previous prediction history cleared for the 3.0 reset.');
        }
        return { configured: true, ready: true };
      }).catch(error => {
          schemaPromise = null;
          throw error;
        });
    }
    return schemaPromise;
  }

  return {
    configured: true,
    initialize,
    async save(payload, source = 'historical_parlay_analysis', ownerToken) {
      try {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(ownerToken || ''))) {
          return { saved: false, reason: 'client_session_required' };
        }
        await initialize();
        const result = await pool.query(
          'INSERT INTO prediction_runs (source, payload, owner_token) VALUES ($1, $2::jsonb, $3) RETURNING id, created_at',
          [String(source).slice(0, 80), JSON.stringify(payload), String(ownerToken).toLowerCase()]
        );
        const row = result.rows[0];
        return { saved: true, id: String(row.id), createdAt: row.created_at };
      } catch (error) {
        return { saved: false, reason: 'database_write_failed' };
      }
    },
    async list(ownerToken, limit = 30) {
      try {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(ownerToken || ''))) {
          return { available: false, reason: 'client_session_required', rows: [] };
        }
        await initialize();
        const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
        const result = await pool.query(
          'SELECT id, source, payload, created_at FROM prediction_runs WHERE owner_token = $1 ORDER BY created_at DESC, id DESC LIMIT $2',
          [String(ownerToken).toLowerCase(), safeLimit]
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
