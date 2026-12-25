# Open Jules isolated verifier

This worker must run separately from Next.js on a trusted Docker host. It is **not** launched by the web request handler. Docker access is root-equivalent and must be limited to trusted operators.

## Build and run

```bash
docker build -t open-jules-verifier:local ./worker
DATABASE_URL=postgresql://... npm run worker:verify
```

Apply SQL migrations first. The worker polls PostgreSQL and claims jobs via `FOR UPDATE SKIP LOCKED`.

Profiles:
- `syntax`: parse JS/CJS/MJS using `node --check`, no source execution.
- `node-tests`: execute detected `*.test.js|mjs|cjs` and `*.spec.js|mjs|cjs` with Node's built-in runner. This executes untrusted test code inside Docker; dependencies are not installed.

Containment: fixed command profiles, Docker `--network none`, read-only filesystem and bind mount, non-root user, no-new-privileges, default seccomp, cap-drop all, pids/memory/cpu limits, tmpfs /tmp, 150 second outer timeout. No Docker socket is mounted into the container.

Public GitHub repository fetch only. Failures and unavailable dependencies are not hidden. The worker records exit codes and truncated stdout/stderr. Private repository checkout is not supported. Do not treat a syntax profile as proof of program correctness.

There is no cloud-hosted worker configured by this repository. Provide your own trusted host, PostgreSQL, and Docker.

## v0.6 — Crash recovery and ownership fencing

Apply `migrations/0003_worker_leases.sql` **with all older verifier workers stopped**, then deploy the updated worker. Every claimed job has an owner UUID, attempt count, and five-second heartbeat. A worker detects jobs whose heartbeat is older than five minutes, marks them `infra_failure` with an explicit uncertainty message, and attempts to remove the orphan Docker container. Recovery never converts an abandoned job to a pass or automatically retries untrusted code. Final results are accepted only from the owning worker while the job is still running.

The 5-minute threshold is conservative for transient database stalls. Worker heartbeat failures and Docker cleanup errors appear in worker stderr logs; deploy host monitoring for them. Existing jobs left `running` by earlier worker versions are treated as abandoned on first v0.6 recovery. This is an operational fail-safe, **not** a production load-testing attestation.

The attached alternate Omega shell offers UI and harness taxonomy ideas, but its hard-coded latency/model attributes and agent labels are not evidence of real execution and are not imported into the backend.

## RC1 — Lease fencing, budgets and pinned images

Apply `migrations/0003_worker_leases.sql` (already required) before running this worker.

- **Attempt fencing (A03).** Each claim increments `attempts` and every later statement — heartbeat, cancellation check, result write — is matched on `worker_id`, `attempts` and `status='running'`. The container is named `open-jules-<job>-a<attempt>`, so stale-attempt recovery removes only the container of the attempt it recovered, never a newer attempt's container.
- **Ownership loss stops execution (A02).** A heartbeat that no longer matches the lease aborts the in-flight step and removes the container. The worker then writes no result for that attempt.
- **Execution watchdog (A11).** An independent timer enforces the 150 s deadline by removing the container directly. Container removal is verified with `docker inspect`; a cleanup failure is recorded in `stderr` and the job ends `infra_failure`, never silently.
- **Repository budgets (A04).** After fetch the worker measures `git count-objects -v` (bytes and object count) and the working tree size (`du -sb`). Over budget fails the job. Limits: `VERIFIER_MAX_REPO_BYTES` (default 256 MiB) and `VERIFIER_MAX_REPO_OBJECTS` (default 100000).
- **Restricted git environment (A05).** Git runs with an explicit allowlist (`PATH`, `HOME`, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_ALLOW_PROTOCOL=https`, low-speed limits). The worker database URL and provider tokens never reach the child.
- **Digest-pinned image (A10).** `VERIFIER_IMAGE` must be `name@sha256:<64 hex>`; a mutable tag such as `open-jules-verifier:local` is refused at startup. Build and pin with `docker build -t open-jules-verifier ./worker` then `docker inspect --format='{{index .RepoDigests 0}}'` (after a registry push) or use the image ID digest from `docker build --iidfile`.
- **Database role verification (A06).** With `JULES_AUTH_ENABLED=true` the worker queries `pg_roles` and `has_*_privilege` and refuses a superuser role, the web application role, a role without `BYPASSRLS`, or a role with CREATE / INSERT / DELETE / TRUNCATE on the queue. URL equality alone is no longer treated as proof of separation. In single-operator mode these assertions are logged as skipped.
