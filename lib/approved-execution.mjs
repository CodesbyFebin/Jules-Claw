import { consumeApprovalWithEvent, appendExecutionEvent, approvalStatus, actionDigest, recoverInterruptedExecutions, lastExecutionEventHash } from './capability-approvals.mjs';
import { runOpenShellProfile } from './openshell-adapter.mjs';
import { issueReceipt, signerFromEnv } from './execution-receipts.mjs';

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

  // Journal entries left open by a crashed process are marked failed first.
  recoverInterruptedExecutions(db, now());

  const prior = approvalStatus(db, approvalId);
  if (!prior || prior.state !== 'approved' || prior.expires_at <= now() || prior.action_digest !== actionDigest(action))
    return { started: false, reason: 'Approval absent, expired, mismatched or consumed' };

  // Consumption and the 'started' journal entry commit together. Approval is
  // consumed before ANY sandbox invocation. The fixed profile performs digest
  // verification and parse on identical bytes in one process.
  const consumed = consumeApprovalWithEvent(db, approvalId, action, 'started',
    { capability: action.capability, sourceSha256: action.sourceSha256 }, now());
  if (!consumed) return { started: false, reason: 'Approval absent, expired, mismatched or consumed' };

  const receiptFor = (outcome, detail) => signer ? issueReceipt(db, {
    approvalId,
    actionDigest: actionDigest(action),
    capability: action.capability,
    taskId: action.taskId,
    sourceSha256: action.sourceSha256,
    commitSha: typeof request.commitSha === 'string' ? request.commitSha : null,
    outcome,
    exitCode: detail.exitCode ?? null,
    timedOut: !!detail.timedOut,
    truncated: !!detail.truncated,
    journalHead: lastExecutionEventHash(db, approvalId),
    signer,
    now: now(),
  }) : null;

  try {
    const result = await run('pinned-syntax', { env: environment, sourceSha256: action.sourceSha256 });
    const verified = result.passed === true && result.stdout?.trim() === `JULES_PINNED_SYNTAX_OK ${action.sourceSha256}`;
    appendExecutionEvent(db, approvalId, verified ? 'completed' : 'failed', {
      exitCode: result.exitCode, timedOut: !!result.timedOut, truncated: !!result.truncated,
    }, now());
    const receipt = receiptFor(verified ? 'passed' : 'failed', result);
    return {
      started: true, passed: verified, exitCode: result.exitCode, timedOut: !!result.timedOut, truncated: !!result.truncated,
      receiptId: receipt?.receiptId ?? null,
    };
  } catch (error) {
    appendExecutionEvent(db, approvalId, 'failed', { reason: 'sandbox_invocation_error' }, now());
    receiptFor('failed', { exitCode: null, timedOut: false, truncated: false });
    throw error;
  }
}
