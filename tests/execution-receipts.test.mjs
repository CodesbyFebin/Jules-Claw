import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  generateSigningKey, signReceipt, verifyReceipt, appendReceipt, verifyReceiptChain, receiptChainHead,
  canonicalize, payloadDigest, issueReceipt, ensureReceiptStore, keyringForSigner,
  createCheckpoint, verifyCheckpoint, rotateSigningKey, revokeSigningKey, activeSigningKeyId, validateReceiptShape,
} from '../lib/execution-receipts.mjs';
import { openApprovalDb, requestApproval, decideApproval, lastExecutionEventHash } from '../lib/capability-approvals.mjs';
import { executeApprovedSyntax } from '../lib/approved-execution.mjs';

const action = { taskId: 'receipt_task_01', capability: 'verify.syntax', sourceSha256: 'a'.repeat(64) };
const keyA = generateSigningKey('key-a');
const keyB = generateSigningKey('key-b');
const keyring = { 'key-a': keyA.publicKey, 'key-b': keyB.publicKey };

function payload(overrides = {}) {
  return {
    version: 1,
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

const runner = { passed: true, stdout: `JULES_PINNED_SYNTAX_OK ${action.sourceSha256}\n`, exitCode: 0, timedOut: false, truncated: false };

test('a signed receipt verifies and a tampered receipt does not', () => {
  const receipt = signReceipt(payload(), keyA);
  assert.equal(verifyReceipt(receipt, keyring).valid, true);
  assert.equal(verifyReceipt({ ...receipt, outcome: 'failed' }, keyring).reason, 'bad_signature');
  assert.equal(verifyReceipt({ ...receipt, commitSha: 'e'.repeat(40) }, keyring).reason, 'bad_signature');
  assert.equal(verifyReceipt({ ...receipt, signature: { ...receipt.signature, keyId: 'key-b' } }, keyring).reason, 'bad_signature');
  assert.equal(verifyReceipt({ ...receipt, signature: { ...receipt.signature, keyId: 'missing' } }, keyring).reason, 'unknown_key');
  assert.equal(verifyReceipt({ ...receipt, signature: undefined }, keyring).reason, 'missing_signature');
  assert.equal(verifyReceipt({ ...receipt, outcome: 'maybe' }, keyring).valid, false);
});

test('receipt shape rejects malformed digests and inconsistent metadata (C08)', () => {
  assert.equal(validateReceiptShape(payload()), null);
  assert.equal(validateReceiptShape(payload({ actionDigest: 'zz'.repeat(32) })), 'invalid_action_digest');
  assert.equal(validateReceiptShape(payload({ sourceSha256: 'short' })), 'invalid_source_sha256');
  assert.equal(validateReceiptShape(payload({ commitSha: 'c'.repeat(39) })), 'invalid_commit_sha');
  assert.equal(validateReceiptShape(payload({ journalHead: 'nothex' })), 'invalid_journal_head');
  assert.equal(validateReceiptShape(payload({ previous: 'nope' })), 'invalid_previous');
  assert.equal(validateReceiptShape(payload({ artifact: { path: 'target.mjs', sha256: 'b'.repeat(64) } })), 'artifact_digest_mismatch');
  assert.equal(validateReceiptShape(payload({ capability: 'shell.exec' })), 'invalid_capability');
  assert.equal(validateReceiptShape(payload({ receiptId: 'not-a-uuid' })), 'invalid_receipt_id');
  assert.equal(validateReceiptShape(payload({ issuedAt: 'now' })), 'invalid_issued_at');
  assert.equal(validateReceiptShape(payload({ exitCode: 1.5 })), 'invalid_exit_code');
  assert.equal(validateReceiptShape(payload({ timedOut: 'no' })), 'invalid_result_flags');
});

test('canonical form is stable and the digest covers the whole payload', () => {
  const a = { b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } };
  const b = { a: { c: null, d: [3, { x: 2, y: 1 }] }, b: 1 };
  assert.equal(canonicalize(a), canonicalize(b));
  const receipt = signReceipt(payload(), keyA);
  assert.equal(payloadDigest(receipt), payloadDigest({ ...receipt, signature: undefined }));
  assert.notEqual(payloadDigest(receipt), payloadDigest({ ...receipt, exitCode: 1 }));
});

test('append verifies the signature cryptographically before storing (C02)', () => {
  const db = openApprovalDb(':memory:');
  const receipt = signReceipt(payload(), keyA);
  const tampered = { ...receipt, outcome: 'failed' };
  assert.throws(() => appendReceipt(db, tampered, keyring), /Receipt rejected: bad_signature/);
  assert.throws(() => appendReceipt(db, receipt, {}), /Receipt rejected: unknown_key/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM execution_receipts').get().n, 0);
  appendReceipt(db, receipt, keyring);
  assert.equal(db.prepare('SELECT count(*) AS n FROM execution_receipts').get().n, 1);
  db.close();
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
  assert.throws(() => appendReceipt(db, first, keyring), /chain link mismatch|replay/);
  // A second receipt for the same approval is refused.
  assert.throws(() => appendReceipt(db, signReceipt(payload({ previous: receiptChainHead(db), approvalId: first.approvalId }), keyA), keyring), /replay/i);

  // Removing the first receipt breaks the chain.
  db.prepare('DELETE FROM execution_receipts WHERE seq=1').run();
  assert.equal(verifyReceiptChain(db, keyring).valid, false);
  db.close();
});

test('a trusted checkpoint detects tail truncation (C03)', () => {
  const db = openApprovalDb(':memory:');
  const make = (now) => issueReceipt(db, {
    approvalId: randomUUID(), actionDigest: 'b'.repeat(64), capability: action.capability, taskId: action.taskId,
    sourceSha256: action.sourceSha256, outcome: 'passed', exitCode: 0, journalHead: 'd'.repeat(64), signer: keyA, now,
  });
  make(1000); make(2000); make(3000);
  const checkpoint = createCheckpoint(db, keyA, 3500);
  assert.equal(checkpoint.count, 3);
  assert.equal(verifyCheckpoint(checkpoint, keyring).valid, true);
  assert.equal(verifyCheckpoint({ ...checkpoint, count: 99 }, keyring).reason, 'bad_checkpoint_signature');
  assert.equal(verifyReceiptChain(db, keyring, { checkpoint }).valid, true);

  // Receipts issued after the checkpoint are fine: it still anchors history.
  make(4000);
  assert.equal(verifyReceiptChain(db, keyring, { checkpoint }).valid, true);

  // Truncating the tail below the checkpoint is detected.
  db.prepare('DELETE FROM execution_receipts WHERE seq=4').run();
  assert.equal(verifyReceiptChain(db, keyring, { checkpoint }).valid, true);
  db.prepare('DELETE FROM execution_receipts WHERE seq=3').run();
  const truncated = verifyReceiptChain(db, keyring, { checkpoint });
  assert.equal(truncated.valid, false);
  assert.equal(truncated.reason, 'tail_truncated');

  // Rewriting a chain link is detected by the chain check itself.
  db.prepare('UPDATE execution_receipts SET chain_hash=? WHERE seq=2').run('0'.repeat(64));
  assert.equal(verifyReceiptChain(db, keyring).valid, false);
  db.close();
});

test('rotated keys still verify historical receipts; a revoked key does not (C07)', () => {
  const db = openApprovalDb(':memory:');
  issueReceipt(db, {
    approvalId: randomUUID(), actionDigest: 'b'.repeat(64), capability: action.capability, taskId: action.taskId,
    sourceSha256: action.sourceSha256, outcome: 'passed', exitCode: 0, journalHead: 'd'.repeat(64), signer: keyA, now: 1000,
  });
  const rotated = rotateSigningKey({ 'key-a': keyA.publicKey }, { keyId: 'key-b', publicKey: keyB.publicKey, now: 1500 });
  assert.equal(rotated['key-a'].status, 'retired');
  assert.equal(rotated['key-b'].status, 'active');
  assert.equal(activeSigningKeyId(rotated), 'key-b');
  assert.throws(() => rotateSigningKey(rotated, { keyId: 'key-b', publicKey: keyB.publicKey }), /already exists/);

  issueReceipt(db, {
    approvalId: randomUUID(), actionDigest: 'b'.repeat(64), capability: action.capability, taskId: action.taskId,
    sourceSha256: action.sourceSha256, outcome: 'passed', exitCode: 0, journalHead: 'e'.repeat(64), signer: keyB, now: 2000,
  });
  assert.equal(verifyReceiptChain(db, rotated).valid, true);
  assert.equal(verifyReceiptChain(db, { 'key-b': keyB.publicKey }).reason, 'unknown_key');

  const revoked = revokeSigningKey(rotated, 'key-a', 2500);
  assert.equal(revoked['key-a'].status, 'revoked');
  assert.equal(verifyReceiptChain(db, revoked).reason, 'key_revoked');
  db.close();
});

test('an approved execution produces a receipt bound to approval, artifact and journal head', async () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  const result = await executeApprovedSyntax(db, { approvalId: request.id, action }, {
    runProfile: async () => runner, now: () => 1002, receiptSigner: keyA, env: {},
  });
  assert.equal(result.started, true);
  assert.equal(result.passed, true);
  assert.ok(result.receiptId);
  const row = db.prepare('SELECT payload_json FROM execution_receipts WHERE receipt_id=?').get(result.receiptId);
  const receipt = JSON.parse(row.payload_json);
  assert.equal(receipt.approvalId, request.id);
  assert.equal(receipt.commitSha, null);
  assert.equal(receipt.artifact.sha256, action.sourceSha256);
  assert.equal(receipt.outcome, 'passed');
  assert.equal(receipt.journalHead, lastExecutionEventHash(db, request.id));
  assert.equal(verifyReceipt(receipt, keyring).valid, true);
  assert.equal(verifyReceiptChain(db, keyring).valid, true);
  db.close();
});

test('a failed receipt write rolls the terminal journal event back with it (C04)', async () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  await assert.rejects(executeApprovedSyntax(db, { approvalId: request.id, action }, {
    runProfile: async () => runner, now: () => 1002, receiptSigner: keyA, receiptKeyring: {}, env: {},
  }), /Receipt rejected/);
  const events = db.prepare('SELECT event, detail_json FROM execution_events WHERE approval_id=? ORDER BY seq').all(request.id);
  assert.deepEqual(events.map(row => row.event), ['started', 'failed']);
  assert.match(events[1].detail_json, /receipt_record_failed/);
  ensureReceiptStore(db);
  assert.equal(db.prepare('SELECT count(*) AS n FROM execution_receipts').get().n, 0);
  db.close();
});

