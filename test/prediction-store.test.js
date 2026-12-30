'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPredictionStore } = require('../lib/prediction-store');

test('prediction store reports disabled when DATABASE_URL is absent', async () => {
  const store = createPredictionStore({ connectionString: null });
  assert.equal(store.configured, false);
  assert.deepEqual(await store.health(), { configured: false, connected: false });
  assert.equal((await store.save({ legs: [] }, 'test', 'not-a-uuid')).saved, false);
  assert.deepEqual(await store.list(), { available: false, reason: 'database_not_configured', rows: [] });
});

test('prediction store creates schema once and saves and lists safely', async () => {
  const calls = [];
  class FakePool {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('INSERT INTO prediction_runs')) {
        return { rows: [{ id: '42', created_at: '2026-12-30T00:00:00.000Z' }] };
      }
      if (sql.includes('SELECT id, source, payload')) {
        return { rows: [{ id: '42', source: 'test', payload: { legCount: 2 }, created_at: '2026-12-30T00:00:00.000Z' }] };
      }
      return { rows: [] };
    }
    async end() {}
  }
  const store = createPredictionStore({ connectionString: 'postgres://test', PoolClass: FakePool });
  const ownerToken = '123e4567-e89b-42d3-a456-426614174000';
  const saved = await store.save({ legCount: 2 }, 'test', ownerToken);
  assert.equal(saved.saved, true);
  assert.equal(saved.id, '42');
  const listed = await store.list(ownerToken, 10);
  assert.equal(listed.available, true);
  assert.equal(listed.rows[0].payload.legCount, 2);
  assert.equal(calls.filter(call => call.sql.includes('CREATE TABLE')).length, 1);
  assert.equal(calls.some(call => call.sql.includes('owner_token = $1')), true);
  await store.close();
});
