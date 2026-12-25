# RC3 — receipt hardening (C01–C08)

Follows `docs/RC2_RC3_EXECUTION_EVIDENCE.md`. Status: release candidate; the
100-point rubric is not qualified.

| ID | Priority | Change |
| --- | --- | --- |
| C01 | P0 | The receipt chain head is read inside the `BEGIN IMMEDIATE` append transaction (`insertReceiptInTransaction`). `issueReceipt` retries on a moved head. A three-process test keeps one linear chain. |
| C02 | P1 | `appendReceipt` / `insertReceiptInTransaction` verify the Ed25519 signature against the keyring before storing anything; a tampered or unknown-key receipt is rejected. |
| C03 | P1 | Signed checkpoints: `createCheckpoint` / `verifyCheckpoint`; `verifyReceiptChain(db, keyring, { checkpoint })` returns `tail_truncated` when the stored chain is shorter than the checkpoint, and `checkpoint_mismatch` when the anchored prefix differs. CLI: `npm run receipt:checkpoint`, `npm run receipt:verify -- --checkpoint <file>`. |
| C04 | P1 | The terminal execution-journal event and the signed receipt commit in one transaction (`executeApprovedSyntax` → `recordOutcome`); a failed receipt write rolls the journal event back too. |
| C05 | P1 | A commit SHA is accepted only after `verifyCommitBinding` (`lib/commit-binding.mjs`) proves the commit exists in the named repository and the file at `path` in that commit hashes to the pinned source digest. An unverified binding refuses the execution and leaves the approval unconsumed. |
| C06 | P1 | `receiptsRequired(env)` — production (`NODE_ENV=production`), identity staging (`JULES_AUTH_ENABLED=true`) or `JULES_REQUIRE_RECEIPTS=true` refuse unsigned execution; `JULES_REQUIRE_RECEIPTS=false` is the explicit local opt-out. |
| C07 | P1 | Keyring lifecycle: entries are `{ publicKey, status: active|retired|revoked }`. `rotateSigningKey` retires the old active key and activates the new one; `revokeSigningKey` makes verification fail with `key_revoked`; `activeSigningKeyId` enforces one active key. Retired keys still verify historical receipts. |
| C08 | P2 | `validateReceiptShape` enforces UUID/hex formats, capability allowlist, artifact digest = source digest, integer exit codes and boolean flags; chain verification also checks the stored `key_id`, `issued_at`, `receipt_id` and `approval_id` columns against the payload. |

## Using the receipt tooling

```bash
npm run receipt:key -- --key-id rc3-2026a --out .jules-state/receipt-key.pem   # key + public keyring
JULES_RECEIPT_SIGNING_KEY_FILE=.jules-state/receipt-key.pem npm run execute:approved -- <approval-uuid>
npm run receipt:checkpoint -- --out receipt-checkpoint.json                   # external anchor
npm run receipt:verify -- --keys-file keyring.json --checkpoint receipt-checkpoint.json
```

Rotate by adding the new key to `JULES_RECEIPT_KEYS` and changing
`JULES_RECEIPT_KEY_ID`; retire and revoke entries with `rotateSigningKey` /
`revokeSigningKey` in the published keyring.

## Not covered

Cross-tenant HTTP qualification, live OpenShell and provider credentials,
durable agent orchestration and workspace/UI work (RC4), and the evidence-based
100-point score (RC5) remain open.
