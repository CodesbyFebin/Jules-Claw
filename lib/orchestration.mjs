// Durable agent workflow runs. State lives in PostgreSQL: a run is claimed with
// a lease, every step is recorded, and a worker that dies mid-run leaves the
// run queued so another worker resumes from the first pending step. Leases are
// attempt-fenced exactly like the verification worker.

export const WORKFLOWS = Object.freeze({
  'verify.pr': ['resolve-pr', 'record-evidence', 'enqueue-verification'],
});

export const RUN_STATUSES = Object.freeze(['queued', 'running', 'succeeded', 'failed', 'cancelled']);
export const LEASE_STALE_AFTER = '5 minutes';
export const MAX_ATTEMPTS = 3;

export function validateRunInput(kind, input) {
  if (!Object.hasOwn(WORKFLOWS, kind)) return 'Unsupported workflow kind';
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Workflow input must be an object';
  if (kind === 'verify.pr') {
    if (typeof input.pullRequestUrl !== 'string' || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d{1,9}$/.test(input.pullRequestUrl)) {
      return 'pullRequestUrl must be a GitHub pull request URL';
    }
  }
  return null;
}

export function stepsFor(kind) {
  if (!Object.hasOwn(WORKFLOWS, kind)) throw new Error('Unsupported workflow kind');
  return WORKFLOWS[kind];
}

export async function createRun(pool, tenantId, { kind, input }) {
  const problem = validateRunInput(kind, input);
  if (problem) throw Object.assign(new Error(problem), { status: 400 });
  // Accepts either a pool (own transaction) or an already-open tenant-scoped
  // client. A pg Client also has connect(), so it is identified by release().
  const own = typeof pool.connect === 'function' && typeof pool.release !== 'function';
  const conn = own ? await pool.connect() : pool;
  try {
    if (own) await conn.query('BEGIN');
    const run = await conn.query(
      'INSERT INTO agent_runs (tenant_id, kind, input_json) VALUES ($1,$2,$3) RETURNING *',
      [tenantId, kind, JSON.stringify(input)]
    );
    const id = run.rows[0].id;
    for (const [seq, name] of stepsFor(kind).entries()) {
      await conn.query('INSERT INTO agent_run_steps (run_id, seq, name) VALUES ($1,$2,$3)', [id, seq, name]);
    }
    if (own) await conn.query('COMMIT');
    return run.rows[0];
  } catch (error) { if (own) await conn.query('ROLLBACK'); throw error; }
  finally { if (own) conn.release(); }
}

export async function claimRun(pool, workerId) {
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    const found = await conn.query(
      "SELECT id FROM agent_runs WHERE status='queued' AND cancel_requested=false ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1"
    );
    if (!found.rowCount) { await conn.query('COMMIT'); return null; }
    const updated = await conn.query(
      `UPDATE agent_runs SET status='running', started_at=COALESCE(started_at, now()), heartbeat_at=now(),
         lease_owner=$2, attempts=attempts+1
       WHERE id=$1 RETURNING *`,
      [found.rows[0].id, workerId]
    );
    await conn.query('COMMIT');
    return updated.rows[0];
  } catch (error) { await conn.query('ROLLBACK'); throw error; }
  finally { conn.release(); }
}

export async function heartbeatRun(pool, run, workerId, staleAfter = LEASE_STALE_AFTER) {
  const r = await pool.query(
    `UPDATE agent_runs SET heartbeat_at=now()
     WHERE id=$1 AND lease_owner=$2 AND attempts=$3 AND status='running'
       AND heartbeat_at > now() - $4::interval
     RETURNING id`,
    [run.id, workerId, run.attempts, staleAfter]
  );
  return r.rowCount === 1;
}

export async function nextPendingStep(pool, runId) {
  const r = await pool.query(
    "SELECT seq, name FROM agent_run_steps WHERE run_id=$1 AND status='pending' ORDER BY seq ASC LIMIT 1",
    [runId]
  );
  return r.rows[0] ?? null;
}

// Marks a step running, then done. Only a pending or running step of a running
// attempt can change, so a retried worker never re-runs a completed step.
export async function startStep(pool, run, seq) {
  const r = await pool.query(
    `UPDATE agent_run_steps SET status='running', started_at=COALESCE(started_at, now())
     WHERE run_id=$1 AND seq=$2 AND status IN ('pending','running')
       AND EXISTS (SELECT 1 FROM agent_runs a WHERE a.id=$1 AND a.attempts=$3 AND a.status='running')
     RETURNING seq`,
    [run.id, seq, run.attempts]
  );
  return r.rowCount === 1;
}

