---
inclusion: always
---

# Project status memory

Last updated: 2026-12-30 (UTC).

This is a session handoff, not the architecture specification. Verify current behavior against the code, README, and numbered docs. `PLAN.md` and `TASKLOG.md` are forward-looking notes, not proof that a live check passed.

## Current state

- Work is on branch `fix/pre-live-review`, created from `test/section0-live-suite` (`8af62cc`). It holds the fixes from the 2026-12-30 pre-live code review (TASKLOG G18). The review report is `artifacts/reviews/pre-live-review-2026-12-30.md` (ignored, local only).
- The Section 0 live test has **not** been resumed. Do not deploy or run the live suite until the user confirms.
- Last checked AWS state (2026-12-29): account `560428233874`, region `eu-north-1`, profile `sandbox`. No `ClaudeGateway*` or `CDKToolkit` stacks, no `Section0LiveTest`-tagged instances, and no `/claude-gateway/` or `/aws/vendedlogs/claude-gateway/` log groups. Captured test-created KMS keys are `PendingDeletion` (not billable).
- Offline checks on the branch pass: `npm test` (all suites), `npx tsc --noEmit`, synth with default and all-options context (cdk-nag clean), `bash -n` and ShellCheck (warning level) on the live suite.

## Firewall blocker: fixed and confirmed live (firewall-only run)

- Cause: the firewall policy used `aws:drop_strict` with STRICT_ORDER domain-list rule groups. Drop-all drops the TCP SYN before any SNI or Host exists, so every host timed out, allowlisted ones included. This matches the earlier diagnostic: allow-all fixed all four hosts. AWS documents `aws:drop_established` as required for strict-order domain lists.
- Fix: `statefulDefaultActions: ['aws:drop_established', 'aws:alert_established']`. The `/tmp/fwdiag.sh` explicit-SNI experiment is no longer needed.
- Firewall-only live run `s0fw-20261230-121115` (2026-12-30, eu-north-1): the ALERT log showed ECR Public layers blocked at `d2glxqk2uabbnd.cloudfront.net`. After adding it and `pypi.org`/`files.pythonhosted.org` to `BUILD_EGRESS_DOMAINS`, both images built and were pushed by digest under the firewall, and the build instance was terminated. `teardown.sh` removed everything and passed verification; its fixture security-group step was fixed to skip stack-managed groups. AWS state afterwards: no stacks, CDKToolkit, log groups, instances, VPCs, NAT, firewalls, ECR repos or bootstrap bucket; the run's three KMS keys are `PendingDeletion` until 2027-01-06.

## Other fixes on the branch

- CDK races: RDS log settings wait for the writer; the image builder (now `cdk/lib/lambda/image-builder.ts`) retries instance-profile propagation, depends on the build role policy, bounds waits by the Lambda budget, and waits for termination on Delete; the URL fixers and console model updates preserve the full container, target the newest configuration and skip no-op updates; the VPN depends on its log delivery policy.
- Live suite: customer-gateway tunnel inside addresses (VGW .1, CGW .2), Ubuntu strongSwan paths and tools, `install_routes = no`, BGP routes sourced from `10.250.0.10`, bash-wrapped SSM commands, ordered fallback teardown with ENI drain, `flock` required and exit 75 when locked, services-stable waits, held-down tunnel failover, and a check that services keep their audit log groups.

## Next steps

1. With user confirmation, run the full suite from `fix/console-model-input-validation` (it contains every fix): `scripts/section0-live/run.sh --profile sandbox --region eu-north-1`. It always tears down; use `teardown.sh --state <state-file>` if interrupted.
2. Do not mark Section 0 live checks complete until the suite produces PASS evidence. Then update `PLAN.md`, `TASKLOG.md` (G18), README/docs, and this file.
3. Application/security findings (TASKLOG G19) are separate from the live test. Items 1-2 (entrypoint `sed` injection, hard-coded console admin group) are fixed on `fix/console-model-input-validation`, branched from `fix/pre-live-review`; items 3-5 remain open.

## References

- `PLAN.md` and `TASKLOG.md` (G18, G19): planned work and findings.
- `docs/03-verify.md` and `docs/05-cleanup.md`: verification and teardown procedures.
- `scripts/section0-live/README.md`: suite operation, scope, and cost estimate.
- `artifacts/section0-live/`: ignored local logs/reports.
