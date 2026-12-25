import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  generateSigningKey, signReceipt, verifyReceipt, appendReceipt, verifyReceiptChain, receiptChainHead,
  canonicalize, payloadDigest, issueReceipt, ensureReceiptStore,
} from '../lib/execution-receipts.mjs';
import { openApprovalDb, requestApproval, decideApproval } from '../lib/capability-approvals.mjs';
import { executeApprovedSyntax } from '../lib/approved-execution.mjs';

const action = { taskId: 'receipt_task_01', capability: 'verify.syntax', sourceSha256: 'a'.repeat(64) };
const keyA = generateSigningKey('key-a');
const keyB = generateSigningKey('key-b');
const keyring = { 'key-a': keyA.publicKey, 'key-b': keyB.publicKey };

function payload(overrides = {}) {
  return {
    receiptId: randomUUID(),
    issuedAt: 1700000000000,
    approvalId: randomUUID(),
    actionDigest: 'b'.repeat(64),
    capability: 'verify.syntax',
    taskId: action.taskId,
    sourceSha256: action.sourceSha256,
    commitSha: 'c'.repeat(40),
    artifact: { path: 'target.mjs', sha256: action.sourceSha256 },
    outcome: 'passed',
    exitCode: 0,
    timedOut: false,
    truncated: false,
    journalHead: 'd'.repeat(64),
    previous: null,
    ...overrides,
  };
}

test('a signed receipt verifies and a tampered receipt does not', () => {
  const receipt = signReceipt(payload(), keyA);
  assert.equal(verifyReceipt(receipt, keyring).valid, true);
  assert.equal(verifyReceipt({ ...receipt, outcome: 'failed' }, keyring).reason, 'bad_signature');
  assert.equal(verifyReceipt({ ...receipt, commitSha: 'e'.repeat(40) }, keyring).reason, 'bad_signature');
  assert.equal(verifyReceipt({ ...receipt, signature: { ...receipt.signature, keyId: 'key-b' } }, keyring).reason, 'bad_signature');
  assert.equal(verifyReceipt({ ...receipt, signature: { ...receipt.signature, keyId: 'missing' } }, keyring).reason, 'unknown_key');
  assert.equal(verifyReceipt({ ...receipt, signature: undefined }, keyring).reason, 'missing_signature');
  assert.equal(verifyReceipt({ ...receipt, outcome: 'maybe' }, { 'key-a': keyA.publicKey }).valid, false);
});

test('canonical form is stable and the digest covers the whole payload', () => {
  const a = { b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } };
  const b = { a: { c: null, d: [3, { x: 2, y: 1 }] }, b: 1 };
  assert.equal(canonicalize(a), canonicalize(b));
  const receipt = signReceipt(payload(), keyA);
  assert.equal(payloadDigest(receipt), payloadDigest({ ...receipt, signature: undefined }));
  assert.notEqual(payloadDigest(receipt), payloadDigest({ ...receipt, exitCode: 1 }));
});

test('receipts chain, replay is rejected and tampering with the store is detected', () => {
  const db = openApprovalDb(':memory:');
  const first = issueReceipt(db, {
    approvalId: randomUUID(), actionDigest: 'b'.repeat(64), capability: action.capability, taskId: action.taskId,
    sourceSha256: action.sourceSha256, outcome: 'passed', exitCode: 0, journalHead: 'd'.repeat(64), signer: keyA, now: 1000,
  });
  const headBefore = receiptChainHead(db);
  const second = issueReceipt(db, {
    approvalId: randomUUID(), actionDigest: 'b'.repeat(64), capability: action.capability, taskId: action.taskId,
    sourceSha256: action.sourceSha256, outcome: 'failed', exitCode: 1, journalHead: 'e'.repeat(64), signer: keyA, now: 2000,
  });
  assert.equal(second.previous, headBefore);
  assert.notEqual(receiptChainHead(db), headBefore);
  assert.equal(verifyReceiptChain(db, keyring).valid, true);
  assert.equal(verifyReceiptChain(db, keyring).count, 2);

  // Replaying the same receipt is refused.
  assert.throws(() => appendReceipt(db, first), /chain link mismatch|replay/);
  // A second receipt for the same approval is refused.
  assert.throws(() => appendReceipt(db, signReceipt(payload({ previous: receiptChainHead(db), approvalId: first.approvalId }), keyA)), /replay/i);

  // Removing the first receipt breaks the chain.
  db.prepare('DELETE FROM execution_receipts WHERE seq=1').run();
  assert.equal(verifyReceiptChain(db, keyring).valid, false);
  db.close();
});

test('rotated keys still verify historical receipts', () => {
  const db = openApprovalDb(':memory:');
  issueReceipt(db, {
    approvalId: randomUUID(), actionDigest: 'b'.repeat(64), capability: action.capability, taskId: action.taskId,
    sourceSha256: action.sourceSha256, outcome: 'passed', exitCode: 0, journalHead: 'd'.repeat(64), signer: keyA, now: 1000,
  });
  // The signing key rotates to key-b; the keyring keeps key-a for history.
  issueReceipt(db, {
    approvalId: randomUUID(), actionDigest: 'b'.repeat(64), capability: action.capability, taskId: action.taskId,
    sourceSha256: action.sourceSha256, outcome: 'passed', exitCode: 0, journalHead: 'e'.repeat(64), signer: keyB, now: 2000,
  });
  const result = verifyReceiptChain(db, keyring);
  assert.equal(result.valid, true);
  assert.equal(result.count, 2);
  // Without the retired key the historical receipt can no longer be verified.
  assert.equal(verifyReceiptChain(db, { 'key-b': keyB.publicKey }).reason, 'unknown_key');
  db.close();
});

test('an approved execution produces a receipt bound to approval, commit and artifact', async () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  const commitSha = 'f'.repeat(40);
  const result = await executeApprovedSyntax(db, { approvalId: request.id, action, commitSha }, {
    runProfile: async () => ({ passed: true, stdout: `JULES_PINNED_SYNTAX_OK ${action.sourceSha256}\n`, exitCode: 0, timedOut: false, truncated: false }),
    now: () => 1002,
    receiptSigner: keyA,
  });
  assert.equal(result.started, true);
  assert.equal(result.passed, true);
  assert.ok(result.receiptId);
  const row = db.prepare('SELECT payload_json FROM execution_receipts WHERE receipt_id=?').get(result.receiptId);
  const receipt = JSON.parse(row.payload_json);
  assert.equal(receipt.approvalId, request.id);
  assert.equal(receipt.commitSha, commitSha);
  assert.equal(receipt.artifact.sha256, action.sourceSha256);
  assert.equal(receipt.outcome, 'passed');
  assert.ok(receipt.journalHead);
  assert.equal(verifyReceipt(receipt, keyring).valid, true);
  assert.equal(verifyReceiptChain(db, keyring).valid, true);
  db.close();
});

test('execution without a signing key records no receipt', async () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  const result = await executeApprovedSyntax(db, { approvalId: request.id, action }, {
    runProfile: async () => ({ passed: true, stdout: `JULES_PINNED_SYNTAX_OK ${action.sourceSha256}\n`, exitCode: 0, timedOut: false, truncated: false }),
    now: () => 1002,
    env: {},
  });
  assert.equal(result.started, true);
  assert.equal(result.receiptId, null);
  ensureReceiptStore(db);
  assert.equal(db.prepare('SELECT count(*) AS n FROM execution_receipts').get().n, 0);
  db.close();
});
