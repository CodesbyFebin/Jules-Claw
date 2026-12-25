import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openApprovalDb, requestApproval, decideApproval, consumeApprovalWithEvent, recoverInterruptedExecutions, verifyExecutionChain,
} from '../lib/capability-approvals.mjs';

const action = { taskId: 'task_concurrency_1', capability: 'verify.syntax', sourceSha256: 'a'.repeat(64) };

// Runs the recovery in a separate process so the SQLite write lock is exercised
// by genuinely concurrent contenders, not by a sequential loop.
function recoverInProcess(file, now) {
  const moduleUrl = new URL('../lib/capability-approvals.mjs', import.meta.url).href;
  const code = `
    import(${JSON.stringify(moduleUrl)}).then(mod => {
      const db = mod.openApprovalDb(process.env.APPROVAL_DB);
      try { process.stdout.write(JSON.stringify(mod.recoverInterruptedExecutions(db, Number(process.env.RECOVERY_NOW)))); }
      finally { db.close(); }
    }).catch(error => { process.stderr.write(String(error && error.stack || error)); process.exit(1); });
  `;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, APPROVAL_DB: file, RECOVERY_NOW: String(now) },
      timeout: 30000,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error('recovery process failed: ' + (stderr || error.message)));
      else resolve(JSON.parse(stdout));
    });
  });
}

test('concurrent recovery marks an interrupted execution failed exactly once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owll-recovery-'));
  const file = join(dir, 'approvals.sqlite');
  try {
    const db = openApprovalDb(file);
    const request = requestApproval(db, action, 1000);
    decideApproval(db, request.id, 'approved', 1001);
    consumeApprovalWithEvent(db, request.id, action, 'started', { capability: action.capability }, 1002);
    db.close();

    const now = 1002 + 16 * 60_000;
    const results = await Promise.all([recoverInProcess(file, now), recoverInProcess(file, now), recoverInProcess(file, now)]);
    assert.equal(results.flat().length, 1, 'exactly one recovery process may record the failure');

    const check = openApprovalDb(file);
    const events = check.prepare('SELECT event, detail_json FROM execution_events ORDER BY seq').all();
    assert.deepEqual(events.map(row => row.event), ['started', 'failed']);
    assert.match(events[1].detail_json, /worker_interrupted/);
    assert.equal(verifyExecutionChain(check), true);
    assert.deepEqual(recoverInterruptedExecutions(check, now), []);
    check.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an active execution is not recovered as failed', () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  consumeApprovalWithEvent(db, request.id, action, 'started', { capability: action.capability }, 1002);
  // Inside the stale window the run is still considered active.
  assert.deepEqual(recoverInterruptedExecutions(db, 1002 + 60_000), []);
  const events = db.prepare('SELECT event FROM execution_events ORDER BY seq').all().map(row => row.event);
  assert.deepEqual(events, ['started']);
  db.close();
});
