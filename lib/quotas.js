import { createHash } from 'node:crypto';

// Atomic, shared PostgreSQL budget. Fails closed when storage is unavailable.
// A budget is always scoped: one global operation bucket shared by every
// caller is not a budget. Scopes are hashed so identifiers never enter the
// quota table.

const OPERATION = /^[a-z][a-z0-9_-]{0,63}$/;
const SCOPE = /^[a-z0-9][a-z0-9:_.-]{0,159}$/;

function validateOperation(operation) {
  if (!OPERATION.test(operation)) throw new Error('Invalid quota operation');
}
function validateLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new Error('Invalid quota limit');
}
function validateWindow(windowSeconds) {
  if (!Number.isInteger(windowSeconds) || windowSeconds < 60 || windowSeconds > 86400) throw new Error('Invalid quota window');
}
function bucketStart(now, windowSeconds) {
  return new Date(Math.floor(now.getTime() / (windowSeconds * 1000)) * windowSeconds * 1000);
}

export function quotaScope(kind, id) {
  if (kind === 'global') return 'global';
  if (!['tenant', 'user', 'provider'].includes(kind)) throw new Error('Invalid quota scope kind');
  if (typeof id !== 'string' || id.length === 0 || id.length > 256) throw new Error('Invalid quota scope identifier');
  return kind + ':' + createHash('sha256').update(id).digest('hex').slice(0, 32);
}

export async function consumeQuota(pool, operation, limit, windowSeconds = 3600, now = new Date(), scope = 'global') {
  validateOperation(operation);
  validateLimit(limit);
  validateWindow(windowSeconds);
  if (typeof scope !== 'string' || !SCOPE.test(scope)) throw new Error('Invalid quota scope');
  const bucket = bucketStart(now, windowSeconds);
  const result = await pool.query(
    `INSERT INTO request_quotas(operation,scope,window_start,used) VALUES($1,$2,$3,1)
     ON CONFLICT(operation,scope,window_start) DO UPDATE
     SET used=request_quotas.used+1 WHERE request_quotas.used < $4
     RETURNING used`,
    [operation, scope, bucket, limit]
  );
  // pg exposes rowCount; PGlite's PostgreSQL-compatible driver exposes
  // affectedRows instead. RETURNING rows are authoritative for both.
  return { allowed: result.rows.length === 1, windowStart: bucket.toISOString(), limit, used: result.rows[0]?.used ?? limit, scope };
}

// Enforce several budgets (tenant, user, provider) in one atomic statement:
// every scope is charged only when every scope has room.
export async function consumeScopedQuotas(pool, operation, budgets, windowSeconds = 3600, now = new Date()) {
  validateOperation(operation);
  validateWindow(windowSeconds);
  if (!Array.isArray(budgets) || budgets.length === 0 || budgets.length > 8) throw new Error('Invalid quota budgets');
  for (const budget of budgets) {
    validateLimit(budget?.limit);
    if (typeof budget?.scope !== 'string' || !SCOPE.test(budget.scope)) throw new Error('Invalid quota scope');
  }
  const scopes = budgets.map(budget => budget.scope);
  if (new Set(scopes).size !== scopes.length) throw new Error('Duplicate quota scope');
  const limits = JSON.stringify(Object.fromEntries(budgets.map(budget => [budget.scope, budget.limit])));
  const bucket = bucketStart(now, windowSeconds);
  const result = await pool.query(
    `WITH budgets AS (SELECT key AS scope, value::int AS lim FROM jsonb_each_text($2::jsonb)),
          blocked AS (
            SELECT 1 FROM request_quotas q JOIN budgets b ON b.scope = q.scope
            WHERE q.operation = $1 AND q.window_start = $3::timestamptz AND q.used >= b.lim LIMIT 1
          ),
          upsert AS (
            INSERT INTO request_quotas(operation, scope, window_start, used)
            SELECT $1, b.scope, $3::timestamptz, 1 FROM budgets b WHERE NOT EXISTS (SELECT 1 FROM blocked)
            ON CONFLICT (operation, scope, window_start) DO UPDATE
              SET used = request_quotas.used + 1
              WHERE request_quotas.used < ($2::jsonb ->> request_quotas.scope)::int
            RETURNING scope
          )
     SELECT (SELECT count(*)::int FROM upsert) AS consumed,
            (SELECT count(*)::int FROM budgets) AS requested,
            EXISTS (SELECT 1 FROM blocked) AS blocked`,
    [operation, limits, bucket]
  );
  const row = result.rows[0] || {};
  return {
    allowed: row.blocked !== true && row.consumed === row.requested,
    windowStart: bucket.toISOString(),
    scopes,
    requested: row.requested ?? budgets.length,
    consumed: row.consumed ?? 0,
  };
}
