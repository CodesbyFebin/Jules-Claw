import test from 'node:test';
import assert from 'node:assert/strict';
import {
  containerNameFor, gitEnvironment, parseRepositoryBudget, measureCountObjects,
  assertRepositoryBudget, parseDiskUsage, parsePinnedImage, exceedsByteBudget, repositoryPreflight,
} from '../worker/policy.mjs';
import {
  claimJob, heartbeatJob, cancellationRequested, finishJob, recoverStaleJobs, startLeaseHeartbeat,
} from '../worker/leases.mjs';
import { roleProblems, databaseUsername } from '../worker/database-role.mjs';

function fakePool(responses) {
  const calls = [];
  const take = async (sql, args) => { calls.push({ sql, args }); return responses.shift() ?? { rows: [], rowCount: 0 }; };
  return { calls, pool: { connect: async () => ({ query: take, release() {} }), query: take } };
}

test('container names are fenced by attempt', () => {
  const job = { id: 'job-1', attempts: 2 };
  assert.equal(containerNameFor(job), 'open-jules-job-1-a2');
  assert.notEqual(containerNameFor(job), containerNameFor({ ...job, attempts: 3 }));
  assert.throws(() => containerNameFor({ id: 'job-1' }), /attempt/);
});

test('git subprocess environment excludes worker secrets', () => {
  const base = {
    PATH: '/usr/bin', HOME: '/root', DATABASE_URL: 'postgresql://secret@db/x',
    WORKER_DATABASE_URL: 'postgresql://worker@db/x', JULES_API_KEY: 'jules-key', GITHUB_TOKEN: 'gh-token',
  };
  const env = gitEnvironment('/tmp/repo', base);
  assert.equal(env.HOME, '/tmp/repo');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'https');
  for (const secret of ['DATABASE_URL', 'WORKER_DATABASE_URL', 'JULES_API_KEY', 'GITHUB_TOKEN']) {
    assert.equal(secret in env, false, secret + ' leaked into the git environment');
  }
});

test('repository budgets bound bytes and object count', () => {
  const measured = measureCountObjects('count: 0\nsize: 0\nin-pack: 1200\npacks: 1\nsize-pack: 300\n');
  assert.equal(measured.bytes, 300 * 1024);
  assert.equal(measured.objects, 1200);
  assert.deepEqual(assertRepositoryBudget(measured, { bytes: 1024 * 1024, objects: 5000 }), measured);
  assert.throws(() => assertRepositoryBudget(measured, { bytes: 1024 * 1024, objects: 1000 }), /object budget/);
  assert.throws(() => assertRepositoryBudget(measured, { bytes: 1024, objects: 5000 }), /byte budget/);
  assert.equal(parseDiskUsage('2048\t/tmp/x\n'), 2048);
  assert.deepEqual(parseRepositoryBudget({}), { bytes: 256 * 1024 * 1024, objects: 100000 });
  assert.throws(() => parseRepositoryBudget({ VERIFIER_MAX_REPO_BYTES: '10' }), /VERIFIER_MAX_REPO_BYTES/);
});

test('execution image must be digest-pinned, never a mutable tag', () => {
  const digest = 'a'.repeat(64);
  assert.equal(parsePinnedImage('open-jules-verifier@sha256:' + digest), 'open-jules-verifier@sha256:' + digest);
  assert.equal(parsePinnedImage('open-jules-verifier:ci@sha256:' + digest), 'open-jules-verifier:ci@sha256:' + digest);
  assert.throws(() => parsePinnedImage('open-jules-verifier:local'), /digest-pinned/);
  assert.throws(() => parsePinnedImage(''), /digest-pinned/);
  assert.throws(() => parsePinnedImage('open-jules-verifier@sha256:short'), /digest-pinned/);
});

test('claim, heartbeat, cancel and finish statements are fenced by attempt', async () => {
  const claimed = fakePool([
    { rows: [], rowCount: 0 }, { rows: [{ id: 'job-1' }], rowCount: 1 },
    { rows: [{ id: 'job-1', attempts: 2 }], rowCount: 1 }, { rows: [], rowCount: 0 },
  ]);
  const job = await claimJob(claimed.pool, 'worker-1');
  assert.equal(job.attempts, 2);
  assert.match(claimed.calls[2].sql, /attempts=attempts\+1/);
  assert.match(claimed.calls[2].sql, /RETURNING \*/);

  const beat = fakePool([{ rows: [], rowCount: 0 }]);
  assert.equal(await heartbeatJob(beat.pool, job, 'worker-1'), false);
  assert.match(beat.calls[0].sql, /attempts=\$3/);
  assert.match(beat.calls[0].sql, /heartbeat_at > now\(\) - \$4::interval/);
  assert.deepEqual(beat.calls[0].args, ['job-1', 'worker-1', 2, '5 minutes']);

  const cancel = fakePool([{ rows: [{ cancel_requested: false }], rowCount: 1 }]);
  assert.equal(await cancellationRequested(cancel.pool, job), false);
  assert.equal(await cancellationRequested(fakePool([]).pool, job), true);
  assert.match(cancel.calls[0].sql, /attempts=\$2/);

  const finished = fakePool([{ rows: [], rowCount: 1 }]);
  assert.equal(await finishJob(finished.pool, job, 'worker-1', 'passed', { code: 0, stdout: 'ok', stderr: '' }), true);
  assert.match(finished.calls[0].sql, /attempts=\$3/);
  assert.match(finished.calls[0].sql, /status='running'/);
  assert.match(finished.calls[0].sql, /heartbeat_at > now\(\) - \$8::interval/);
  assert.equal(finished.calls[0].args[7], '5 minutes');
  // An expired lease cannot be renewed or completed: both statements return no row.
  assert.equal(await finishJob(fakePool([]).pool, job, 'worker-1', 'passed', { code: 0, stdout: '', stderr: '' }), false);

  const stale = fakePool([{ rows: [{ id: 'job-1', attempts: 3 }], rowCount: 1 }]);
  assert.deepEqual(await recoverStaleJobs(stale.pool, { outputLimit: 32000 }), [{ id: 'job-1', attempts: 3 }]);
  assert.match(stale.calls[0].sql, /RETURNING id, attempts/);
});

