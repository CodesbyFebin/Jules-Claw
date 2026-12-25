import test from 'node:test';
import assert from 'node:assert/strict';
import { openApprovalDb, requestApproval, decideApproval, consumeApproval, consumeApprovalWithEvent, recoverInterruptedExecutions, verifyExecutionChain, approvalStatus, actionDigest } from '../lib/capability-approvals.mjs';

const action = Object.freeze({ taskId: 'task_1234', capability: 'verify.syntax', sourceSha256: 'a'.repeat(64) });

test('explicit approval binds an exact capability, task and source', () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  assert.equal(consumeApproval(db, request.id, action, 1001), false);
  assert.equal(decideApproval(db, request.id, 'approved', 1002), true);
  assert.equal(consumeApproval(db, request.id, { ...action, sourceSha256: 'b'.repeat(64) }, 1003), false);
  assert.equal(consumeApproval(db, request.id, { ...action, taskId: 'task_5678' }, 1003), false);
  assert.equal(consumeApproval(db, request.id, action, 1003), true);
  assert.equal(consumeApproval(db, request.id, action, 1004), false);
  assert.equal(approvalStatus(db, request.id).state, 'consumed');
  db.close();
});

test('expired and rejected approvals cannot be consumed', () => {
  const db = openApprovalDb(':memory:');
  const expired = requestApproval(db, action, 1000);
  assert.equal(decideApproval(db, expired.id, 'approved', 601001), false);
  const rejected = requestApproval(db, action, 1000);
  assert.equal(decideApproval(db, rejected.id, 'rejected', 1001), true);
  assert.equal(consumeApproval(db, rejected.id, action, 1002), false);
  db.close();
});

test('agent-controlled command, path or unknown capability is rejected', () => {
  assert.throws(() => actionDigest({ ...action, command: 'curl evil' }), /Unexpected/);
  assert.throws(() => actionDigest({ ...action, capability: 'shell.exec' }), /allowlisted/);
  assert.throws(() => actionDigest({ ...action, sourceSha256: 'latest' }), /digest/);
});

test('consumption and the started journal entry commit together', () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  // A journal write that cannot be stored rolls back the consumption too.
  assert.throws(() => consumeApprovalWithEvent(db, request.id, action, 'started', { pad: 'x'.repeat(5000) }, 1002), /too large/);
  assert.equal(approvalStatus(db, request.id).state, 'approved');
  assert.equal(db.prepare('SELECT count(*) AS n FROM execution_events').get().n, 0);
  const consumed = consumeApprovalWithEvent(db, request.id, action, 'started', { capability: action.capability, sourceSha256: action.sourceSha256 }, 1003);
  assert.ok(consumed.eventHash);
  assert.equal(approvalStatus(db, request.id).state, 'consumed');
  assert.equal(consumeApprovalWithEvent(db, request.id, action, 'started', {}, 1004), null);
  const events = db.prepare('SELECT event FROM execution_events ORDER BY seq').all().map(row => row.event);
  assert.deepEqual(events, ['started']);
  assert.equal(verifyExecutionChain(db), true);
  db.close();
});

test('a started event with no terminal event is recovered as failed, not left running', () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  consumeApprovalWithEvent(db, request.id, action, 'started', { capability: action.capability, sourceSha256: action.sourceSha256 }, 1002);
  assert.deepEqual(recoverInterruptedExecutions(db, 1002 + 60_000), []);
  assert.deepEqual(recoverInterruptedExecutions(db, 1002 + 16 * 60_000), [request.id]);
  assert.deepEqual(recoverInterruptedExecutions(db, 1002 + 16 * 60_000), []);
  const events = db.prepare('SELECT event, detail_json FROM execution_events ORDER BY seq').all();
  assert.deepEqual(events.map(row => row.event), ['started', 'failed']);
  assert.match(events[1].detail_json, /worker_interrupted/);
  assert.equal(verifyExecutionChain(db), true);
  db.close();
});
