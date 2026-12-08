# Testing

**Type:** authoritative

The repository uses the Node.js test runner through `scripts/run-tests.mjs`. Test discovery, bounded concurrency, private-package fallback behavior, and coverage profiles are controlled by that runner.

## Core commands

```bash
npm test
npm run test:list
npm run test:audit
npm run test:coverage
npm run test:ci
npm run test:vendor
```

`test:ci` and `test:vendor` require authenticated private Gilbarco dependencies. Local fallback stubs do not replace vendor contract verification.

## Focused suites

```bash
npm run test:jpl-protocol
npm run test:coverage:services
npm run test:coverage:jpl-client
npm run test:coverage:jpl-pricing
npm run test:coverage:jpl-status-reads
npm run test:coverage:jpl-orchestration
npm run test:coverage:focused
```

## Test placement

- Pure policy, parser, mapper, and reducer tests should avoid external effects.
- Repository tests should use isolated database state.
- Route tests should cover authentication, roles, CSRF, validation, and response contracts.
- Worker tests should cover leases, retries, idempotency, shutdown, and restart recovery.
- Forecourt and fiscalization changes require focused protocol or integration coverage.

Do not commit focused `.only` tests, unconditional skips, or tests that rely on execution order.

## CPB539 hosting compliance closeout

The current qualification target is CPB539-003 with Node 22.15.0 (ARMv7l), subject to hardware confirmation and GVR Category 1 classification. CPB579 remains a separate acceptance target; its lifecycle and limits must not be inferred from the CPB539 Rule Book.

Run the application evidence suite with authenticated build dependencies:

```bash
node --test tests/runtime/domsReleaseEvidence.test.mjs
npm run test:ci
npm run doms:release:evidence
```

The evidence command runs the build, local tests, JPL protocol and simulator checks, and documentation consistency. A passing report is application verification only, not signed-package or platform approval. Keep generated evidence outside Git.

### Release baseline and acceptance gates

For each candidate, record both Git commit SHAs (including the actual Azure package-manager checkout), pipeline run, package target, DOMS package identity, signed artifact SHA-256, controller hardware/rootfs versions and evidence references. Do not infer the installed release or its source revision from the npm version alone.

Initial review reference (2026-12-08): FTC compliance commit `d4ea885577f57f739bf53209438fda2d8ef4ff9c`; mono-package-mgr compliance commit `9aed9666a55f2208f16f21b964c8138ebfafce3e` (U3.11). These are reviewed source revisions, not verified build provenance. The FTC manifest version is 0.1.89; actual installed artifact remains to be confirmed.

| Gate | Required evidence | Initial status |
| --- | --- | --- |
| Rule Book §§4.1–4.6 | Signed artifact, package metadata/SRD, install/upgrade/uninstall and GVR release review | Open |
| §5.7 | Vendor-supported runlevel transitions, bounded dispatcher timing, successful persistence and resume under idle and busy workloads | Open |
| §§5.2.1.2, 5.3.2.3, 5.9 | U3.11 volatile adapter state and cleanup, complete write-path inventory, GVR decision on external permanent paths | Open |
| §§5.4–5.6, 5.8, 7 | Approved dependencies, syslog, PostgreSQL role, proxy/firewall and fccuser ownership | Open |
| §§5.1–5.3, 6.1–6.2, 8 | Reproducible NGPAT idle/busy/soak captures and FCC Snapshots | Open |
| §§9–10 | Distributed-component licence/IP inventory and technical documentation | Open |

Use the [CPB539 suspend runbook](runbooks/cpb539-node22-suspend-persistence.md) and the package manager's existing U3 hardware acceptance procedures. Start with read-only controller inventory and verified off-device backup/recovery readiness. Do not invoke the persistence endpoint manually, delete customer data, alter OPKG state, change vendor services, or run disruptive tests on a live forecourt.

The governing document is PSS5000/DESC/805932/02 (CPB539). Close each checklist item with release-specific evidence or recorded GVR disposition; historical test results are not automatic acceptance of a later artifact.
