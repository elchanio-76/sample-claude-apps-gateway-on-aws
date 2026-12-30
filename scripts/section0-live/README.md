# Section 0 live test suite

This is a disposable, billable AWS test harness for the Section 0 platform baseline. It deploys the full architecture with `connectivity=s2s-vpn`, `gatewayHighAvailability=true`, and `egressFirewall=true`, runs infrastructure checks that do not need a working IdP, and tears everything down.

It does **not** test Okta/Entra sign-in, authenticated admin APIs, CLI inference, CloudTrail inference-region evidence, or the 0.10 multi-user load test.

## Prerequisites

- AWS CLI v2, `jq`, `curl`, `openssl`, `python3`, `ssh-keygen`, `base64`, and util-linux `flock` and `setsid` (Linux). The runner checks for them before creating anything.
- Node.js 26. Set `NODE26_BIN` to its `bin` directory if it is not the active `node` (for example `NODE26_BIN=$HOME/.nvm/versions/node/v26.15.1/bin`).
- An AWS profile with permission to create the deployment, its temporary fixtures, and CDK bootstrap resources. The default profile is `sandbox`.
- An empty target account/region for the stable application log-group names and stack names. The script refuses to run over existing `ClaudeGateway*` stacks or log groups.

The account/region must have the three EU inference profiles used by the gateway: `eu.anthropic.claude-opus-4-8`, `eu.anthropic.claude-sonnet-4-6`, and `eu.anthropic.claude-haiku-4-5-20251001-v1:0`.

## Run

From the repository root:

```bash
scripts/section0-live/run.sh --profile sandbox --region eu-north-1
```

The script:

1. Runs `npm ci`, the Jest assertions, the TypeScript type check, and default/all-options synth.
2. Creates CDK bootstrap resources if they are absent, a disposable OIDC placeholder secret, a strongSwan/FRR customer gateway, and three in-VPC probe instances (gateway, admin-console, and build subnets).
3. Deploys all nine stacks, then waits for both ECS services to be stable. The URL-fixer custom resources start a second rolling deployment that CloudFormation does not wait for.
4. Runs the checks in `tests.sh` and writes `artifacts/section0-live/<run-id>/report.md`. The report is also written when a run aborts early.
5. Tears the deployment and test fixtures down, including the test-created KMS keys.

`run.sh` exits non-zero if any check fails, but still performs teardown. A `SKIP` result means the check is explicitly outside this suite's scope; it is not a pass.

Ctrl-C or `SIGTERM` stops the running `cdk deploy` (it runs in its own process group), waits for in-progress stacks to settle, and then tears down. A single `cdk deploy` is stopped after 150 minutes.

The tunnel-failover check takes 30-60 minutes. It first waits for the tunnel 2 alarm to be `OK`, then blocks the tunnel 2 endpoint on the customer gateway with iptables (AWS would otherwise re-initiate the tunnel), and requires a new `ALARM` and a new `OK` after the tunnel returns. The alarm needs three breaching five-minute periods.

Remote commands are sent to SSM base64-encoded and run with `bash`, because `AWS-RunShellScript` uses `sh` (dash on the Ubuntu customer gateway).

## Emergency teardown

The runner writes its state before creating resources and installs an exit trap. If the process is killed with `SIGKILL`, a machine crashes, or the shell is lost, run:

```bash
scripts/section0-live/teardown.sh \
  --state artifacts/section0-live/current.state
```

To target a specific run:

```bash
scripts/section0-live/teardown.sh \
  --state artifacts/section0-live/<run-id>/state.env
```

The script is repeatable. It captures the exact application KMS key ARNs before deleting the stacks, terminates probe, customer-gateway and leftover image-builder instances, disables Aurora deletion protection (waiting for the cluster to be available first), removes retained log groups and the final snapshot, deletes the disposable OIDC secret and test fixtures, removes CDK bootstrap resources only when the run created them, and schedules the test-created KMS keys for the minimum seven-day deletion window.

If `cdk destroy` fails, the fallback deletes the stacks one at a time in reverse dependency order, waits for ECS Express-managed load balancer and task ENIs to be released before the network stack, and retries a failed delete once. The bootstrap stack and the KMS keys are left alone while any `ClaudeGateway*` stack remains, because those stacks cannot be deleted without the bootstrap execution role. Rerun the script to finish.

The script exits non-zero (75) when another teardown holds the run's lock, so a caller never records an unverified teardown as passed.

KMS keys cannot be erased immediately. `PendingDeletion` is the expected completed state and they stop incurring key charges while pending deletion.

## Cost estimate (eu-north-1)

The estimate below uses AWS Pricing API rates retrieved through the AWS Pricing MCP on 2026-12-29. It assumes a three-hour full-stack lifetime, one hour for two probe instances, 30 minutes of image building, 2 GB through NAT/firewall/endpoints, and modest log ingestion. Full monthly KMS and Secrets Manager charges are conservatively included.

| Component | Estimate |
|---|---:|
| Two Network Firewall endpoints | $2.37 |
| 26 interface-endpoint AZ attachments | $0.82 |
| Three Fargate tasks | $0.49 |
| Aurora at 0.5 ACU | $0.21 |
| NAT gateway and public IPv4 addresses | $0.17 |
| Site-to-Site VPN | $0.15 |
| Shared ALB and LCU | $0.09 |
| strongSwan, probes, and temporary builder | $0.08 |
| Three KMS keys | $3.00 |
| Eight Secrets Manager secrets | $3.20 |
| Data processing, logs, EBS, ECR, alarms | about $1.06 |
| **Estimated total** | **$11.64** |

A six-hour overrun is estimated at **$15.98**. A **$20 approval allowance** is reasonable, excluding taxes/credits and unusual excess data transfer. There is no Bedrock inference charge because this suite does not invoke models.

The main recurring deployment cost is about **$1.44/hour**. The three KMS keys are the application keys; a default `cdk bootstrap` creates no customer-managed key, and the teardown schedules one for deletion only if the bootstrap stack has one; the eight secrets are the application-generated secrets, the two VPN PSKs, the RDS-managed credential, and the disposable OIDC placeholder.
