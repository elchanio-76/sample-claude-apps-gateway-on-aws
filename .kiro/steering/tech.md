# Tech

## Stack

- **Infrastructure**: AWS CDK v2 in TypeScript (`aws-cdk-lib` 2.279.0, CDK CLI 2.1151.0), strict TypeScript, CommonJS, target ES2022. App-owned Lambda handlers run on Node.js 26; custom-resource handlers are bundled with `NodejsFunction`/esbuild. CDK provider-framework functions use the CDK-selected runtime (Node.js 24 in the current synth).
- **Home region**: every stack deploys to one EU region, default `eu-central-1`, resolved by `cdk/lib/home-region.ts` from the `region` context. Any non-`eu-*` value fails before synth. PLAN 0.14 pins gateway inference to `eu.anthropic.*` profiles and EU foundation-model ARNs, with explicit IAM denies for non-EU profiles and foundation models; all logs and buckets stay in the home region.
- **AWS services**: ECS Express Mode (`CfnExpressGatewayService` L1), Fargate, Aurora Serverless v2 PostgreSQL 16.16, Secrets Manager, KMS, ECR, EC2, Site-to-Site VPN, Transit Gateway, Route 53 Resolver (optional inbound), ACM, CloudWatch Logs/alarms, Bedrock, AWS Network Firewall (optional, off by default), and Lambda-backed custom resources.
- **Encryption keys**: `KeysStack` creates the `platform`, `audit` and `prompt-data` customer-managed KMS keys with automatic rotation and RETAIN. The audit key grants CloudWatch Logs use only for the intended log-group ARNs; the prompt-data key has no gateway or console decrypt grant. PLAN 0.9 attaches the `platform` key to Aurora storage; the Secrets Manager and ECR attachments follow in later steps. PLAN 0.12 attaches the `audit` key to the gateway, console, Lambda, VPN tunnel, optional firewall and RDS PostgreSQL log groups. Gateway/console/VPN/firewall/RDS logs are kept 400 days, Lambda logs 90 days, and stable-named groups use `RETAIN_ON_UPDATE_OR_DELETE` so teardown retains them while a failed first create can still roll back.
- **VPC endpoints**: `NetworkStack` creates private-DNS interface endpoints, one ENI per AZ in the gateway subnets, for STS, CloudWatch Logs, CloudWatch monitoring, ECR API/Docker, KMS, SSM (including SSM Messages and EC2 Messages for the agent's control channel), ECS, Bedrock runtime/control plane and Secrets Manager. All workload subnets reach them over the VPC-local route. An S3 gateway endpoint is attached to all private route tables. NAT still carries IdP and release-site traffic and any API without an endpoint. With `egressFirewall=true`, the workload subnets are isolated and route default traffic to Network Firewall endpoints in dedicated firewall subnets; the firewall subnets route to NAT.
- **Gateway capacity**: one ECS Express task by default with CPU burst to two; opt-in `-c gatewayHighAvailability=true` keeps two tasks across both private subnets/AZs and bursts to four for the 250-300 user target. Both profiles use `/readyz` as the Express health check. Offline assertions, type check, synth and the emulator control-plane test pass; live AZ placement, one-task-stop, connected-CLI and load checks are deferred until an IdP is available.
- **Database**: Aurora Serverless v2 PostgreSQL 16.16 with `deletionProtection`, a final snapshot on removal, `platform`-CMK storage, 35-day automated backups, 0.5-4 ACU scaling (no auto-pause), and PostgreSQL log export to CloudWatch. A deploy-time Lambda-backed custom resource waits for the RDS-created export log group, then sets 400-day retention and the `audit` key (PLAN 0.12); RDS owns the group, so teardown deletes it explicitly. The gateway YAML keeps `admin.audit_retention_days: 400`, `spend_retention_months: 13`, `identity_retention_days: 90`, and `enforcement.fail_closed_on_error: false` (fail open per Q8).
- **Ephemeral test teardown**: `cdk destroy --all` alone leaves the retained KMS keys, gateway, admin-console, Lambda, VPN tunnel and optional Network Firewall log groups, Aurora final snapshot and RDS-created PostgreSQL log group, and temporary customer-gateway fixtures behind. Disable the cluster's deletion protection before destroying. For disposable test deployments, capture the three key ARNs and cluster identifier before destroying, then schedule the keys for deletion, delete the retained log groups and final snapshot, and remove the temporary customer-gateway resources. KMS does not charge for customer-managed keys while they are pending deletion. Never apply this cleanup to a deployment whose encrypted data or audit logs must be retained. See `docs/05-cleanup.md`.
- **Build machine**: temporary Amazon Linux 2023 x86_64 EC2 launched by the image-builder Lambda (`cdk/lib/lambda/image-builder.ts`, a `NodejsFunction` with unit tests in `cdk/test/image-builder-handler.test.ts`) in a dedicated private build subnet pair, with no public IP and no inbound security-group rules. The handler retries `RunInstances` while the same-stack instance profile propagates, the custom resource depends on the build role so its S3 read policy exists first, and every wait is bounded by the 15-minute Lambda budget minus a 75-second reserve; an overrun fails with the docker build-log tail. NAT supplies outbound access to the Claude release site and APIs without a VPC endpoint; S3, ECR, SSM and other AWS API traffic uses the endpoints. The Lambda terminates the instance when the build finishes; the custom resource's Delete handler removes any instance left by an interrupted build. With `egressFirewall=true`, only this subnet pair may reach `downloads.claude.ai`, `public.ecr.aws` and its layer CDN `d2glxqk2uabbnd.cloudfront.net`, Debian mirrors, PyPI and Amazon Linux repositories through the default-deny firewall. The firewall policy is STRICT_ORDER with `aws:drop_established` + `aws:alert_established`; never `aws:drop_strict`, which drops the TCP handshake before any domain-list rule can see the SNI or Host.
- **ECR and image deployment**: both repositories use scan-on-push and immutable tags (PLAN 0.13). Tags are source-addressed (`gateway-<hash>`, `console-<hash>`); the builder skips a tag that already exists and returns `repository@sha256:...`, so the gateway and admin console ECS services deploy by digest rather than a mutable tag. Rebuilding unchanged source reuses the existing image; forcing a fresh build requires deleting that image tag first.
- **Gateway image**: Debian 12 slim, running as the unprivileged `gateway` user (UID 10001; everything it writes is under `/tmp`), with the pinned `claude` binary (`CLAUDE_CODE_VERSION` in `gateway/Dockerfile`, currently 2.1.353). The build verifies Anthropic's GPG signing-key fingerprint and the binary SHA256 against the signed release manifest. Keep this verification intact and bump versions deliberately.
- **Admin console**: Python 3.12, FastAPI, Starlette sessions, Jinja2 server-rendered templates, Uvicorn, httpx async client, pydantic-settings, and boto3. Dependencies are exactly pinned in `requirements.txt`.
- **UI assets**: static Cloudscape CSS and vanilla browser JavaScript; no frontend build toolchain.

## Common commands

CDK commands run from `cdk/`. The CDK app executes through `ts-node`, so a separate compile is not required before `cdk` commands.

```bash
cd cdk
npm install
npm run build          # tsc
npm run watch          # tsc -w
npx tsc --noEmit       # required pre-PR type check
npx cdk synth \
  -c oidcIssuer=https://example.okta.com \
  -c oidcClientId=placeholder \
  -c region=eu-central-1 \
  -c oidcClientSecretArn=arn:aws:secretsmanager:eu-central-1:123456789012:secret:okta-client-secret-AbCdEf \
  -c connectivity=s2s-vpn \
  -c customerGatewayIp=203.0.113.10 \
  -c customerGatewayAsn=65000 \
  -c onPremCidrs=10.20.0.0/16,10.30.0.0/16
npx cdk deploy --all \
  -c region=eu-central-1 \
  -c oidcIssuer=https://your-org.okta.com \
  -c oidcClientId=0oaXXXXXXXXXXXXXXXXX \
  -c oidcClientSecretArn=<ARN of the pre-created Okta client secret> \
  -c adminOktaGroupName=claude-gateway-admins \
  -c connectivity=s2s-vpn \
  -c customerGatewayIp=<customer gateway public IPv4> \
  -c customerGatewayAsn=65000 \
  -c onPremCidrs=10.20.0.0/16,10.30.0.0/16
```

`npm test` runs the Jest assertion suite in `cdk/test/` (one file per stack, no snapshots). `region` defaults to `eu-central-1` and must be an `eu-*` region; any other value fails at synth. `oidcIssuer`, `oidcClientId`, and `oidcClientSecretArn` are required at synth/deploy time. The Okta client secret is created in Secrets Manager beforehand and only its ARN is passed, so the value never enters `cdk.context.json` or the synthesized template; the legacy plaintext `oidcClientSecret` context key is rejected. `connectivity` defaults to `s2s-vpn`, which additionally requires `customerGatewayIp`, `customerGatewayAsn` (unless `staticRoutes=true`) and `onPremCidrs`; use `connectivity=tgw` with `transitGatewayId` or `connectivity=none` for customer-managed networking. `egressFirewall` defaults to `false`; set it to `true` to create the optional Network Firewall stack, and use `egressFirewallAdditionalDomains` for extra IdP/proxy hostnames. Context values are written to `cdk.context.json`; do not commit real secrets there.

The opt-in emulator test exercises the Network Firewall control plane without deploying the gateway. Start AWS Emulator, source `~/.aws/emulator/9297.env`, then run `AWS_EMULATOR=1 NODE_EXTRA_CA_CERTS=$HOME/.aws/emulator/9297/ca.pem npx jest test/emulator-egress-firewall.test.ts --runInBand` from `cdk/`. Without `AWS_EMULATOR=1`, that file is skipped by `npm test`. The emulator cannot verify packet filtering or IAM enforcement; keep the live checks in `docs/03-verify.md` for those.

Admin console local run (from `admin-console/`, with the gateway already reachable):

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
SESSION_SECRET_KEY=local-dev GATEWAY_BASE_URL=https://<gateway-endpoint> python -m app.main
curl http://localhost:8080/healthz
```

Container validation follows `CONTRIBUTING.md`: build the changed image, run it, and hit `/healthz`. For the gateway, also hit `/readyz` against a reachable PostgreSQL store because `/healthz` alone does not test store readiness. For example, `docker build -t admin-console admin-console` or `docker build -t gateway gateway` from the repo root.

## Code conventions

- **TypeScript**: 2-space indent, single quotes, semicolons. Export one stack class per `cdk/lib/*-stack.ts`, define a `readonly` props interface extending `cdk.StackProps`, and expose cross-stack values as `public readonly` fields. Wire stacks with direct construct references in `bin/app.ts`, not SSM parameters or CloudFormation exports.
- **CDK naming and IAM**: let CDK/CloudFormation generate physical names. Use `cdk.Aws.PARTITION`, `cdk.Aws.REGION`, and `cdk.Aws.ACCOUNT_ID` instead of hardcoded ARN fragments. Scope task-role permissions to the required Bedrock resources and use grant methods for secret access. The gateway task role allows only `eu.anthropic.*` inference profiles, `eu-*` foundation models, and home-region application inference profiles, with explicit denies for non-EU profiles/foundation models (PLAN 0.14).
- **Secrets**: never concatenate secret values into templates with `unsafeUnwrap()`. The database stack demonstrates the approved pattern: a Lambda custom resource reads the RDS-managed secret and writes the derived `postgres_url` directly to Secrets Manager. Use `SecretValue` for external secret inputs.
- **Custom resources**: use them where values only exist after resource creation, such as the ECS Express endpoint URL fixers. When a custom resource needs a resource that is not referenced by a token (a writer DB instance, an IAM DefaultPolicy, a log delivery policy), add an explicit `node.addDependency`; token references only order against the resource they name. Updates to an Express service (`lib/lambda/express-service-env.ts`, `admin-console/app/gateway_models.py`) send the full primary container back with only the environment changed and target the newest active configuration. Keep substantial handler logic in `cdk/lib/lambda/*.ts`; reserve `Code.fromInline` for small self-contained handlers. `CfnExpressGatewayService.attrEndpoint` already includes `https://`; pass it verbatim to URL environment variables, custom-resource properties, and outputs rather than constructing `https://${...}`.
- **Comments**: explain why a design exists, including operational gotchas and failed alternatives. Do not replace these comments with terse restatements of the code.
- **Python**: 4-space indent, `from __future__ import annotations`, modern type hints (`str | None`, built-in generics), dataclasses for response models, and module-level docstrings for design rationale. Read all configuration through `app.config.settings`; do not read environment variables or create boto3 clients at import time.
- **Python error handling**: use `GatewayError`/`GatewayModelsError`, convert failures to friendly UI messages, and annotate intentional broad catches with `# noqa: BLE001`. Use `# nosec` only with an explanation. Keep gateway calls async and short-lived through httpx.
- **No formatter/linter config**: there is no ESLint, Prettier, Ruff, Black, or mypy setup. Match the surrounding file's style rather than introducing a new toolchain.

## Change discipline

- Keep `README.md` and numbered `docs/` guides in sync with behavioral changes; a code-only change is incomplete here.
- `PLAN.md` and `TASKLOG.md` are forward-looking notes, not the deployed architecture. Verify current behavior against code, README, and `docs/`.
- Before PRs, run `npm test`, the CDK type check and synth with placeholder context, and boot-test any changed container. Do not commit `.ovpn`, `.pem`, `.key`, `cdk.context.json`, or `cdk.out/`.
- Before implementing a new feature create and enter an appropriately named git branch.
- Update documentation and the steering files after every finished feature or change. 
