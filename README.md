# Claude Apps Gateway on AWS

A complete, deployable reference architecture for running Anthropic's [Claude apps gateway](https://docs.claude.com/en/docs/claude-code/claude-apps-gateway) on AWS, fronting Amazon Bedrock — plus an admin console for spend-limit and model-access management and pluggable private connectivity, deployed by default.

Everything here — the container images, the IAM policies, the Okta OIDC integration, the model-access mechanism — was built and proven end to end in a real AWS account before being packaged into this CDK app. It deploys from a clean account to a fully working gateway with one `cdk deploy --all`; the command supplies the IdP and private-connectivity context values described in the deployment guide.

## Architecture

![Claude Apps Gateway on AWS architecture diagram](docs/images/claude-apps-gateway-on-aws.png)

Eight CDK stacks are deployed by default. An optional ninth stack adds egress filtering when it is explicitly requested:

| Stack | Contents |
|---|---|
| `ClaudeGatewayNetworkStack` | A dedicated VPC: 2 private subnets for the gateway, 2 dedicated private subnets for the admin console, and 2 public subnets that host only the NAT gateway, plus private-DNS interface endpoints, one ENI per AZ in the gateway subnets, for Bedrock (runtime and control plane), Secrets Manager, STS, CloudWatch Logs/monitoring, ECR, KMS, SSM (including SSM Messages and EC2 Messages), and ECS, an S3 gateway endpoint, and the 4 security groups tying it together. |
| `ClaudeGatewayKeysStack` | Three customer-managed KMS keys with rotation and RETAIN: `platform` (Aurora, Secrets Manager, ECR), `audit` (gateway/console/VPN tunnel/OTEL log groups and CloudTrail), and `prompt-data` (Bedrock invocation logs only, with decrypt reserved for the break-glass investigator role). |
| `ClaudeGatewayDatabaseStack` | Aurora Serverless v2 PostgreSQL hardened per PLAN 0.9: deletion protection, a final snapshot on removal, `platform`-CMK storage, 35-day automated backups, 0.5-4 ACU scaling (no auto-pause), and PostgreSQL logs exported to CloudWatch. A Lambda-backed Custom Resource safely derives a single `postgres_url` connection secret from the cluster's generated credentials. |
| `ClaudeGatewaySecretsStack` | Generated secrets for JWT signing, the admin API write key, and console session signing. The Okta client secret is created in Secrets Manager before deploy and imported by ARN (`-c oidcClientSecretArn=...`, see [docs/01-prerequisites.md](docs/01-prerequisites.md)); its value never passes through CDK context or the synthesized template. |
| `ClaudeGatewayBuildMachineStack` | A temporary Linux x86_64 EC2 instance in a private subnet with no public IP that builds and pushes both container images. The image-builder Lambda launches it for each image build and terminates it as soon as the build finishes, so no build instance keeps running — this exists because the gateway's Dockerfile downloads an x86_64-only binary, and building locally on Apple Silicon produces an image Fargate can't run. Both ECR repositories use scan-on-push and immutable tags, and the gateway and console deploy by image digest (PLAN 0.13). |
| `ClaudeGatewayStack` | The gateway itself: the image built by the build-machine stack, 3 IAM roles, and an `AWS::ECS::ExpressGatewayService` on the private subnets. One task at rest with CPU burst to two by default; `-c gatewayHighAvailability=true` keeps two tasks across both AZs and bursts to four. Both profiles use `/readyz` for task health. |
| `ClaudeGatewayAdminConsoleStack` | The admin console: same pattern as the gateway, on its own private subnets with private Express Mode ingress through the shared internal load balancer, wired to the gateway's real endpoint automatically. |
| `ClaudeGatewayConnectivityStack` | Pluggable private connectivity selected by `-c connectivity=s2s-vpn\|tgw\|none`: a hardened two-tunnel Site-to-Site VPN (IKEv2, generated PSKs, KMS-encrypted logs, per-tunnel alarms), an attachment and on-premises routes for an existing Transit Gateway, or no resources when the customer wires connectivity themselves. |
| `ClaudeGatewayEgressFirewallStack` (optional) | Created only with `-c egressFirewall=true`. One AWS Network Firewall resource per AZ with endpoints in dedicated subnets, default-deny egress (established flows that no allowlist passes are dropped and logged as alerts), an IdP allowlist for the gateway/console, a build-only allowlist for the temporary image builder, symmetric return routes, and alert/flow logs encrypted with the audit CMK. Not part of the default deployment because Network Firewall has a high hourly per-AZ endpoint charge and some customers use their own egress firewall. |

