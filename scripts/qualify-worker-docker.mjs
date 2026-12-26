#!/usr/bin/env node
// Real Docker worker lifecycle qualification: a live verifier worker claims a
// queued job from PostgreSQL, fetches a public commit, runs the isolated
// container, records the result and leaves no container behind; a stale lease
// is recovered and the recovered attempt can no longer write.
// Requires a disposable PostgreSQL, Docker and network access to github.com.
// Never run against a non-disposable database.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { finishJob, heartbeatJob } from '../worker/leases.mjs';

if (process.env.QUALIFICATION_DISPOSABLE !== 'I_CONFIRM_DISPOSABLE') {
  throw new Error('Refusing Docker worker qualification outside a confirmed disposable environment');
}
const connectionString = process.env.TEST_DATABASE_URL;
const image = process.env.VERIFIER_IMAGE;
const repository = process.env.QUALIFY_REPO || process.env.GITHUB_REPOSITORY;
const commit = process.env.QUALIFY_COMMIT || process.env.GITHUB_SHA;
if (!connectionString || !image || !repository || !commit) {
  throw new Error('TEST_DATABASE_URL, VERIFIER_IMAGE, QUALIFY_REPO and QUALIFY_COMMIT are required');
}
const [owner, repo] = repository.split('/');
const root = fileURLToPath(new URL('..', import.meta.url));
const pool = new pg.Pool({ connectionString, max: 2 });

function execFile(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

async function waitFor(label, check, timeoutMs, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for ' + label);
}

function startWorker() {
  const child = spawn(process.execPath, ['worker/verifier.mjs'], {
    cwd: root,
    env: { ...process.env, WORKER_DATABASE_URL: connectionString, VERIFIER_IMAGE: image, JULES_AUTH_ENABLED: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  return { child, log: () => log };
}

const LOCAL_TENANT = '00000000-0000-4000-8000-000000000001';

async function enqueue() {
  const result = await pool.query(
    "INSERT INTO verification_jobs (pull_request_url, repo_owner, repo_name, commit_sha, profile, tenant_id) VALUES ($1,$2,$3,$4,'syntax',$5) RETURNING id",
    ['https://github.com/' + repository + '/pull/0', owner, repo, commit, LOCAL_TENANT]
  );
  return result.rows[0].id;
}

const worker = startWorker();
try {
  // 1. Claim → fetch → container → recorded result → no container left behind.
  const jobId = await enqueue();
  const terminal = await waitFor('first job to reach a terminal state', async () => {
    const row = (await pool.query('SELECT * FROM verification_jobs WHERE id=$1', [jobId])).rows[0];
    return ['passed', 'failed', 'infra_failure', 'cancelled'].includes(row.status) ? row : null;
  }, 180000);
  assert.equal(terminal.attempts, 1, 'job was not claimed exactly once');
  assert.notEqual(terminal.status, 'infra_failure', 'worker infrastructure failure: ' + terminal.stderr.slice(-2000));
  assert.ok(terminal.exit_code !== null, 'exit code was not recorded');
  assert.ok(terminal.started_at && terminal.finished_at, 'start and finish times were not recorded');
  const container = 'open-jules-' + jobId + '-a1';
  const leftovers = await execFile('docker', ['ps', '-a', '--filter', 'name=' + container, '--format', '{{.Names}}']);
  assert.equal(leftovers.stdout.trim(), '', 'verifier container was left behind');
  const audit = await pool.query('SELECT new_status FROM execution_audit WHERE job_id=$1 ORDER BY id', [jobId]);
  assert.deepEqual(audit.rows.map(row => row.new_status), ['queued', 'running', terminal.status]);

  // 2. A stale lease is recovered as infra_failure, never as a pass.
  const staleId = await enqueue();
  await pool.query(
    "UPDATE verification_jobs SET status='running', started_at=now(), heartbeat_at=now() - interval '6 minutes', worker_id=gen_random_uuid(), attempts=1 WHERE id=$1",
    [staleId]
  );
  const recovered = await waitFor('stale job recovery', async () => {
    const row = (await pool.query('SELECT * FROM verification_jobs WHERE id=$1', [staleId])).rows[0];
    return row.status === 'infra_failure' ? row : null;
  }, 120000, 2000);
  assert.match(recovered.stderr, /result unknown/);

  // 3. The recovered attempt is fenced: it can no longer heartbeat or finish.
  const staleJob = { id: staleId, attempts: 1 };
  assert.equal(await heartbeatJob(pool, staleJob, recovered.worker_id), false, 'expired lease was renewed');
  assert.equal(await finishJob(pool, staleJob, recovered.worker_id, 'passed', { code: 0, stdout: '', stderr: '' }), false, 'recovered attempt wrote a result');
  const finalRow = (await pool.query('SELECT status FROM verification_jobs WHERE id=$1', [staleId])).rows[0];
  assert.equal(finalRow.status, 'infra_failure');

  process.stdout.write(JSON.stringify({
    gate: 'docker_worker_lifecycle',
    status: 'PASS',
    firstJob: { id: jobId, outcome: terminal.status, exitCode: terminal.exit_code, attempts: terminal.attempts },
    staleRecovery: { id: staleId, status: recovered.status, fenced: true },
    image,
    commit,
    repository,
  }) + '\n');
} catch (error) {
  process.stderr.write('Docker worker lifecycle qualification failed: ' + error.message + '\n');
  process.stderr.write('Worker log:\n' + worker.log().slice(-4000) + '\n');
  process.exitCode = 1;
} finally {
  worker.child.kill('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 2000));
  await pool.end();
}
