# RC1 — Security foundation (Open Web LLM Ultimate 2.0 MAX, release candidate 1)

Status: **release candidate, not a production qualification.** This document
records what changed for the fifteen source-audit findings (A01–A15) and what
still needs a live environment to prove.

## Finding → change

| ID | Priority | Change |
| --- | --- | --- |
| A01 | P0 | Qualification evidence extended: `scripts/qualify-postgres.mjs` and the disposable PostgreSQL workflow cover the new tables, worker role attributes and scoped quotas. Cross-tenant HTTP testing against a real deployment is still outstanding. |
| A02 | P0 | `worker/verifier.mjs` stops execution when the lease heartbeat returns false: the in-flight step is aborted, the container removed, and no result is written for that attempt (`worker/leases.mjs` → `startLeaseHeartbeat`). |
| A03 | P0 | Attempt fencing: every lease statement matches `worker_id`, `attempts` and `status='running'`; the container is named `open-jules-<job>-a<attempt>` and stale recovery removes only the recovered attempt's container. |
| A04 | P1 | Repository budgets after fetch: `git count-objects -v` bytes/objects and `du -sb` working tree; over budget fails the job. `VERIFIER_MAX_REPO_BYTES` (256 MiB), `VERIFIER_MAX_REPO_OBJECTS` (100000). |
| A05 | P1 | Git runs with an allowlisted environment (`worker/policy.mjs` → `gitEnvironment`); worker database URL and provider tokens are not inherited. |
| A06 | P1 | Worker verifies the live database role (`worker/database-role.mjs`): non-superuser, `BYPASSRLS`, not the web application role, no CREATE / INSERT / DELETE / TRUNCATE on the queue. URL equality is no longer the check. |
| A07 | P1 | Tenant-scoped provider authorization: `tenant_provider_authorizations` (migration 0009, RLS), `lib/provider-authorization.mjs`, `lib/provider-guard.mjs`, guard on every provider route, admin API `/api/providers`, proxy allows provider routes through only because they check their own grant. Default deny. |
| A08 | P1 | Quota buckets keyed by `(operation, scope, window_start)`; `consumeScopedQuotas` charges tenant, user and provider budgets in one atomic statement; scopes are hashed. Migration 0008. |
| A09 | P1 | `consumeApprovalWithEvent` consumes the approval and appends the `started` journal entry in one SQLite transaction; `recoverInterruptedExecutions` marks a `started` entry with no terminal event as `failed` (`worker_interrupted`) after 15 minutes. |
| A10 | P1 | `VERIFIER_IMAGE` must be digest-pinned (`name@sha256:<64 hex>`); a mutable tag refuses to start. CI pins the verifier image digest it built. |
| A11 | P1 | Independent execution watchdog removes the container at the deadline; container removal is verified with `docker inspect`; a cleanup failure is recorded and ends the job `infra_failure`. |
| A12 | P2 | `package.json` and `package-lock.json` are 0.8.0, matching the newest README version section; `tests/version.test.mjs` fails on drift. |
| A13 | P2 | `docs/CAPABILITY_INVENTORY.md` is generated from source by `npm run docs:capabilities`; `tests/capability-docs.test.mjs` fails when it is stale. |
| A14 | P2 | Proxy responses and the Basic-auth realm use Open Web LLM branding. |
| A15 | P2 | A user with several active memberships selects one with `x-tenant-id`; the selection is matched against the session's own memberships (409 when ambiguous, 403 when not a membership). |

## Deploy order

1. Back up PostgreSQL, stop verifier workers.
2. Apply `migrations/0008_quota_scope.sql` and `migrations/0009_tenant_provider_authorizations.sql`
   (both are safe to re-run).
3. Deploy the updated web application. Grant provider access per tenant through
   `POST /api/providers` (`{"provider":"jules"}`) as an owner or admin; nothing is
   granted by default.
4. Provision the worker role: `NOSUPERUSER`, `BYPASSRLS`, `SELECT, UPDATE` on
   `verification_jobs` only. Point `WORKER_DATABASE_URL` at it and
   `VERIFIER_IMAGE` at a digest-pinned image, then start the worker.
5. Existing `request_quotas` rows become the `global` scope and are no longer
   read by scoped callers; they expire with their window.

## Not qualified by this change

- Real PostgreSQL RLS, cross-tenant HTTP and concurrency qualification on a
  deployed database (CI workflow `qualification-postgres.yml`).
- A live Docker worker run: container startup, watchdog timing and cleanup.
- Live provider credentials, OpenShell, and signed execution receipts (RC3).
- The 100-point production rubric from the proposal is a target, not a score.
