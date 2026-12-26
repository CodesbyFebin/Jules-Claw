import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  containerNameFor, gitEnvironment, parseRepositoryBudget, measureCountObjects,
  assertRepositoryBudget, parseDiskUsage, parsePinnedImage, DEFAULT_EXECUTION_TIMEOUT_MS,
  exceedsByteBudget, repositoryPreflight,
} from './policy.mjs';
import { claimJob, heartbeatJob, cancellationRequested, finishJob, recoverStaleJobs, startLeaseHeartbeat } from './leases.mjs';
import { assertWorkerDatabaseRole } from './database-role.mjs';

const authEnabled = process.env.JULES_AUTH_ENABLED === 'true';
const url = process.env.WORKER_DATABASE_URL || (authEnabled ? null : process.env.DATABASE_URL);
if (!url) throw new Error('WORKER_DATABASE_URL required when multi-user identity is enabled');
if (authEnabled && url === process.env.DATABASE_URL) {
  throw new Error('Worker requires isolated database credentials, not the web login');
}
const pool = new pg.Pool({ connectionString: url, max: 2 });
// Digest-pinned only: a mutable tag could be repointed between build and run.
const image = parsePinnedImage(process.env.VERIFIER_IMAGE || '');
const repoBudget = parseRepositoryBudget(process.env);
const pollMs = 3000;
const outputLimit = 32000;
const workerId = randomUUID();
const heartbeatMs = 5000;
// Consecutive heartbeat errors that end the attempt: ownership can no longer
// be proven, so the worker stops rather than finishing a job it may not own.
const heartbeatFailureLimit = Number(process.env.VERIFIER_HEARTBEAT_FAILURES || 3);
const executionTimeoutMs = DEFAULT_EXECUTION_TIMEOUT_MS;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({ code: null, signal: 'ABORTED', stdout: '', stderr: '', timedOut: false, aborted: true });
      return;
    }
    const child = spawn(command, args, { cwd: options.cwd, env: options.env || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout = (stdout + d).slice(-outputLimit); });
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-outputLimit); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, options.timeout || 60000);
    const onAbort = () => child.kill('SIGKILL');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', error => { clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code: code ?? 137, signal, stdout, stderr, timedOut, aborted: Boolean(options.signal?.aborted) });
    });
  });
}

// Removes a container and confirms Docker no longer reports it. A cleanup
// failure is reported to the caller, never swallowed.
async function removeContainer(name) {
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const removed = await run('docker', ['rm', '-f', name], { timeout: 10000 });
      if (removed.code === 0) return { ok: true, stderr: '' };
      lastError = removed.stderr || 'docker rm failed';
      const inspect = await run('docker', ['inspect', '--format', '{{.Id}}', name], { timeout: 10000 });
      if (inspect.code !== 0) return { ok: true, stderr: '' }; // already gone
    } catch (error) { lastError = error.message; }
    if (attempt < 2) await sleep(1000);
  }
  return { ok: false, stderr: lastError.slice(-2000) };
}