export async function completeStep(pool, run, seq, detail = {}) {
  const r = await pool.query(
    `UPDATE agent_run_steps SET status='done', detail_json=$4, finished_at=now()
     WHERE run_id=$1 AND seq=$2 AND status='running'
       AND EXISTS (SELECT 1 FROM agent_runs a WHERE a.id=$1 AND a.attempts=$3 AND a.status='running')
     RETURNING seq`,
    [run.id, seq, run.attempts, JSON.stringify(detail)]
  );
  return r.rowCount === 1;
}

export async function failStep(pool, run, seq, error) {
  await pool.query(
    "UPDATE agent_run_steps SET status='failed', detail_json=$3, finished_at=now() WHERE run_id=$1 AND seq=$2 AND status IN ('pending','running','done')",
    [run.id, seq, JSON.stringify({ error: String(error).slice(0, 2000) })]
  );
}

export async function finishRun(pool, run, workerId, status, { error = '' } = {}) {
  if (!['succeeded', 'failed', 'cancelled'].includes(status)) throw new Error('Invalid run status');
  const r = await pool.query(
    `UPDATE agent_runs SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE $4 END,
       finished_at=now(), heartbeat_at=now(), error=$5
     WHERE id=$1 AND lease_owner=$2 AND attempts=$3 AND status='running'`,
    [run.id, workerId, run.attempts, status, String(error).slice(0, 2000)]
  );
  return r.rowCount === 1;
}

// A run whose lease expired is put back in the queue so another worker resumes
// from its first pending step, until MAX_ATTEMPTS is reached.
export async function recoverStaleRuns(pool, { staleAfter = LEASE_STALE_AFTER } = {}) {
  const r = await pool.query(
    `UPDATE agent_runs SET
       status=CASE WHEN attempts >= $2 THEN 'failed' ELSE 'queued' END,
       lease_owner=NULL, heartbeat_at=NULL,
       finished_at=CASE WHEN attempts >= $2 THEN now() ELSE finished_at END,
       error=CASE WHEN attempts >= $2 THEN 'worker lease expired after ' || attempts || ' attempts' ELSE error END
     WHERE status='running' AND (heartbeat_at IS NULL OR heartbeat_at < now() - $1::interval)
     RETURNING id, attempts, status`,
    [staleAfter, MAX_ATTEMPTS]
  );
  return r.rows;
}

export async function cancelRun(pool, tenantId, id) {
  const r = await pool.query(
    `UPDATE agent_runs SET cancel_requested=true,
       status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,
       finished_at=CASE WHEN status='queued' THEN now() ELSE finished_at END
     WHERE id=$1 AND tenant_id=$2 RETURNING id, status, cancel_requested`,
    [id, tenantId]
  );
  return r.rows[0] ?? null;
}

export async function listRuns(pool, tenantId, limit = 50) {
  const r = await pool.query(
    'SELECT id, kind, status, attempts, created_at, started_at, finished_at, error FROM agent_runs WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT $2',
    [tenantId, Math.min(Math.max(Number(limit) || 50, 1), 200)]
  );
  return r.rows;
}

export async function getRun(pool, tenantId, id) {
  const run = await pool.query(
    'SELECT id, kind, status, attempts, input_json, created_at, started_at, finished_at, error, cancel_requested FROM agent_runs WHERE id=$1 AND tenant_id=$2',
    [id, tenantId]
  );
  if (!run.rowCount) return null;
  const steps = await pool.query(
    'SELECT seq, name, status, detail_json, started_at, finished_at FROM agent_run_steps WHERE run_id=$1 ORDER BY seq',
    [id]
  );
  return { run: run.rows[0], steps: steps.rows };
}

// Executes one claimed run from its first pending step. `handlers` maps a step
// name to an async function (run, step) => detail. A crash after a step is
// recorded leaves the run resumable; completed steps are never repeated.
export async function executeRun(pool, run, workerId, handlers, { heartbeatMs = 5000, onHeartbeatError } = {}) {
  const timer = setInterval(() => {
    heartbeatRun(pool, run, workerId).then(owned => { if (!owned) run.__lost = true; })
      .catch(error => onHeartbeatError?.(error));
  }, heartbeatMs);
  try {
    for (;;) {
      const step = await nextPendingStep(pool, run.id);
      if (!step) break;
      const handler = handlers[step.name];
      if (typeof handler !== 'function') throw new Error('No handler for step ' + step.name);
      if (!(await startStep(pool, run, step.seq))) throw new Error('Step ' + step.name + ' is no longer claimable');
      const detail = await handler(run, step);
      if (!(await completeStep(pool, run, step.seq, detail ?? {}))) throw new Error('Step ' + step.name + ' could not be completed');
    }
    return await finishRun(pool, run, workerId, 'succeeded');
  } catch (error) {
    await finishRun(pool, run, workerId, 'failed', { error: error.message });
    return false;
  } finally { clearInterval(timer); }
}
