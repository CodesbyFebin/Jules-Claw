// Verification-job lease operations. Every statement after the claim is
// fenced by the attempt number, so a worker whose lease was recovered can
// never heartbeat, cancel or write a result for the attempt it lost.
// Heartbeat and completion also require the lease to be unexpired: a worker
// that stalled past the stale threshold cannot renew or finish its attempt
// before recovery runs.

export const LEASE_STALE_AFTER = '5 minutes';

export async function claimJob(pool, workerId) {
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    const found = await conn.query("SELECT id FROM verification_jobs WHERE status='queued' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1");
    if (!found.rowCount) { await conn.query('COMMIT'); return null; }
    const updated = await conn.query(
      "UPDATE verification_jobs SET status='running', started_at=now(), heartbeat_at=now(), worker_id=$2, attempts=attempts+1 WHERE id=$1 RETURNING *",
      [found.rows[0].id, workerId]
    );
    await conn.query('COMMIT');
    return updated.rows[0];
  } catch (e) { await conn.query('ROLLBACK'); throw e; }
  finally { conn.release(); }
}

export async function heartbeatJob(pool, job, workerId, staleAfter = LEASE_STALE_AFTER) {
  const r = await pool.query(
    `UPDATE verification_jobs SET heartbeat_at=now()
     WHERE id=$1 AND worker_id=$2 AND attempts=$3 AND status='running'
       AND heartbeat_at > now() - $4::interval
     RETURNING id`,
    [job.id, workerId, job.attempts, staleAfter]
  );
  return r.rowCount === 1;
}

export async function cancellationRequested(pool, job) {
  const r = await pool.query('SELECT cancel_requested FROM verification_jobs WHERE id=$1 AND attempts=$2', [job.id, job.attempts]);
  return !r.rowCount || r.rows[0].cancel_requested;
}

export async function finishJob(pool, job, workerId, status, result, staleAfter = LEASE_STALE_AFTER) {
  const r = await pool.query(
    `UPDATE verification_jobs SET
       status=CASE WHEN cancel_requested THEN 'cancelled' ELSE $4 END,
       exit_code=$5, stdout=$6, stderr=$7, finished_at=now(), heartbeat_at=now()
       WHERE id=$1 AND worker_id=$2 AND attempts=$3 AND status='running'
         AND heartbeat_at > now() - $8::interval`,
    [job.id, workerId, job.attempts, status, result.code ?? null, result.stdout || '', result.stderr || '', staleAfter]
  );
  return r.rowCount === 1;
}

// Abandoned jobs are terminal infra failures, never inferred successes or
// silently retried. Returns the recovered attempts so the caller can remove
// exactly those containers (never a newer attempt's container).
export async function recoverStaleJobs(pool, { outputLimit, staleAfter = LEASE_STALE_AFTER }) {
  const r = await pool.query(
    `UPDATE verification_jobs SET status='infra_failure', finished_at=now(),
       stderr=right(stderr || E'\\nWorker heartbeat expired; result unknown.', $1)
       WHERE status='running' AND (heartbeat_at IS NULL OR heartbeat_at < now() - $2::interval)
       RETURNING id, attempts`,
    [outputLimit, staleAfter]
  );
  return r.rows;
}

// Watches a lease. A heartbeat result of false means ownership is gone, and
// repeated heartbeat errors mean ownership can no longer be proven: in both
// cases the caller must stop execution immediately instead of finishing the
// job. A single transient error is reported but does not stop the run.
export function startLeaseHeartbeat({
  heartbeat, intervalMs, onLost, onError, maxConsecutiveErrors = 3,
  timers = { setInterval, clearInterval },
}) {
  let stopped = false;
  let inFlight = false;
  let consecutiveErrors = 0;
  const stop = reason => {
    if (stopped) return;
    stopped = true;
    timers.clearInterval(handle);
    onLost(reason);
  };
  const handle = timers.setInterval(async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const owned = await heartbeat();
      consecutiveErrors = 0;
      if (owned === false) stop('lease_lost');
    } catch (error) {
      consecutiveErrors += 1;
      onError(error);
      if (consecutiveErrors >= maxConsecutiveErrors) stop('heartbeat_unavailable');
    } finally { inFlight = false; }
  }, intervalMs);
  return { stop() { stopped = true; timers.clearInterval(handle); } };
}
