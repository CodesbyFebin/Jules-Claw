# Open Web LLM

**Open Web LLM — Local-First AI Control Plane**
*Plan. Code. Verify. Ship.*

Open Web LLM by **CodesbyFebin** is a single-operator workspace for coordinating configured coding-provider sessions, reviewing plans and changes, observing pull requests, and recording verification evidence. It is an independent integration product, not an official service of any model or coding provider.

> **Product identity:** Open Web LLM
> **Source repository:** [CodesbyFebin source](https://github.com/CodesbyFebin/Jules-Claw) (historical repository URL; not the public product name)
> **Existing API/environment namespaces:** unchanged to avoid breaking deployments.

## v0.2 preview

- Create and monitor configured coding-provider sessions; approve plans and send feedback
- Connected sources, paginated sessions and activity history
- Display Jules-generated patch artifacts and pull-request output links
- **Fail-closed HTTP Basic authentication** across UI and API
- Same-origin guard for browser-originated mutations
- Validated inputs, normalized session resource names, timeouts and upstream errors
- Explicitly unavailable memory until durable storage exists
- Optional authenticated OpenAI-compatible gateway proxy

## Run locally

Set the following in `.env.local`:

```env
JULES_API_KEY=your_jules_api_key_here
OPEN_JULES_USERNAME=admin
OPEN_JULES_PASSWORD=replace_with_a_random_secret_16_chars_min
# Optional:
# GATEWAY_BASE_URL=https://your-gateway.example/v1
# GATEWAY_API_KEY=your_gateway_api_key
```

Run `npm install && npm run dev`; open http://localhost:3000 and log in using HTTP Basic authentication. Do not deploy without HTTPS. Authentication is **single-operator only**; this is not yet suitable for multiple users or shared workspaces.

Jules sources must first be connected through the official Jules web app. `JULES_API_KEY` must never be exposed to the browser.

## Honest capability boundaries

The project delegates autonomous coding sessions to Google's Jules API. An optional six-role advisory gateway performs genuine model calls but **does not** edit files or run commands. PostgreSQL-backed verification jobs and a separate Docker worker can execute two bounded profiles when configured; they are not built-in OpenShell sandboxes. A browser Developer Lab runs trusted snippets only and its SQL tables are seeded demo fixtures. There is no production multi-user memory service, autonomous 10-agent coding swarm, formal proof pipeline, or measured cross-model benchmark arena. The optional gateway does not control Jules's internal model routing. HTML concept mockups do not establish real capability.

Production multi-user deployment requires account-backed authentication, repository authorization, durable state, security tests, audit logs, and operational rate limits.

Official Jules reference: https://jules.google/docs/api/reference/

## v0.3 Desk backend

Optional PostgreSQL-backed evidence journal inspired by the uploaded workspace. Configure `DATABASE_URL` to a PostgreSQL database, then apply [`migrations/0001_desk.sql`](migrations/0001_desk.sql) using your database migration process before opening **Desk / Evidence**.

Journal entries are user-authored records and are never labeled as automatically verified test results. No database configured → the endpoint returns 503, rather than claiming to persist data.

`OPEN_JULES_PASSWORD` still protects all API routes. HTTP Basic is intended for one operator behind HTTPS, not public multi-tenancy.

Read [the ZIP audit](docs/ZIP_AUDIT.md) before importing additional pieces. The supplied TanStack app is not directly source-compatible with Next.js and its timed agent and benchmark routines are simulations.

## GitHub CI evidence

When Jules outputs a GitHub pull request URL, click **Fetch live GitHub CI evidence** in its session detail. The server fetches the PR head and check-run data directly from the GitHub REST API, preserving links and recorded statuses. For private repositories configure a server-only `GITHUB_TOKEN` with read access to PRs and checks. Without a token, public GitHub API rate limits apply.

The app does not infer success from an absent check run or an LLM message.

## Uploaded agent archive source audit

The additional Omega archive includes visual layout concepts but not independently verified agent execution. Its fixed model metrics, timed benchmark results, fake test-success strings and prefilled swarm state were excluded. See [`docs/OMEGA_AUDIT.md`](docs/OMEGA_AUDIT.md).

The interface is responsive on mobile browsers. Native Android, macOS, and Linux clients are not included.

## v0.4 — Durable isolated verification

The verifier accepts only two fixed profiles: `syntax` (checks JavaScript syntax, does not execute code) and `node-tests` (executes discovered JS test files). Jobs are queued in PostgreSQL using immutable GitHub PR head SHAs, processed by a separate trusted worker, and displayed with actual stdout/stderr, exit code and status. No job is marked passed without a successful worker execution.

1. Apply `migrations/0001_desk.sql`, `migrations/0002_verification_jobs.sql`, and `migrations/0003_worker_leases.sql` (with old workers stopped).
2. Build a sandbox image: `docker build -t open-jules-verifier:local ./worker`.
3. On a **trusted host with Docker**, configure `DATABASE_URL` and run `npm run worker:verify`.
4. Open a Jules session with a GitHub PR output, choose a verification profile, and click **Queue isolated check**.

The worker retrieves **public GitHub repositories only**, runs source code inside a Docker container with network disabled, read-only source mount, dropped capabilities, no-new-privileges, PID/CPU/memory/time limits, and nonroot UID. It never accepts arbitrary shell commands from the browser. Node tests requiring uninstalled dependencies may fail; this is reported as a failure rather than a pass. Do not give untrusted users Docker daemon access or deploy this worker on a shared host without additional isolation. The Docker daemon itself remains highly privileged.

The web app does not execute repository code. Stop/cleanup requests are handled by the worker while it is online. If Docker or network access is unavailable, the job reports an infrastructure failure. Full live worker execution still requires a configured Docker host and database.

## v0.5 — Six-role advisory gateway

The **Advisory Swarm** view performs six actual server-side OpenAI-compatible gateway calls only when `SWARM_ENABLED=true`, `GATEWAY_BASE_URL`, `GATEWAY_API_KEY`, and all six `SWARM_MODEL_*` values are configured. One request first gets an architect plan, then a coder proposal, three parallel reviewer assessments (debugger, security, verifier), and a final manager synthesis. It displays real response text, gateway-reported token usage when available, and measured call latency. The button explicitly authorizes gateway usage and possible charges.

These are **advisory model roles**, not six autonomous tool-executing processes; no files are written, no tests are run, and no changes are deployed. Verification evidence must come from the separate isolated worker and GitHub CI. Rate limits and provider usage caps still apply; unlimited tokens are not supported.

CI also builds the Docker verifier image and executes syntax/test smoke fixtures under the restricted container profile. Live long-running worker and configured gateway providers require separate operational credentials and infrastructure.

## v0.6 — Crash recovery and ownership fencing

Apply `migrations/0003_worker_leases.sql` **with all older verifier workers stopped**, then deploy the updated worker. Every claimed job has an owner UUID, attempt count, and five-second heartbeat. A worker detects jobs whose heartbeat is older than five minutes, marks them `infra_failure` with an explicit uncertainty message, and attempts to remove the orphan Docker container. Recovery never converts an abandoned job to a pass or automatically retries untrusted code. Final results are accepted only from the owning worker while the job is still running.

The 5-minute threshold is conservative for transient database stalls. Worker heartbeat failures and Docker cleanup errors appear in worker stderr logs; deploy host monitoring for them. Existing jobs left `running` by earlier worker versions are treated as abandoned on first v0.6 recovery. This is an operational fail-safe, **not** a production load-testing attestation.

The attached alternate Omega shell offers UI and harness taxonomy ideas, but its hard-coded latency/model attributes and agent labels are not evidence of real execution and are not imported into the backend.

## v0.8 — NVIDIA skill preflight (opt-in)

The [NVIDIA integration](docs/NVIDIA_INTEGRATIONS.md) adds an authenticated, static-only SkillSpector adapter. It is **disabled by default**, accepts only skill directories under an operator-configured root, and never installs or executes a skill. OpenShell, NemoClaw and NeMo Agent Toolkit are not yet integrated. This is an independent CodesbyFebin application, not endorsed by NVIDIA.

## RC1 — Security foundation (release candidate, unreleased)

The fifteen findings of the source audit are addressed in [docs/RC1_SECURITY_FOUNDATION.md](docs/RC1_SECURITY_FOUNDATION.md): worker lease fencing and ownership-loss stop, repository budgets, restricted git environment, digest-pinned verifier images, an independent execution watchdog, scoped tenant/user/provider quotas (`migrations/0008_quota_scope.sql`), an atomic approval execution journal, tenant-scoped provider authorization (`migrations/0009_tenant_provider_authorizations.sql`, default deny, admin API `/api/providers`), explicit tenant selection for multi-membership users, and generated capability documentation ([docs/CAPABILITY_INVENTORY.md](docs/CAPABILITY_INVENTORY.md), `npm run docs:capabilities`).

This remains a release candidate: real PostgreSQL RLS qualification, live worker/container runs and live provider credentials are not verified here.

## RC2/RC3 — Execution hardening and signed receipts (release candidate, unreleased)

The B01–B06 findings from the RC1 source review are addressed in [docs/RC2_RC3_EXECUTION_EVIDENCE.md](docs/RC2_RC3_EXECUTION_EVIDENCE.md): lease expiry fencing on heartbeat and completion, execution stop after repeated heartbeat errors, a pre-fetch repository budget with a during-fetch disk watchdog, atomic interrupted-execution recovery, and Ed25519 signed execution receipts (`lib/execution-receipts.mjs`, `npm run receipt:key`, `npm run receipt:verify`). A Docker worker lifecycle qualification (`scripts/qualify-worker-docker.mjs`) runs in the `qualification-worker` workflow, and CI publishes a CycloneDX SBOM (`npm run sbom`).

## RC3 — Receipt hardening (C01–C08)

Signed receipts are hardened in [docs/RC3_RECEIPT_HARDENING.md](docs/RC3_RECEIPT_HARDENING.md): transactional chain append, signature verification before storage, signed checkpoints that detect tail truncation, atomic journal + receipt commit, commit-SHA binding verified against repository evidence, mandatory signing in production, key rotation/revocation lifecycle, and strict receipt shape/metadata validation. CI also attests SBOM build provenance (`actions/attest-build-provenance`).

## RC4/RC5 — Durable runs, cross-tenant HTTP qualification, reproducible benchmark

`migrations/0010_agent_runs.sql` + `lib/orchestration.mjs` add durable, tenant-scoped agent runs with lease fencing and resumable steps (`/api/runs`). `scripts/qualify-cross-tenant-http.mjs` boots the built app with session identity and asserts two-session/two-tenant isolation over HTTP. `npm run benchmark -- --repeats 3` records an environment manifest and per-task median/min/max. See [docs/RC4_RC5_STATUS.md](docs/RC4_RC5_STATUS.md) and the evidence status in [docs/QUALIFICATION_RUBRIC.md](docs/QUALIFICATION_RUBRIC.md).

## Verification limitations

GitHub PR check evidence explicitly reports when GitHub returns more check runs than the first page, so an incomplete list cannot be mistaken for complete CI coverage. Live coding-provider, model gateway, Docker worker, NVIDIA scanner, and native-device flows require separately configured credentials, executors or devices. Passing repository CI does not verify those external systems.
