import { randomUUID } from 'node:crypto';
import {
  consumeApprovalWithEvent, appendExecutionEvent, approvalStatus, actionDigest, recoverInterruptedExecutions,
  insertExecutionEvent,
} from './capability-approvals.mjs';
import { runOpenShellProfile } from './openshell-adapter.mjs';
import {
  signReceipt, insertReceiptInTransaction, ensureReceiptStore, receiptChainHead, keyringForSigner, signerFromEnv,
  receiptsRequired,
} from './execution-receipts.mjs';
import { verifyCommitBinding } from './commit-binding.mjs';

/**
 * Execute only a pinned syntax check in an already-provisioned sandbox.
 * This is a limited adapter; it does not attest sandbox isolation or provision mounts.
 */
export async function executeApprovedSyntax(db, request, options = {}) {
  const { approvalId, action } = request || {};
  if (typeof approvalId !== 'string' || !/^[0-9a-f-]{36}$/.test(approvalId)) throw Error('Invalid approval ID');
  if (action?.capability !== 'verify.syntax') throw Error('Only syntax capability is executable');
  const run = options.runProfile || runOpenShellProfile;
  const environment = options.env || process.env;
  const now = options.now || (() => Date.now());
  // A signing key turns each execution into a verifiable Ed25519 receipt.
  const signer = options.receiptSigner || signerFromEnv(environment);
  // Production and identity staging must not execute without a signed receipt.
  if (!signer && receiptsRequired(environment)) {
    return { started: false, reason: 'Receipt signing key required in production; refusing unsigned execution' };
  }
  const keyring = options.receiptKeyring || (signer ? keyringForSigner(signer) : null);

  // Journal entries left open by a crashed process are marked failed first.
  recoverInterruptedExecutions(db, now());

  const prior = approvalStatus(db, approvalId);
  if (!prior || prior.state !== 'approved' || prior.expires_at <= now() || prior.action_digest !== actionDigest(action))
    return { started: false, reason: 'Approval absent, expired, mismatched or consumed' };

  // A commit SHA is only recorded when independent repository evidence proves
  // that commit contains the exact pinned source the approval authorised.
  let binding = null;
  if (request.commit) {
    try {
      binding = await verifyCommitBinding({
        owner: request.commit.owner, repo: request.commit.repo, sha: request.commit.sha,
        path: request.commit.path, expectedSha256: action.sourceSha256,
        fetchImpl: options.fetchCommit, token: environment.GITHUB_TOKEN || null,
      });
    } catch (error) {
      return { started: false, reason: 'Commit binding not verified: ' + error.message };
    }
  }
  const commitSha = binding?.sha ?? null;
  const artifactPath = binding?.path ?? 'target.mjs';

  // Consumption and the 'started' journal entry commit together. Approval is
  // consumed before ANY sandbox invocation. The fixed profile performs digest
  // verification and parse on identical bytes in one process.
  const consumed = consumeApprovalWithEvent(db, approvalId, action, 'started',
    { capability: action.capability, sourceSha256: action.sourceSha256 }, now());
  if (!consumed) return { started: false, reason: 'Approval absent, expired, mismatched or consumed' };

  // The terminal journal event and the signed receipt commit in one
  // transaction: the journal never shows an outcome without its receipt.
  const recordOutcome = (event, detail, outcome) => {
    ensureReceiptStore(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      const eventHash = insertExecutionEvent(db, approvalId, event, detail, now());
      let receipt = null;
      if (signer) {
        receipt = signReceipt({
          receiptId: randomUUID(),
          issuedAt: now(),
          approvalId,
          actionDigest: actionDigest(action),
          capability: action.capability,
          taskId: action.taskId,
          sourceSha256: action.sourceSha256,
          commitSha,
          artifact: { path: artifactPath, sha256: action.sourceSha256 },
          outcome,
          exitCode: detail.exitCode ?? null,
          timedOut: !!detail.timedOut,
          truncated: !!detail.truncated,
          journalHead: eventHash,
          previous: receiptChainHead(db),
        }, signer);
        insertReceiptInTransaction(db, receipt, keyring);
      }
      db.exec('COMMIT');
      return receipt;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };

  try {
    const result = await run('pinned-syntax', { env: environment, sourceSha256: action.sourceSha256 });
    const verified = result.passed === true && result.stdout?.trim() === `JULES_PINNED_SYNTAX_OK ${action.sourceSha256}`;
    const receipt = recordOutcome(verified ? 'completed' : 'failed', {
      exitCode: result.exitCode, timedOut: !!result.timedOut, truncated: !!result.truncated,
    }, verified ? 'passed' : 'failed');
    return {
      started: true, passed: verified, exitCode: result.exitCode, timedOut: !!result.timedOut, truncated: !!result.truncated,
      receiptId: receipt?.receiptId ?? null,
      commitSha,
    };
  } catch (error) {
    try { recordOutcome('failed', { reason: 'sandbox_invocation_error' }, 'failed'); }
    catch (recordError) { appendExecutionEvent(db, approvalId, 'failed', { reason: 'receipt_record_failed' }, now()); }
    throw error;
  }
}
