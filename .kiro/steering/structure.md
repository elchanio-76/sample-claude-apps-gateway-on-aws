# Structure

```text
.
├── cdk/                        # AWS CDK v2 TypeScript app
│   ├── .nvmrc                  # Node.js 26 major for nvm
│   ├── bin/app.ts              # Composition root: creates the 8 default stacks and the opt-in firewall stack
│   ├── lib/
│   │   ├── network-stack.ts    # VPC, public/gateway/console/build/firewall subnets, NAT, security groups, VPC endpoints
│   │   ├── keys-stack.ts       # Customer-managed KMS keys: platform, audit, prompt-data
│   │   ├── log-group-names.ts  # Stable log group names shared by keys and service stacks; Lambda names and the RDS export pattern (0.12)
│   │   ├── connectivity-stack.ts # s2s-vpn, tgw, or none; hardening, NACLs, optional DNS resolver
│   │   ├── egress-firewall-stack.ts # Optional Network Firewall, default-deny allowlists, symmetric routes, log group
│   │   ├── database-stack.ts   # Hardened Aurora Serverless v2 (deletion protection, final snapshot, platform CMK, 35-day backups, 0.5 ACU min, Postgres log export) + postgres_url combiner
│   │   ├── secrets-stack.ts    # Generated JWT/admin/session secrets + external Okta secret
│   │   ├── build-machine-stack.ts # Lambda-launched private x86_64 EC2 image builder (no public IP), ECR repos (scan-on-push, immutable), digest image URIs
│   │   ├── gateway-stack.ts    # Private gateway ECS Express service, IAM roles, URL fixer
│   │   ├── admin-console-stack.ts # Private admin console ECS Express service, IAM, URL fixer
│   │   ├── compliance.ts      # cdk-nag packs and documented suppressions
│   │   └── lambda/             # TypeScript Lambda handlers bundled by NodejsFunction
│   │       ├── image-builder.ts           # Build-machine launch/build/terminate handler
│   │       ├── express-service-env.ts     # Shared Express env-var read-modify-write for the URL fixers
│   │       ├── gateway-url-fixer.ts
│   │       └── admin-console-url-fixer.ts
│   ├── test/                   # Jest assertion tests, one file per stack, handler unit tests, plus the opt-in emulator tests
│   ├── jest.config.js          # ts-jest config for cdk/test/
│   ├── package.json            # npm scripts and dependency pins
│   ├── cdk.json                # ts-node app entrypoint and CDK feature flags
│   └── tsconfig.json           # Strict TypeScript settings
├── gateway/
│   ├── Dockerfile              # Verified claude binary download, x86_64 image
│   ├── gateway.yaml            # Gateway config; explicit eu.anthropic.* model mappings
│   └── entrypoint.sh           # sed-substitutes AVAILABLE_MODELS_RAW, then execs claude gateway
├── admin-console/
│   ├── app/
│   │   ├── main.py             # FastAPI routes, template rendering, entrypoint
│   │   ├── config.py           # pydantic-settings environment configuration
│   │   ├── auth.py             # Session handling and unverified JWT display claims
│   │   ├── gateway_client.py   # Async device-flow and spend-limit API client
│   │   ├── gateway_models.py   # Bedrock catalog + ECS model-access management
│   │   ├── templates/          # Jinja2 HTML templates
│   │   └── static/css/         # Cloudscape CSS
│   ├── requirements.txt        # Exact Python dependency pins
│   └── Dockerfile              # python:3.12-slim, non-root appuser, /healthz check
├── docs/                       # Numbered deployment guides 01-06 plus images/
├── README.md                   # Current architecture and feature overview
├── CONTRIBUTING.md             # Required pre-PR validation
├── PLAN.md                     # Proposed future hardening work, not current state
└── TASKLOG.md                  # Working findings/backlog, not current state
```

## Organization rules

- `cdk/bin/app.ts` is the only place that assembles stacks. Add new cross-stack inputs as typed props on the receiving stack and pass existing construct attributes from the producing stack. It also attaches the cdk-nag checks in `cdk/lib/compliance.ts`.
- Every stack has a snapshot-free Jest assertion test in `cdk/test/`; add or update the matching test when a stack changes. cdk-nag acknowledgments live only in `cdk/lib/compliance.ts`, each with a reason and the PLAN.md step or TASKLOG item that tracks it.
- Stack deployment order is encoded by references: network, keys, connectivity, database, secrets, build machine, gateway, admin console, then the optional egress firewall. When `egressFirewall=true`, the build-machine stack explicitly depends on the firewall stack so the build subnet has a working default route before the image build starts. Keep one concern per stack and avoid reaching into another stack's internals. The firewall stack must not exist unless `egressFirewall=true`.
- `KeysStack` owns the KMS keys and their policies. Its audit-key CloudWatch Logs grant is scoped to the exact log-group ARNs named in `log-group-names.ts`; extend `auditLogGroupNames` in `bin/app.ts` when C6 adds the OTEL log group. The RDS PostgreSQL export group is the one ArnLike pattern because RDS generates its cluster suffix. Never add gateway or console roles to the `prompt-data` key policy. `ConnectivityStack` uses the `platform` key for PSK secrets and the `audit` key for the 400-day S2S tunnel log group. `EgressFirewallStack` uses the `audit` key for its 400-day firewall log group. PLAN 0.12 attaches the `audit` key to the gateway/console log groups (400 days), every Lambda log group (90 days), and the RDS PostgreSQL export log group (400 days via a retrying Lambda-backed Logs API custom resource); stable-named groups use `RETAIN_ON_UPDATE_OR_DELETE` so teardown retains them while a failed first create can still roll back.
- Gateway runtime behavior belongs in `gateway/gateway.yaml` and `entrypoint.sh`; admin console behavior belongs in the Python modules, not in CDK. CDK should supply environment variables, secrets, IAM, and service shape.
- The admin console's `main.py` owns HTTP routes. Put external calls in `gateway_client.py` and AWS-side model/ECS logic in `gateway_models.py`, keeping route handlers thin.
- Gateway YAML `${VAR}` expansion only works for scalar positions. `availableModels` is a list, so `entrypoint.sh` performs the shell-level `AVAILABLE_MODELS_RAW` substitution into `/tmp/gateway-resolved.yaml`. Preserve this mechanism when editing model-access behavior, including its input validation: the console's `validate_model_selection` and the entrypoint's pattern check both stop a model ID from injecting into the `sed` expression. PLAN 0.14 sets `auto_include_builtin_models: false` and maps each offered model to its `eu.anthropic.*` profile in the `models:` block; keep that block, `AVAILABLE_MODELS_RAW`, and the console's EU-profile filtering in sync.
- Images are built on the build-machine stack, not with CDK `DockerImageAsset`. The image-builder Lambda launches the build instance in the dedicated `build` subnet pair with public IP assignment disabled and terminates it when the build finishes; the stack has no long-lived EC2 instance. Changing Dockerfiles affects what that instance builds; verify image architecture and boot behavior. With `egressFirewall=true`, that subnet pair is also the source scope of the firewall's build-only allowlist.
- `cdk/cdk.out/`, `cdk/cdk.context.json`, Python caches/virtualenvs, and generated VPN/certificate files are local artifacts. `SPEC.md` and `docs/trying-out-a-deployed-gateway.md` are intentionally untracked.
