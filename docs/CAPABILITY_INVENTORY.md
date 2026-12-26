# Capability inventory (generated)

Generated from the repository source by `npm run docs:capabilities`. Do not edit by hand.
A module listed here exists in source; it is not a claim that it is production-qualified.

## Library and worker modules

| Module | Exported capabilities | Lines |
| --- | --- | --- |
| `lib/access-mode.mjs` | `localAccessPermitted` | 7 |
| `lib/approved-execution.mjs` | `executeApprovedSyntax` | 113 |
| `lib/capability-approvals.mjs` | `actionDigest`, `appendExecutionEvent`, `approvalStatus`, `canonicalAction`, `consumeApproval`, `consumeApprovalWithEvent`, `decideApproval`, `insertExecutionEvent`, `lastExecutionEventHash`, `openApprovalDb`, `recoverInterruptedExecutions`, `requestApproval`, `verifyExecutionChain` | 150 |
| `lib/capability-state.mjs` | `CAPABILITY`, `capabilityState`, `hostSnapshot` | 29 |
| `lib/claw-commands.js` | `HELP`, `parseClawCommand` | 28 |
| `lib/commit-binding.mjs` | `verifyCommitBinding` | 41 |
| `lib/desk.js` | `getPool`, `validateDesk` | 22 |
| `lib/execution-receipts.mjs` | `CAPABILITIES`, `RECEIPT_VERSION`, `activeSigningKeyId`, `appendReceipt`, `canonicalize`, `createCheckpoint`, `ensureReceiptStore`, `generateSigningKey`, `insertReceiptInTransaction`, `issueReceipt`, `keyringForSigner`, `keyringFromEnv`, `normalizeKeyring`, `payloadDigest`, `publicKeyFromPrivate`, `receiptChainHead`, `receiptsRequired`, `revokeSigningKey`, `rotateSigningKey`, `signReceipt`, `signerFromEnv`, `validateReceiptShape`, `verifyCheckpoint`, `verifyReceipt`, `verifyReceiptChain` | 309 |
| `lib/gateway-failover.js` | `configuredModels`, `gatewayUrl`, `localModelConfig`, `modelChain`, `shouldFailover`, `validateChat` | 32 |
| `lib/github-evidence.js` | `parseGitHubPullRequestUrl`, `pullRequestEvidence`, `summarizeCheckRuns` | 70 |
| `lib/github-tree.js` | `flattenTree`, `permittedRepository`, `safeRef` | 17 |
| `lib/jules.js` | `failure`, `jules`, `sessionId` | 33 |
| `lib/local-memory.mjs` | `forget`, `openMemory`, `openMemoryForTenant`, `recall`, `remember`, `validateMemory` | 75 |
| `lib/nvidia-integration.mjs` | `nvidiaCapabilities`, `parseSkillSpectorReport`, `resolveSkillDirectory`, `runBounded`, `scanLocalSkill`, `validateSkillName` | 94 |
| `lib/openshell-adapter.mjs` | `buildOpenShellArgs`, `openShellStatus`, `runOpenShellProfile` | 83 |
| `lib/orchestration.mjs` | `LEASE_STALE_AFTER`, `MAX_ATTEMPTS`, `RUN_STATUSES`, `WORKFLOWS`, `cancelRun`, `claimRun`, `completeStep`, `createRun`, `executeRun`, `failStep`, `finishRun`, `getRun`, `heartbeatRun`, `listRuns`, `nextPendingStep`, `recoverStaleRuns`, `startStep`, `stepsFor`, `validateRunInput` | 206 |
| `lib/provider-authorization.mjs` | `PROVIDERS`, `authorizeProvider`, `listProviderAuthorizations`, `providerAuthorized`, `providerForPath`, `revokeProvider`, `validateProvider` | 65 |
| `lib/provider-guard.mjs` | `requireProviderAccess` | 19 |
| `lib/quotas.js` | `consumeQuota`, `consumeScopedQuotas`, `quotaScope` | 91 |
| `lib/request-identity.mjs` | `assertPermission`, `lookupMemberships`, `requestIdentity` | 63 |
| `lib/self-hosted-auth.mjs` | `authConfiguration`, `selfHostedAuth` | 39 |
| `lib/skill-source-catalog.mjs` | `sources` | 88 |
| `lib/skill-supply-chain.mjs` | `fetchPinnedSkill`, `inspectSkillSubmission`, `listSkillSources`, `validateSkillSubmission` | 80 |
| `lib/swarm.js` | `runSwarmReview`, `swarmConfiguration`, `validateSwarmRequest` | 74 |
| `lib/tenant-db.mjs` | `LOCAL_TENANT`, `validateTenantId`, `withTenantTransaction` | 35 |
| `lib/verification.js` | `PROFILES`, `validateJobId`, `validateVerificationJob` | 13 |
| `worker/database-role.mjs` | `assertWorkerDatabaseRole`, `databaseUsername`, `inspectWorkerDatabaseRole`, `roleProblems` | 45 |
| `worker/leases.mjs` | `LEASE_STALE_AFTER`, `cancellationRequested`, `claimJob`, `finishJob`, `heartbeatJob`, `recoverStaleJobs`, `startLeaseHeartbeat` | 100 |
| `worker/policy.mjs` | `DEFAULT_EXECUTION_TIMEOUT_MS`, `assertRepositoryBudget`, `containerNameFor`, `exceedsByteBudget`, `gitEnvironment`, `measureCountObjects`, `parseDiskUsage`, `parsePinnedImage`, `parseRepositoryBudget`, `repositoryPreflight` | 110 |
| `worker/verifier.mjs` | — | 230 |

