# Qualification rubric — evidence status

Target rubric from the Ultimate 2.0 MAX brief. This page records what the
repository can currently **evidence**, and what it cannot. A category without
evidence is not claimed, so the 100/100 target is **not** met.

| Category | Max | Evidence available | Status |
| --- | --- | --- | --- |
| Security and tenant isolation | 20 | RLS + cross-tenant PostgreSQL qualification (`qualify`), cross-tenant HTTP qualification with two sessions and two tenants (`cross-tenant`), forged tenant/user headers, tampered session cookie, scoped provider grants and quotas | Partial — provider credentials are not exercised live |
| Execution reliability | 15 | Docker worker lifecycle qualification (`lifecycle`): claim, fetch, isolated container, recorded result, cleanup, stale-lease recovery, attempt fencing; worker watchdog and budget tests | Partial — no long-running stress or multi-host run |
| Real provider integrations | 15 | — | Not qualified — no live provider credentials in this environment |
| Architecture and code quality | 10 | Generated capability inventory, module-level unit tests, migration series 0001–0010 | Partial — no independent code review |
| Cryptographic evidence | 10 | Ed25519 receipts, chained store, signed checkpoints, key rotation/revocation, replay rejection, commit binding (`tests/execution-receipts.test.mjs`) | Partial — key custody/HSM out of scope |
| Testing and CI/CD | 10 | Five green workflows: CI, PostgreSQL qualification, Docker worker lifecycle, cross-tenant HTTP, plus SBOM + build-provenance attestation | Qualified |
| UI/UX and accessibility | 10 | — | Not qualified — no browser or assistive-technology testing |
| Performance | 5 | `npm run benchmark -- --repeats 3` with environment manifest, per-task median/min/max, CI artifact | Partial — trusted-suite timing only, not a product benchmark |
| Documentation and deployment | 5 | `docs/RC1_SECURITY_FOUNDATION.md`, `docs/RC2_RC3_EXECUTION_EVIDENCE.md`, `docs/RC3_RECEIPT_HARDENING.md`, `docs/RC4_RC5_STATUS.md`, capability inventory | Partial — deployment guide exists, no staged rollout |

## What each workflow proves

| Workflow | Proves |
| --- | --- |
| CI (`verify`) | audit, unit tests, repeated benchmark, lease integration on PostgreSQL, worker syntax, production build, pinned verifier image, isolated container checks, SBOM + provenance attestation |
| Disposable PostgreSQL qualification (`qualify`) | migrations 0001–0010, role separation, live RLS and cross-tenant database access, provider-authorization RLS, scoped quotas, durable-run RLS, backup/restore |
| Docker worker lifecycle (`lifecycle`) | real worker claim → fetch → container → result → cleanup, stale-lease recovery, attempt fencing |
| Cross-tenant HTTP (`cross-tenant`) | two Better Auth sessions, two tenants, desk/memory/provider/verification/run isolation, forged headers, tampered cookie, closed unqualified routes |

None of these proves live provider behaviour, OpenShell execution, browser
accessibility, or long-running production operation.
