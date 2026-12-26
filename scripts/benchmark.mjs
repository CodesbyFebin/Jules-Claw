// Deterministic verification benchmark for the trusted Open Web LLM source tree.
// This does NOT score an LLM or claim to run arbitrary generated code safely.
// Repeated runs (--repeats N) report per-task min/median/max and the full
// environment manifest, so a result can be reproduced or compared honestly.
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import os from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profiles = Object.freeze([
  { id: 'agent-validation', args: ['--test', 'tests/jules.test.mjs', 'tests/swarm.test.mjs'] },
  { id: 'security-preflight', args: ['--test', 'tests/nvidia-integration.test.mjs', 'tests/skill-supply-chain.test.mjs', 'tests/openshell-adapter.test.mjs'] },
  { id: 'evidence-logic', args: ['--test', 'tests/verification.test.mjs', 'tests/github-evidence.test.mjs', 'tests/quotas.test.mjs'] },
  { id: 'concurrent-quota', args: ['--test', 'tests/quotas-concurrency.test.mjs'] },
  { id: 'approval-security', args: ['--test', 'tests/capability-approvals.test.mjs', 'tests/approved-execution.test.mjs', 'tests/access-mode.test.mjs'] },
  { id: 'receipt-crypto', args: ['--test', 'tests/execution-receipts.test.mjs', 'tests/recovery-concurrency.test.mjs'] },
]);

async function runTask(task, timeoutMs = 30000) {
  return await new Promise((finish) => {
    const started = performance.now();
    const child = spawn(process.execPath, task.args, {
      cwd: root, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH || '/usr/bin:/bin', NODE_OPTIONS: '' },
    });
    let stdout = '', stderr = '', timedOut = false;
    const capture = (old, chunk) => (old + String(chunk)).slice(-16384);
    child.stdout.on('data', data => { stdout = capture(stdout, data); });
    child.stderr.on('data', data => { stderr = capture(stderr, data); });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    let done = false;
    const complete = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      finish({
        task: task.id, command: [process.execPath, ...task.args],
        durationMs: Math.round(performance.now() - started),
        timedOut, ...result,
      });
    };
    child.on('error', err => complete({ exitCode: null, passed: false, stdout, stderr: capture(stderr, err.message) }));
    child.on('close', exitCode => complete({ exitCode, passed: exitCode === 0 && !timedOut, stdout, stderr }));
  });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

export function environmentManifest() {
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpuModel: os.cpus()[0]?.model ?? null,
    cpuCount: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
  };
}

export async function runBenchmark({ repeats = 1 } = {}) {
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 5) throw new Error('repeats must be an integer from 1 to 5');
  const byTask = new Map(profiles.map(profile => [profile.id, []]));
  for (let round = 0; round < repeats; round++) {
    for (const task of profiles) byTask.get(task.id).push(await runTask(task));
  }
  const results = profiles.map((profile) => {
    const runs = byTask.get(profile.id);
    const durations = runs.map(run => run.durationMs);
    const last = runs[runs.length - 1];
    return {
      task: profile.id,
      command: last.command,
      repeats: runs.length,
      durationsMs: durations,
      medianMs: median(durations),
      minMs: Math.min(...durations),
      maxMs: Math.max(...durations),
      exitCode: last.exitCode,
      timedOut: runs.some(run => run.timedOut),
      passed: runs.every(run => run.passed),
      stdout: last.stdout,
      stderr: last.stderr,
    };
  });
  const manifest = await readFile(resolve(root, 'package-lock.json'));
  return {
    schema: 'open-web-llm-benchmark.v2',
    mode: 'measured_trusted_test_suite',
    runtime: process.version,
    platform: process.platform,
    environment: environmentManifest(),
    lockfileSha256: createHash('sha256').update(manifest).digest('hex'),
    taskManifestSha256: createHash('sha256').update(JSON.stringify(profiles)).digest('hex'),
    repeats,
    results,
    passed: results.every(result => result.passed),
    warning: 'Measures real local test subprocesses only. Does not measure model coding quality, agent autonomy, security proof, or third-party provider speed. Compare numbers only on equal hardware.',
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const repeats = Number(option('--repeats') || 1);
  const out = option('--out');
  const report = await runBenchmark({ repeats });
  const json = JSON.stringify(report, null, 2) + '\n';
  if (out) await writeFile(resolve(out), json);
  process.stdout.write(json);
  if (!report.passed) process.exitCode = 1;
}
