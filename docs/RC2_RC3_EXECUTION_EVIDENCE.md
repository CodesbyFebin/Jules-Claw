# RC2 / RC3 — execution hardening, signed receipts and qualification

Follows `docs/RC1_SECURITY_FOUNDATION.md`. Status: **release candidate, not a
production qualification.** This document records the B01–B06 findings from
the RC1 source review and what was changed for them.

## Finding → change

| ID | Priority | Change |
| --- | --- | --- |
| B01 | P0 | A run of consecutive heartbeat errors (default 3, `VERIFIER_HEARTBEAT_FAILURES`) ends the attempt: ownership can no longer be proven, so the worker stops execution and writes no result. A single transient error is reported but does not stop the run (`worker/leases.mjs` → `startLeaseHeartbeat`). |
| B02 | P0 | A heartbeat renews only an unexpired lease: `heartbeat_at > now() - stale interval`. A worker that stalled past the 5-minute stale window cannot resurrect its attempt before recovery runs. |
| B03 | P0 | `finishJob` requires the same unexpired lease in addition to `worker_id`, `attempts` and `status='running'`. A refused result is logged; the job stays for recovery. |
| B04 | P1 | Pre-fetch budget: the GitHub API repository size is checked before any object is transferred (`repositoryPreflight`). A GitHub rate-limit answer (403/429) is tolerated because a disk-growth watchdog (`du -sb` every 500 ms) aborts the fetch once the byte budget is exceeded. |
| B05 | P1 | `recoverInterruptedExecutions` selects and records inside one `BEGIN IMMEDIATE` transaction; `tests/recovery-concurrency.test.mjs` runs three recovery processes concurrently and asserts exactly one `failed` event, and that an active execution inside the stale window is untouched. |
| B06 | P1 | Ed25519 signed execution receipts (`lib/execution-receipts.mjs`), chained, replay-protected, with key rotation — see below. |

## Signed execution receipts (RC3)

A receipt is issued for every approved execution when a signing key is
configured (`JULES_RECEIPT_SIGNING_KEY` or `JULES_RECEIPT_SIGNING_KEY_FILE`
plus `JULES_RECEIPT_KEY_ID`). It binds:

- `approvalId`, `actionDigest`, `capability`, `taskId`, `sourceSha256`
- `commitSha` (when the request supplies one) and `artifact.sha256`
- `outcome`, `exitCode`, `timedOut`, `truncated`
- `journalHead`: the hash of the last execution-journal event for the approval
- `previous`: the previous receipt's chain hash

Storage is the approval SQLite database (`execution_receipts`): the receipt ID
and the approval ID are unique (replay is rejected), and each row stores the
chain hash over the prior chain hash and the payload digest. Removing,
reordering or editing a receipt breaks verification.

Verification is independent of the executor:

```bash
node scripts/receipt-key.mjs --key-id rc3-2026a --out .jules-state/receipt-key.pem
node scripts/verify-receipts.mjs --db .jules-state/approvals.sqlite --keys-file keyring.json
```

`verifyReceiptChain` checks every signature against the keyring (which may
hold rotated keys, so historical receipts stay verifiable), the payload
digest, the chain link and the receipt link. Exit code 0 means the whole
chain verifies.

## Docker worker lifecycle qualification (RC2)

`scripts/qualify-worker-docker.mjs` runs against a disposable PostgreSQL and
Docker (GitHub Actions workflow `qualification-worker.yml`):

1. queues a job for the pull-request head commit and starts a real worker;
2. asserts the job is claimed exactly once, reaches a terminal state with an
   exit code and timestamps, records the audit transition and leaves no
   container behind (`docker ps -a`);
3. plants a stale lease, waits for recovery to mark it `infra_failure`, then
   asserts the recovered attempt can neither heartbeat nor finish.

## Still open

- Cross-tenant HTTP qualification against a running deployment (two sessions,
  two tenants, forged headers, expiry) — not implemented here.
- Real OpenShell execution and live provider credentials.
- Durable agent orchestration, workspace/UI upgrades and cross-browser
  accessibility testing (RC4).
- Reproducible performance benchmarks and the evidence-based 100-point score
  (RC5); the SBOM artifact is produced in CI.
