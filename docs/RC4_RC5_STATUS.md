# RC4 / RC5 — durable runs, cross-tenant HTTP qualification and reproducible benchmarks

Follows `docs/RC3_RECEIPT_HARDENING.md`. Status: release candidate; the
100-point rubric is not qualified (see `docs/QUALIFICATION_RUBRIC.md`).

## Durable agent runs (RC4)

`migrations/0010_agent_runs.sql` adds `agent_runs` and `agent_run_steps` with
row-level security per tenant. `lib/orchestration.mjs` is the durable state
machine:

- `createRun(pool, tenantId, { kind, input })` writes the run and its steps in
  one transaction. The only defined workflow is `verify.pr`:
  `resolve-pr → record-evidence → enqueue-verification`.
- `claimRun` takes the oldest queued run with `FOR UPDATE SKIP LOCKED` and
  increments `attempts`; `heartbeatRun`, `startStep`, `completeStep` and
  `finishRun` are all fenced on `lease_owner`, `attempts` and
  `status='running'` (and on an unexpired lease for the heartbeat).
- `recoverStaleRuns` returns an expired run to the queue so another worker
  resumes from the first pending step; after `MAX_ATTEMPTS` (3) it fails.
- `executeRun` runs the pending steps in order with caller-supplied handlers;
  a completed step is never repeated and a missing handler fails the run
  instead of hanging.

API (tenant-scoped, in the proxy allowlist): `GET/POST /api/runs` and
`GET/DELETE /api/runs/:id`.

## Cross-tenant HTTP qualification (RC2/RC4)

`scripts/qualify-cross-tenant-http.mjs` + `.github/workflows/qualification-http.yml`
boot the built server with session identity enabled against a disposable
PostgreSQL, migrate Better Auth, sign up two users through the auth API,
provision two tenants and assert:

`session_required · tampered_cookie_refused · desk_isolation ·
forged_tenant_header_refused · own_tenant_selection · forged_user_header_ignored ·
memory_isolation · provider_grant_isolation · verification_scope · run_isolation ·
unqualified_route_closed`

The run also found and fixed a real defect: the proxy compared the `Origin`
header with the normalised `nextUrl.origin` (`http://localhost:3000`) instead
of the request `Host`, so a same-origin mutation on `127.0.0.1:3000` was
refused.

## Reproducible benchmark (RC5)

`scripts/benchmark.mjs` accepts `--repeats N` (1–5) and `--out <file>` and
records the environment manifest (node, platform, arch, os release, cpu model,
cpu count, memory), the lockfile and task-manifest digests, and per-task
`durationsMs`, `medianMs`, `minMs`, `maxMs`. CI runs three repeats and uploads
`benchmark.json`. A `receipt-crypto` profile was added.

## Still open

- Live provider credentials and real OpenShell execution.
- Browser (Chromium/Firefox/WebKit) accessibility testing — no browser run exists.
- Long-running stress and multi-host worker operation.
