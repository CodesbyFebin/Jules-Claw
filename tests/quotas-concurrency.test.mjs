import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { consumeQuota, consumeScopedQuotas, quotaScope } from '../lib/quotas.js';

test('real PostgreSQL-compatible engine enforces quota during simultaneous requests', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE request_quotas (
      operation text NOT NULL,
      scope text NOT NULL DEFAULT 'global',
      window_start timestamptz NOT NULL,
      used integer NOT NULL DEFAULT 0 CHECK (used >= 0),
      PRIMARY KEY(operation,scope,window_start)
    )`);
    const instant = new Date('2026-10-23T12:01:01Z');
    const results = await Promise.all(Array.from({ length: 64 }, () =>
      consumeQuota(db, 'verify_enqueue', 7, 3600, instant)));
    assert.equal(results.filter(result => result.allowed).length, 7);
    assert.equal(results.filter(result => !result.allowed).length, 57);
    const rows = await db.query('SELECT used FROM request_quotas WHERE operation=$1 AND scope=$2', ['verify_enqueue', 'global']);
    assert.equal(rows.rows[0].used, 7);

    // An independent operation cannot borrow or exhaust the other bucket.
    assert.equal((await consumeQuota(db, 'gateway_chat', 2, 3600, instant)).allowed, true);
    assert.equal((await consumeQuota(db, 'gateway_chat', 2, 3600, instant)).allowed, true);
    assert.equal((await consumeQuota(db, 'gateway_chat', 2, 3600, instant)).allowed, false);
    assert.equal((await consumeQuota(db, 'verify_enqueue', 7, 3600, instant)).allowed, false);

    // Scoped budgets: the tighter user budget stops at 5, the tenant budget
    // (7) leaves room for a second user of the same tenant.
    const tenantA = quotaScope('tenant', 'tenant-a');
    const scoped = await Promise.all(Array.from({ length: 40 }, () => consumeScopedQuotas(db, 'verify_scoped', [
      { scope: tenantA, limit: 7 },
      { scope: quotaScope('user', 'user-1'), limit: 5 },
    ], 3600, instant)));
    assert.equal(scoped.filter(result => result.allowed).length, 5);
    const secondUser = [
      { scope: tenantA, limit: 7 },
      { scope: quotaScope('user', 'user-2'), limit: 5 },
    ];
    assert.equal((await consumeScopedQuotas(db, 'verify_scoped', secondUser, 3600, instant)).allowed, true);
    assert.equal((await consumeScopedQuotas(db, 'verify_scoped', secondUser, 3600, instant)).allowed, true);
    assert.equal((await consumeScopedQuotas(db, 'verify_scoped', secondUser, 3600, instant)).allowed, false);
    // Another tenant is unaffected by tenant-a's exhaustion.
    assert.equal((await consumeScopedQuotas(db, 'verify_scoped', [
      { scope: quotaScope('tenant', 'tenant-b'), limit: 7 },
      { scope: quotaScope('user', 'user-3'), limit: 5 },
    ], 3600, instant)).allowed, true);
  } finally {
    await db.close();
  }
});

test('quota fails closed when the database errors', async () => {
  const unavailable = { query: async () => { throw new Error('database unavailable'); } };
  await assert.rejects(consumeQuota(unavailable, 'verify_enqueue', 10), /database unavailable/);
});