test('production refuses unsigned execution (C06)', async () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  const refused = await executeApprovedSyntax(db, { approvalId: request.id, action }, {
    runProfile: async () => runner, now: () => 1002, env: { JULES_REQUIRE_RECEIPTS: 'true' },
  });
  assert.equal(refused.started, false);
  assert.match(refused.reason, /signing key required/i);
  // The approval was not consumed by the refused attempt.
  assert.equal(db.prepare('SELECT state FROM approvals WHERE id=?').get(request.id).state, 'approved');
  db.close();
});

test('execution without a signing key records no receipt in local mode', async () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  const result = await executeApprovedSyntax(db, { approvalId: request.id, action }, {
    runProfile: async () => runner, now: () => 1002, env: {},
  });
  assert.equal(result.started, true);
  assert.equal(result.receiptId, null);
  ensureReceiptStore(db);
  assert.equal(db.prepare('SELECT count(*) AS n FROM execution_receipts').get().n, 0);
  db.close();
});

test('a commit SHA is only recorded when independent repository evidence matches (C05)', async () => {
  const db = openApprovalDb(':memory:');
  const request = requestApproval(db, action, 1000);
  decideApproval(db, request.id, 'approved', 1001);
  const sha = 'f'.repeat(40);
  const commit = { owner: 'o', repo: 'r', sha, path: 'src/target.mjs' };
  const goodFetch = async url => {
    if (url.includes('/commits/')) return { ok: true, status: 200, json: async () => ({ sha }) };
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('the exact source') };
  };
  // The pinned digest does not match the file in that commit -> refused, approval untouched.
  const refused = await executeApprovedSyntax(db, { approvalId: request.id, action, commit }, {
    runProfile: async () => runner, now: () => 1002, receiptSigner: keyA, env: {}, fetchCommit: goodFetch,
  });
  assert.equal(refused.started, false);
  assert.match(refused.reason, /Commit binding not verified/);
  assert.equal(db.prepare('SELECT state FROM approvals WHERE id=?').get(request.id).state, 'approved');

  // A digest that matches the file in the commit binds the receipt to that commit.
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update('the exact source').digest('hex');
  const boundAction = { ...action, sourceSha256: digest };
  const boundRequest = requestApproval(db, boundAction, 1000);
  decideApproval(db, boundRequest.id, 'approved', 1001);
  const result = await executeApprovedSyntax(db, { approvalId: boundRequest.id, action: boundAction, commit }, {
    runProfile: async () => ({ ...runner, stdout: `JULES_PINNED_SYNTAX_OK ${digest}\n` }),
    now: () => 1002, receiptSigner: keyA, env: {}, fetchCommit: goodFetch,
  });
  assert.equal(result.started, true);
  assert.equal(result.commitSha, sha);
  const receipt = JSON.parse(db.prepare('SELECT payload_json FROM execution_receipts WHERE receipt_id=?').get(result.receiptId).payload_json);
  assert.equal(receipt.commitSha, sha);
  assert.equal(receipt.artifact.path, 'src/target.mjs');
  assert.equal(verifyReceiptChain(db, keyring).valid, true);
  db.close();
});

