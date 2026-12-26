import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateRunInput, stepsFor, createRun, claimRun, heartbeatRun, nextPendingStep, startStep, completeStep,
  finishRun, recoverStaleRuns, cancelRun, listRuns, getRun, executeRun, MAX_ATTEMPTS, WORKFLOWS,
} from '../lib/orchestration.mjs';

function fakePool(responses = []) {
  const calls = [];
  const take = async (sql, args) => {
    calls.push({ sql, args });
    return responses.shift() ?? { rows: [], rowCount: 0 };
  };
  const client = { query: take, release() {} };
  return { calls, pool: { connect: async () => client, query: take } };
}

const run = { id: 'r1', attempts: 1, status: 'running' };

test('workflow definitions and input validation', () => {
  assert.deepEqual(stepsFor('verify.pr'), WORKFLOWS['verify.pr']);
  assert.equal(validateRunInput('verify.pr', { pullRequestUrl: 'https://github.com/a/b/pull/12' }), null);
  assert.match(validateRunInput('verify.pr', { pullRequestUrl: 'https://example.com/x' }), /pull request URL/);
  assert.match(validateRunInput('shell.exec', {}), /Unsupported workflow kind/);
  assert.match(validateRunInput('verify.pr', null), /must be an object/);
  assert.throws(() => stepsFor('nope'));
});

test('a run and its steps are created in one transaction', async () => {
  const { calls, pool } = fakePool([
    { rows: [], rowCount: 0 }, { rows: [{ id: 'r1', status: 'queued' }], rowCount: 1 },
    { rows: [], rowCount: 0 }, { rows: [], rowCount: 0 }, { rows: [], rowCount: 0 }, { rows: [], rowCount: 0 },
  ]);
  const created = await createRun(pool, 'tenant-1', { kind: 'verify.pr', input: { pullRequestUrl: 'https://github.com/a/b/pull/1' } });
  assert.equal(created.id, 'r1');
  assert.equal(calls[0].sql, 'BEGIN');
  assert.match(calls[1].sql, /INSERT INTO agent_runs/);
  assert.equal(calls.filter(call => /INSERT INTO agent_run_steps/.test(call.sql)).length, WORKFLOWS['verify.pr'].length);
  assert.equal(calls[calls.length - 1].sql, 'COMMIT');
  await assert.rejects(createRun(pool, 'tenant-1', { kind: 'verify.pr', input: {} }), /pull request URL/);
});

test('claim, heartbeat, step and finish statements are attempt-fenced', async () => {
  const claimed = fakePool([
    { rows: [], rowCount: 0 }, { rows: [{ id: 'r1' }], rowCount: 1 },
    { rows: [{ id: 'r1', attempts: 1 }], rowCount: 1 }, { rows: [], rowCount: 0 },
  ]);
  const job = await claimRun(claimed.pool, 'worker-1');
  assert.equal(job.attempts, 1);
  assert.match(claimed.calls[2].sql, /attempts=attempts\+1/);
  assert.match(claimed.calls[1].sql, /SKIP LOCKED/);

  const beat = fakePool([{ rows: [{ id: 'r1' }], rowCount: 1 }]);
  assert.equal(await heartbeatRun(beat.pool, run, 'worker-1'), true);
  assert.match(beat.calls[0].sql, /attempts=\$3/);
  assert.match(beat.calls[0].sql, /heartbeat_at > now\(\) - \$4::interval/);

  const pending = fakePool([{ rows: [{ seq: 1, name: 'record-evidence' }], rowCount: 1 }]);
  assert.deepEqual(await nextPendingStep(pending.pool, 'r1'), { seq: 1, name: 'record-evidence' });
  assert.match(pending.calls[0].sql, /status='pending' ORDER BY seq/);

  const step = fakePool([{ rows: [{ seq: 0 }], rowCount: 1 }, { rows: [{ seq: 0 }], rowCount: 1 }]);
  assert.equal(await startStep(step.pool, run, 0), true);
  assert.equal(await completeStep(step.pool, run, 0, { ok: true }), true);
  assert.match(step.calls[0].sql, /a\.attempts=\$3 AND a\.status='running'/);
  assert.match(step.calls[1].sql, /SET status='done'/);

  const finished = fakePool([{ rows: [{ id: 'r1' }], rowCount: 1 }]);
  assert.equal(await finishRun(finished.pool, run, 'worker-1', 'succeeded'), true);
  assert.match(finished.calls[0].sql, /attempts=\$3 AND status='running'/);
  await assert.rejects(finishRun(finished.pool, run, 'worker-1', 'queued'), /Invalid run status/);
});