## API routes

| Route | Handlers |
| --- | --- |
| `/api/auth/[...all]` | — |
| `/api/capabilities` | GET, POST |
| `/api/desk` | GET, POST |
| `/api/gateway/chat` | POST |
| `/api/github/evidence` | GET |
| `/api/github/tree` | GET |
| `/api/integrations/nvidia` | GET, POST |
| `/api/integrations/skills/fetch` | POST |
| `/api/integrations/skills` | GET, POST |
| `/api/memory` | GET, POST |
| `/api/providers` | DELETE, GET, POST |
| `/api/runs/[id]` | DELETE, GET |
| `/api/runs` | GET, POST |
| `/api/sessions/[id]/activities` | GET |
| `/api/sessions/[id]/approve` | POST |
| `/api/sessions/[id]/message` | POST |
| `/api/sessions/[id]` | GET |
| `/api/sessions` | GET, POST |
| `/api/sources` | GET |
| `/api/swarm` | POST |
| `/api/verification/[id]` | DELETE, GET |
| `/api/verification` | GET, POST |

## Database migrations

| Migration | Purpose |
| --- | --- |
| `migrations/0001_desk.sql` | Single-operator evidence journal. Entries are user-authored notes, not automatically verified test results. |
| `migrations/0002_verification_jobs.sql` | Durable verification jobs. Only the worker may update execution fields. |
| `migrations/0003_worker_leases.sql` | Apply after 0002; stop pre-v0.6 workers before migrating. |
| `migrations/0004_audit_quotas.sql` | Apply before enabling the new quota-gated verification queue. |
| `migrations/0005_tenant_desk.sql` | Run only after deploying tenant-scoped desk routes. This migration intentionally |
| `migrations/0006_tenant_memberships.sql` | Better Auth user IDs are validated by the auth service, never accepted from |
| `migrations/0007_tenant_verification.sql` | Stop old workers and deploy tenant-scoped routes before this migration. |
| `migrations/0008_quota_scope.sql` | Apply before deploying the scoped quota helper. |
| `migrations/0009_tenant_provider_authorizations.sql` | Apply before deploying the tenant-scoped provider guards. |
| `migrations/0010_agent_runs.sql` | Durable agent workflow runs. A run is a small state machine stored in |

## Tests

| Test file |
| --- |
| `tests/access-mode.test.mjs` |
| `tests/approved-execution.test.mjs` |
| `tests/capability-approvals.test.mjs` |
| `tests/capability-docs.test.mjs` |
| `tests/claw-commands.test.mjs` |
| `tests/desk.test.mjs` |
| `tests/execution-receipts.test.mjs` |
| `tests/github-evidence.test.mjs` |
| `tests/integrations.test.mjs` |
| `tests/jules.test.mjs` |
| `tests/lease-integration.mjs` |
| `tests/local-first.test.mjs` |
| `tests/nvidia-integration.test.mjs` |
| `tests/openshell-adapter.test.mjs` |
| `tests/orchestration.test.mjs` |
| `tests/pinned-fetch.test.mjs` |
| `tests/provider-authorization.test.mjs` |
| `tests/quotas-concurrency.test.mjs` |
| `tests/quotas.test.mjs` |
| `tests/recovery-concurrency.test.mjs` |
| `tests/request-identity.test.mjs` |
| `tests/self-hosted-auth.test.mjs` |
| `tests/skill-supply-chain.test.mjs` |
| `tests/swarm.test.mjs` |
| `tests/tenant-db.test.mjs` |
| `tests/verification.test.mjs` |
| `tests/version.test.mjs` |
| `tests/worker-policy.test.mjs` |