The gateway and the admin console are both private: their tasks run in private subnets with no direct internet route, and Express Mode serves their hostnames from a shared internal load balancer. The temporary build machine also runs in a dedicated private subnet with no public IP, and the image-builder Lambda terminates it when the build finishes. AWS API traffic from the gateway, console, and build machine uses the VPC endpoints; the NAT gateway carries the Claude release site, the IdP, and any API without an endpoint. By default, that NAT egress is unfiltered. Set `-c egressFirewall=true` to deploy the optional Network Firewall stack, which default-denies egress and allows only the IdP and the build machine's package/release sources; the release site is allowed from the build subnet only. Developers and admins reach the private endpoints over Site-to-Site VPN, a customer Transit Gateway/Direct Connect attachment, or the customer's own landing-zone networking, selected with the `connectivity` context value. The admin console is still gated by Okta group membership, which the gateway checks on every admin API call; network placement is a second layer, not the authorization boundary. This design does not restrict admin source IPs with an ALB rule: the shared ALB makes that an L7 concern, so a subnet NACL cannot do it. See [docs/02-deploy.md](docs/02-deploy.md#note-no-per-console-source-ip-allowlist).

## What's included

- **The gateway**, containerized with the `claude` binary downloaded and cryptographically verified (GPG signature + SHA256 checksum against Anthropic's published manifest) at Docker build time — no pre-staged binary dependency.
- **The admin console** (FastAPI + server-rendered HTML): an effective-spend dashboard, spend-limit CRUD, and model-access management — showing the live Anthropic models that have an EU inference profile in Bedrock, not a hardcoded list, and applying changes as a plain ECS parameter update with no image rebuild. See [docs/04-admin-console-guide.md](docs/04-admin-console-guide.md) for how this works and its auditability trade-offs.
- **Pluggable private connectivity**, with a dev/test two-tunnel Site-to-Site VPN (IKEv2-only, AES-256-GCM, SHA-384+, DH groups 20+, generated PSKs in Secrets Manager, 400-day encrypted tunnel logs, and per-tunnel alarms), a Transit Gateway attachment for customers using DX/TGW, or `connectivity=none` for an existing landing zone. No Client VPN, shared `.ovpn` profile, or generated client CA remains.
- **EU data residency**, with an EU home region (default `eu-central-1`, non-EU regions rejected), gateway model routing pinned to `eu.anthropic.*` inference profiles, and an IAM policy that allows only EU inference profiles and EU foundation models with explicit denies for US, APAC, global and other non-EU profiles (PLAN 0.14).
- **Audit-ready log retention**, with the gateway, admin console, VPN tunnel, optional firewall and RDS PostgreSQL export log groups kept 400 days and every Lambda log group kept 90 days, all encrypted with the `audit` customer-managed key and retained when stacks are deleted (PLAN 0.12). No S3 archive or Object Lock is created yet; that is PLAN B7.
- **Hardened image delivery**, with scan-on-push and immutable ECR tags. The image builder skips a tag that already exists and returns `repository@sha256:...` references, so the gateway and console task definitions deploy the exact built image by digest rather than a mutable tag (PLAN 0.13).
- **The full CDK app**, using AWS CDK's native `CfnExpressGatewayService` L1 construct — no hand-rolled `AwsCustomResource` needed for the ECS Express Mode service itself.

## Getting started

1. [Prerequisites](docs/01-prerequisites.md) — Okta app registration and what CDK needs from it.
2. [Deploy](docs/02-deploy.md) — the literal `cdk deploy` steps.
3. [Verify](docs/03-verify.md) — confirm the deployment actually works.
4. [Admin console guide](docs/04-admin-console-guide.md) — using spend limits and model access.
5. [Cleanup](docs/05-cleanup.md) — tearing it all down.

## Screenshots

The admin console turns spend control and model access — normally a support ticket, a CLI command, or a redeploy — into something a platform admin manages directly, with every action attributed to their own identity and audited by the gateway itself.

**See exactly who's spending what, in real time.**
![Admin console spend dashboard](docs/images/admin-console-spend-dashboard.png)

**Set a cap in seconds — no ticket, no redeploy, enforced on the very next request.**
![Admin console spend limits](docs/images/admin-console-spend-limits.png)

**Every change traced to the real admin who made it — not a shared credential.**
![Admin console audit log](docs/images/admin-console-audit-log.png)

**Flip on a new Claude model for your whole org with a checkbox, live from Bedrock's own catalog.**
![Admin console model access](docs/images/admin-console-model-access.png)

## Cost note

This deploys billable resources: a NAT Gateway (~$0.045/hr + data processing), VPC interface endpoints (billed per AZ-hour; the S3 gateway endpoint has no hourly charge), an Aurora Serverless v2 cluster (0.5 ACU minimum, so it does not auto-pause, and it is not free while active), two ECS Express Mode services sharing an internal Application Load Balancer, the selected connectivity resources (a Site-to-Site VPN or Transit Gateway attachment), and Bedrock inference charges based on actual usage. The optional `-c gatewayHighAvailability=true` profile keeps a second gateway task running at all times; the default keeps one and bursts to two only under load. The optional `-c egressFirewall=true` stack adds AWS Network Firewall, which is billed per firewall endpoint-hour in each AZ and can be one of the more expensive parts of this architecture; it is off by default. None of this is covered by AWS Free Tier. Use the [AWS Pricing Calculator](https://calculator.aws/) for an estimate specific to your expected usage, and see [docs/05-cleanup.md](docs/05-cleanup.md) when you're done evaluating it. For a disposable test deployment, follow that guide's ephemeral teardown steps too: `cdk destroy` alone leaves the KMS keys, the retained gateway/console/Lambda/VPN/firewall log groups, the RDS PostgreSQL export log group, and (after you disable the cluster's deletion protection) the Aurora final snapshot behind.

## License

This project is licensed under the MIT-0 License — see [LICENSE](LICENSE).