test('an expired lease is requeued for resume until the attempt limit', async () => {
  const { calls, pool } = fakePool([{ rows: [{ id: 'r1', attempts: 1, status: 'queued' }], rowCount: 1 }]);
  const recovered = await recoverStaleRuns(pool);
  assert.equal(recovered[0].status, 'queued');
  assert.match(calls[0].sql, /CASE WHEN attempts >= \$2 THEN 'failed' ELSE 'queued' END/);
  assert.equal(calls[0].args[1], MAX_ATTEMPTS);
  assert.match(calls[0].sql, /lease_owner=NULL/);
});

test('cancel, list and detail are tenant-scoped', async () => {
  const cancel = fakePool([{ rows: [{ id: 'r1', status: 'cancelled', cancel_requested: true }], rowCount: 1 }]);
  const result = await cancelRun(cancel.pool, 'tenant-1', 'r1');
  assert.equal(result.status, 'cancelled');
  assert.match(cancel.calls[0].sql, /WHERE id=\$1 AND tenant_id=\$2/);

  const list = fakePool([{ rows: [{ id: 'r1' }], rowCount: 1 }]);
  await listRuns(list.pool, 'tenant-1');
  assert.match(list.calls[0].sql, /WHERE tenant_id=\$1/);

  const detail = fakePool([
    { rows: [{ id: 'r1', status: 'running' }], rowCount: 1 },
    { rows: [{ seq: 0, name: 'resolve-pr', status: 'done' }], rowCount: 1 },
  ]);
  const got = await getRun(detail.pool, 'tenant-1', 'r1');
  assert.equal(got.run.id, 'r1');
  assert.equal(got.steps.length, 1);
  assert.match(detail.calls[0].sql, /WHERE id=\$1 AND tenant_id=\$2/);
  assert.equal(await getRun(fakePool([]).pool, 'tenant-1', 'missing'), null);
});

test('executeRun resumes from the first pending step and never repeats a done step', async () => {
  const responses = [
    { rows: [{ seq: 1, name: 'record-evidence' }], rowCount: 1 }, // nextPendingStep
    { rows: [{ seq: 1 }], rowCount: 1 },                          // startStep
    { rows: [{ seq: 1 }], rowCount: 1 },                          // completeStep
    { rows: [{ seq: 2, name: 'enqueue-verification' }], rowCount: 1 },
    { rows: [{ seq: 2 }], rowCount: 1 },
    { rows: [{ seq: 2 }], rowCount: 1 },
    { rows: [], rowCount: 0 },                                    // no more steps
    { rows: [{ id: 'r1' }], rowCount: 1 },                        // finishRun
  ];
  const { calls, pool } = fakePool(responses);
  const seen = [];
  const handlers = {
    'resolve-pr': async () => { seen.push('resolve-pr'); return {}; },
    'record-evidence': async () => { seen.push('record-evidence'); return { commit: 'a'.repeat(40) }; },
    'enqueue-verification': async () => { seen.push('enqueue-verification'); return {}; },
  };
  const ok = await executeRun(pool, run, 'worker-1', handlers, { heartbeatMs: 60000 });
  assert.equal(ok, true);
  assert.deepEqual(seen, ['record-evidence', 'enqueue-verification']);
  assert.match(calls[calls.length - 1].sql, /SET status=CASE WHEN cancel_requested/);
  assert.equal(calls[calls.length - 1].args[3], 'succeeded');
});

test('a failing step fails the run with its error', async () => {
  const responses = [
    { rows: [{ seq: 0, name: 'resolve-pr' }], rowCount: 1 },
    { rows: [{ seq: 0 }], rowCount: 1 },
    { rows: [{ id: 'r1' }], rowCount: 1 }, // finishRun failed
  ];
  const { calls, pool } = fakePool(responses);
  const ok = await executeRun(pool, run, 'worker-1', { 'resolve-pr': async () => { throw new Error('pull request not found'); } }, { heartbeatMs: 60000 });
  assert.equal(ok, false);
  const finish = calls[calls.length - 1];
  assert.equal(finish.args[3], 'failed');
  assert.match(finish.args[4], /pull request not found/);
});

test('a step with no handler fails the run instead of hanging', async () => {
  const { calls, pool } = fakePool([
    { rows: [{ seq: 0, name: 'resolve-pr' }], rowCount: 1 },
    { rows: [{ id: 'r1' }], rowCount: 1 },
  ]);
  const ok = await executeRun(pool, run, 'worker-1', {}, { heartbeatMs: 60000 });
  assert.equal(ok, false);
  assert.match(calls[calls.length - 1].args[4], /No handler for step resolve-pr/);
});