test('a heartbeat that loses ownership stops the lease monitor', async () => {
  let callback;
  let cleared = 0;
  const timers = { setInterval: fn => { callback = fn; return 1; }, clearInterval: () => { cleared++; } };
  let lost = 0;
  let errors = 0;
  const monitor = startLeaseHeartbeat({
    heartbeat: async () => false, intervalMs: 1, onLost: () => { lost++; }, onError: () => { errors++; }, timers,
  });
  await callback();
  await callback();
  assert.equal(lost, 1);
  assert.equal(errors, 0);
  assert.equal(cleared, 1);
  monitor.stop();

  // A transient heartbeat error is reported but does not stop the run; a
  // run of consecutive errors means ownership can no longer be proven.
  let errorCount = 0;
  let lostOnError = 0;
  let lostReason = null;
  let errCallback;
  const errorTimers = { setInterval: fn => { errCallback = fn; return 2; }, clearInterval: () => {} };
  startLeaseHeartbeat({
    heartbeat: async () => { throw new Error('db down'); }, intervalMs: 1,
    onLost: reason => { lostOnError++; lostReason = reason; }, onError: () => { errorCount++; }, timers: errorTimers,
  });
  await errCallback();
  assert.equal(errorCount, 1);
  assert.equal(lostOnError, 0);
  await errCallback();
  assert.equal(lostOnError, 0);
  await errCallback();
  assert.equal(lostOnError, 1);
  assert.equal(lostReason, 'heartbeat_unavailable');
  await errCallback();
  assert.equal(lostOnError, 1);
});

test('repository preflight refuses an oversized repository before fetch', async () => {
  const budget = { bytes: 1024 * 1024, objects: 1000 };
  const seen = [];
  const ok = await repositoryPreflight({
    owner: 'o', repo: 'r', budget,
    fetchImpl: async (url, options) => { seen.push({ url, options }); return { ok: true, status: 200, json: async () => ({ size: 512 }) }; },
  });
  assert.equal(ok.sizeBytes, 512 * 1024);
  assert.equal(seen[0].url, 'https://api.github.com/repos/o/r');

  await assert.rejects(repositoryPreflight({
    owner: 'o', repo: 'r', budget,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ size: 4096 }) }),
  }), /byte budget before fetch/);

  await assert.rejects(repositoryPreflight({
    owner: 'o', repo: 'r', budget,
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
  }), error => error.status === 403);

  await assert.rejects(repositoryPreflight({ owner: 'o', repo: 'r', budget, fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }), /no size/);
  assert.equal(exceedsByteBudget(2 * 1024 * 1024, budget), true);
  assert.equal(exceedsByteBudget(500, budget), false);
  assert.equal(exceedsByteBudget(NaN, budget), false);
});

test('worker database role must be separated by privilege, not by URL string', () => {
  const env = { JULES_AUTH_ENABLED: 'true', DATABASE_URL: 'postgresql://owll_app:secret@db/open' };
  assert.equal(databaseUsername(env.DATABASE_URL), 'owll_app');
  const clean = { roleName: 'owll_worker', superuser: false, bypassRls: true, grants: { db_create: false, schema_create: false, job_insert: false, job_delete: false, job_truncate: false } };
  assert.deepEqual(roleProblems(clean, env), []);
  assert(roleProblems({ ...clean, roleName: 'owll_app' }, env).some(p => /web application database role/.test(p)));
  assert(roleProblems({ ...clean, superuser: true }, env).some(p => /superuser/.test(p)));
  assert(roleProblems({ ...clean, bypassRls: false }, env).some(p => /BYPASSRLS/.test(p)));
  assert(roleProblems({ ...clean, grants: { ...clean.grants, job_delete: true } }, env).some(p => /only SELECT and UPDATE/.test(p)));
  assert(roleProblems({ ...clean, grants: { ...clean.grants, schema_create: true } }, env).some(p => /CREATE/.test(p)));
  assert.deepEqual(roleProblems({ ...clean, superuser: true, bypassRls: false }, { DATABASE_URL: env.DATABASE_URL }), []);
});
