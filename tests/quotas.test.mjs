import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeQuota, consumeScopedQuotas, quotaScope } from '../lib/quotas.js';

test('quota uses atomic SQL and fixed window buckets keyed by scope', async () => {
  const calls = [];
  const pool = { query: async (sql, args) => {
    calls.push({ sql, args });
    return { rowCount: calls.length < 3 ? 1 : 0, rows: calls.length < 3 ? [{ used: calls.length }] : [] };
  } };
  const now = new Date('2026-10-23T10:14:42Z');
  assert.equal((await consumeQuota(pool, 'verify_enqueue', 2, 3600, now, 'tenant:abc')).allowed, true);
  assert.equal((await consumeQuota(pool, 'verify_enqueue', 2, 3600, now, 'tenant:abc')).used, 2);
  assert.equal((await consumeQuota(pool, 'verify_enqueue', 2, 3600, now, 'tenant:abc')).allowed, false);
  assert.equal(calls[0].args[1], 'tenant:abc');
  assert.equal(calls[0].args[2].toISOString(), '2026-10-23T10:00:00.000Z');
  assert.match(calls[0].sql, /ON CONFLICT\(operation,scope,window_start\)/);
});

test('quota scope separates tenants, users and providers', () => {
  const a = quotaScope('tenant', '00000000-0000-4000-8000-000000000001');
  const b = quotaScope('tenant', '00000000-0000-4000-8000-000000000002');
  const user = quotaScope('user', '00000000-0000-4000-8000-000000000001');
  assert.notEqual(a, b);
  assert.notEqual(a, user);
  assert.equal(a, quotaScope('tenant', '00000000-0000-4000-8000-000000000001'));
  assert.equal(a.startsWith('tenant:'), true);
  assert.equal(a.includes('00000000'), false);
  assert.equal(quotaScope('global'), 'global');
  assert.throws(() => quotaScope('team', 'x'), /scope kind/);
  assert.throws(() => quotaScope('tenant', ''), /identifier/);
});

test('scoped budgets are charged together in one atomic statement', async () => {
  const calls = [];
  const pool = { query: async (sql, args) => {
    calls.push({ sql, args });
    return { rows: [{ consumed: 3, requested: 3, blocked: false }] };
  } };
  const now = new Date('2026-10-23T10:14:42Z');
  const result = await consumeScopedQuotas(pool, 'verify_enqueue', [
    { scope: quotaScope('tenant', 'tenant-a'), limit: 30 },
    { scope: quotaScope('user', 'user-1'), limit: 10 },
    { scope: quotaScope('provider', 'github'), limit: 60 },
  ], 3600, now);
  assert.equal(result.allowed, true);
  assert.equal(calls.length, 1);
  const limits = JSON.parse(calls[0].args[1]);
  assert.equal(Object.keys(limits).length, 3);
  assert.deepEqual(Object.values(limits), [30, 10, 60]);
  assert.equal(calls[0].args[2].toISOString(), '2026-10-23T10:00:00.000Z');
  assert.match(calls[0].sql, /jsonb_each_text\(\$2::jsonb\)/);
  assert.match(calls[0].sql, /ON CONFLICT \(operation, scope, window_start\) DO UPDATE/);

  const blocked = await consumeScopedQuotas({ query: async () => ({ rows: [{ consumed: 0, requested: 3, blocked: true }] }) },
    'verify_enqueue', [{ scope: 'tenant:a', limit: 1 }]);
  assert.equal(blocked.allowed, false);
  const partial = await consumeScopedQuotas({ query: async () => ({ rows: [{ consumed: 1, requested: 2, blocked: false }] }) },
    'verify_enqueue', [{ scope: 'tenant:a', limit: 1 }, { scope: 'tenant:b', limit: 1 }]);
  assert.equal(partial.allowed, false);
});

test('rejects unbounded quota operation, limits, scope and duplicate scopes', async () => {
  const pool = { query: async () => { throw new Error('should not query'); } };
  await assert.rejects(consumeQuota(pool, 'a/b', 1));
  await assert.rejects(consumeQuota(pool, 'a', 0));
  await assert.rejects(consumeQuota(pool, 'a', 1, 1));
  await assert.rejects(consumeQuota(pool, 'a', 1, 3600, new Date(), 'Bad Scope!'));
  await assert.rejects(consumeScopedQuotas(pool, 'a', []));
  await assert.rejects(consumeScopedQuotas(pool, 'a', [{ scope: 'tenant:a', limit: 1 }, { scope: 'tenant:a', limit: 2 }]), /Duplicate/);
});