test('concurrent receipt issuance keeps one linear chain (C01)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'owll-receipts-'));
  const file = join(dir, 'approvals.sqlite');
  try {
    const db = openApprovalDb(file);
    ensureReceiptStore(db);
    db.close();
    const moduleUrl = new URL('../lib/execution-receipts.mjs', import.meta.url).href;
    const code = `
      import(${JSON.stringify(moduleUrl)}).then(async mod => {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(process.env.APPROVAL_DB);
        db.exec('PRAGMA busy_timeout=5000');
        const key = JSON.parse(process.env.SIGNER);
        const receipt = mod.issueReceipt(db, {
          approvalId: process.env.APPROVAL_ID, actionDigest: 'b'.repeat(64), capability: 'verify.syntax',
          taskId: 'receipt_task_01', sourceSha256: 'a'.repeat(64), outcome: 'passed', exitCode: 0,
          journalHead: 'd'.repeat(64), signer: key, now: Number(process.env.NOW),
        });
        db.close();
        process.stdout.write(receipt.receiptId);
      }).catch(error => { process.stderr.write(String(error && error.stack || error)); process.exit(1); });
    `;
    const run = (now) => new Promise((resolve, reject) => {
      execFile(process.execPath, ['--input-type=module', '-e', code], {
        env: {
          ...process.env, APPROVAL_DB: file, NOW: String(now),
          APPROVAL_ID: randomUUID(), SIGNER: JSON.stringify(keyA),
        },
        timeout: 30000,
      }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout));
    });
    const ids = await Promise.all([run(1000), run(1001), run(1002)]);
    assert.equal(new Set(ids).size, 3);
    const check = openApprovalDb(file);
    const chain = verifyReceiptChain(check, keyring);
    assert.equal(chain.valid, true);
    assert.equal(chain.count, 3);
    check.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