async function verify(job) {
  const temp = await mkdtemp(join(tmpdir(), 'open-jules-verify-'));
  const container = containerNameFor(job);
  const stop = new AbortController();
  let ownershipLost = false;
  let watchdogFired = false;
  let result = { code: null, stdout: '', stderr: '', timedOut: false };

  const beat = startLeaseHeartbeat({
    heartbeat: () => heartbeatJob(pool, job, workerId),
    intervalMs: heartbeatMs,
    maxConsecutiveErrors: heartbeatFailureLimit,
    onLost: reason => {
      process.stderr.write(`Job ${job.id} attempt ${job.attempts}: ${reason}; stopping execution\n`);
      ownershipLost = true;
      stop.abort();
    },
    onError: error => process.stderr.write('Heartbeat failure: ' + error.message + '\n'),
  });

  try {
    const repo = 'https://github.com/' + job.repo_owner + '/' + job.repo_name + '.git';
    const gitEnv = gitEnvironment(temp);
    // Pre-fetch budget: an oversized repository is refused before any object
    // is transferred. A GitHub rate-limit answer is tolerated because the
    // during-fetch disk watchdog below still bounds the transfer.
    try {
      await repositoryPreflight({
        owner: job.repo_owner, repo: job.repo_name, budget: repoBudget, token: process.env.GITHUB_TOKEN || null,
      });
    } catch (error) {
      if (error.status === 403 || error.status === 429) process.stderr.write('Repository preflight skipped: GitHub status ' + error.status + '\n');
      else throw new Error('Repository preflight refused: ' + error.message);
    }
    // The API resolves this SHA from GitHub; the worker never executes user-provided shell.
    let fetchOverBudget = false;
    const growth = setInterval(async () => {
      if (fetchOverBudget) return;
      try {
        const usage = await run('du', ['-sb', temp], { timeout: 5000, signal: stop.signal });
        if (usage.code === 0 && exceedsByteBudget(parseDiskUsage(usage.stdout), repoBudget)) {
          fetchOverBudget = true;
          process.stderr.write(`Job ${job.id}: repository exceeded the byte budget during fetch; aborting\n`);
          stop.abort();
        }
      } catch { /* a transient measurement failure is retried on the next tick */ }
    }, 500);
    try {
      for (const args of [
        ['init', temp],
        ['-C', temp, 'remote', 'add', 'origin', repo],
        ['-C', temp, 'fetch', '--depth=1', '--no-tags', 'origin', job.commit_sha],
        ['-C', temp, 'checkout', '--detach', 'FETCH_HEAD'],
      ]) {
        if (ownershipLost) return;
        if (await cancellationRequested(pool, job)) { await finishJob(pool, job, workerId, 'cancelled', result); return; }
        const step = await run('git', args, { timeout: 60000, env: gitEnv, signal: stop.signal });
        if (ownershipLost) return;
        if (fetchOverBudget) throw new Error('Repository exceeds verification byte budget (aborted during fetch)');
        if (step.code !== 0) throw new Error('Git retrieval failed: ' + step.stderr.slice(-2000));
      }
    } finally { clearInterval(growth); }
    if (ownershipLost) return;

    // Explicit repository budgets: transfer size and object count are bounded
    // before any untrusted code is executed.
    const counts = await run('git', ['-C', temp, 'count-objects', '-v'], { timeout: 30000, env: gitEnv, signal: stop.signal });
    if (counts.code !== 0) throw new Error('Repository size measurement failed: ' + counts.stderr.slice(-500));
    assertRepositoryBudget(measureCountObjects(counts.stdout), repoBudget);
    const disk = await run('du', ['-sb', temp], { timeout: 30000, signal: stop.signal });
    if (disk.code === 0) assertRepositoryBudget({ bytes: parseDiskUsage(disk.stdout), objects: 0 }, repoBudget);

    if (await cancellationRequested(pool, job)) { await finishJob(pool, job, workerId, 'cancelled', result); return; }
    await chmod(temp, 0o755);
    const script = job.profile === 'syntax' ? '/opt/verifier/syntax-check.mjs' : '/opt/verifier/node-tests.mjs';
    const args = [
      'run', '--rm', '--name', container, '--network', 'none', '--read-only',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--pids-limit', '128', '--memory', '512m', '--cpus', '1',
      '--user', '1000:1000', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
      '--mount', 'type=bind,source=' + temp + ',target=/work,readonly',
      '--workdir', '/work', image, 'node', script
    ];
    let stopInFlight = false;
    const monitor = setInterval(async () => {
      if (stopInFlight) return;
      try {
        if (ownershipLost || await cancellationRequested(pool, job)) {
          stopInFlight = true;
          await removeContainer(container);
          stop.abort();
        }
      } catch (e) { process.stderr.write('Cancellation monitor: ' + e.message + '\n'); }
    }, 1000);
    // Independent watchdog: the deadline removes the container directly
    // instead of relying only on killing the docker CLI child process.
    const deadline = Date.now() + executionTimeoutMs;
    const watchdog = setInterval(() => {
      if (watchdogFired || Date.now() < deadline) return;
      watchdogFired = true;
      process.stderr.write(`Execution watchdog: job ${job.id} attempt ${job.attempts} exceeded ${executionTimeoutMs}ms; removing container\n`);
      removeContainer(container).catch(error => process.stderr.write('Watchdog cleanup: ' + error.message + '\n'));
      stop.abort();
    }, 1000);
    let cleanup;
    try {
      result = await run('docker', args, { timeout: executionTimeoutMs, signal: stop.signal });
    } finally {
      clearInterval(monitor);
      clearInterval(watchdog);
      cleanup = await removeContainer(container);
    }
    // A worker that lost its lease must not record a result for that attempt.
    if (ownershipLost) return;
    if (result.timedOut || watchdogFired) result = { ...result, timedOut: true };
    if (!cleanup.ok) {
      result = { ...result, stderr: (result.stderr + '\nContainer cleanup failed; the container may still be running: ' + cleanup.stderr).slice(-outputLimit) };
    }
    const status = !cleanup.ok ? 'infra_failure' : (result.code === 0 ? 'passed' : 'failed');
    if (!(await finishJob(pool, job, workerId, status, result))) {
      process.stderr.write(`Job ${job.id} attempt ${job.attempts}: result refused; lease expired or ownership changed\n`);
    }
  } catch (error) {
    if (!ownershipLost) {
      const recorded = await finishJob(pool, job, workerId, 'infra_failure', { ...result, stderr: (result.stderr + '\n' + error.message).slice(-outputLimit) });
      if (!recorded) process.stderr.write(`Job ${job.id} attempt ${job.attempts}: failure result refused; lease expired or ownership changed\n`);
    }
  } finally {
    beat.stop();
    await rm(temp, { recursive: true, force: true });
  }
}

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
try {
  const role = await assertWorkerDatabaseRole(pool, process.env);
  if (!role.enforced) process.stderr.write('Worker database role assertions skipped: identity staging disabled (single-operator mode)\n');
  let lastRecovery = 0;
  while (!stopping) {
    if (Date.now() - lastRecovery > 30000) {
      const recovered = await recoverStaleJobs(pool, { outputLimit });
      for (const row of recovered) {
        try {
          const cleanup = await removeContainer(containerNameFor({ id: row.id, attempts: row.attempts }));
          if (!cleanup.ok) process.stderr.write('Stale container cleanup failed: ' + cleanup.stderr + '\n');
        } catch (e) { process.stderr.write('Stale container cleanup unavailable: ' + e.message + '\n'); }
      }
      lastRecovery = Date.now();
    }
    const job = await claimJob(pool, workerId);
    if (job) await verify(job);
    else await new Promise(r => setTimeout(r, pollMs));
  }
} finally { await pool.end(); }
