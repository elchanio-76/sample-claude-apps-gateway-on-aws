# 4. Admin console guide

The admin console has three functions: an effective-spend dashboard, spend-limit management, and model-access management. This page covers how to use each, and — importantly — how their underlying mechanisms differ, since that difference affects auditability.

The console is private, on its own subnet pair, and Express Mode serves its hostname from the same internal load balancer as the gateway. Reach it over the same private network path as the gateway (Site-to-Site VPN or Transit Gateway, selected by the `connectivity` context). Network placement does not replace the gateway's per-request admin-group checks. The console shows admin pages only to members of the group named by the `adminOktaGroupName` context value (default `claude-gateway-admins`), the same group the gateway enforces; CDK passes it to the console as `ADMIN_OKTA_GROUP_NAME`. Source-IP allowlisting is not configured on the shared load balancer because that is an L7 concern.

## Spend dashboard and limits

**Dashboard** (`/spend/dashboard`) shows effective spend per scope (organization, RBAC group, or user) for the selected period, read live from the gateway's own `/v1/organizations/effective` API.

**Limits** (`/spend/limits`) lets you create, list, and delete spend caps, scoped to the whole organization, an RBAC group, or an individual user. Each cap has an amount and a period (`daily`, `weekly`, or `monthly`).

Every action here — create or delete — is a direct call to the gateway's own admin API (`/v1/organizations/spend_limits`), authenticated with **the signed-in admin's own gateway-issued bearer token** (obtained via the same device-authorization flow the Claude Code CLI itself uses to sign developers in). The console holds no static admin credential for this. As a result:

- Every spend-limit change is recorded in the gateway's own audit log, attributed to `oidc:<the admin's Okta subject>`.
- If the admin's Okta group membership is revoked, their existing browser session stops being able to make these calls the next time the gateway checks — there's no separate credential to revoke.

## Model access

**Models** (`/models`) shows the live Anthropic models that have an `eu.anthropic.*` inference profile in the home region — not a hardcoded list — each one marked as currently enabled or disabled on your gateway. The console intersects Bedrock's foundation-model catalog with its system-defined inference profiles (`bedrock:ListInferenceProfiles`), so it cannot offer a model the gateway has no EU route for. PLAN 0.14 turns off `auto_include_builtin_models`; the gateway maps the three default models to EU profiles explicitly. To offer a newer model, add its `models:` entry to `gateway/gateway.yaml` (an image rebuild) and then enable it here. See [06-custom-inference-profile.md](06-custom-inference-profile.md).

Select the models you want available to developers and click **Apply changes**. This is a deliberate batch action, not a per-model instant toggle: applying a change triggers a real gateway redeployment (a new ECS task with the updated environment variable), so batching multiple selections into one apply avoids multiple unnecessary redeploys. The page shows "Applying..." while the new task starts and the old one drains, then flips to "Active" once settled (usually under two minutes).

### How live model-catalog changes work

The gateway's own configuration format (`gateway.yaml`) has no native way to populate a YAML list from a single environment variable — only scalar `${VAR}` substitution is supported. We solved this at the container level: the gateway's entrypoint (`gateway/entrypoint.sh`) expands a single `AVAILABLE_MODELS_RAW` environment variable into the YAML's `availableModels` list before the gateway process starts and parses the file. That one mechanism is what turns "which Claude models are available to developers" into a plain ECS environment-variable update (`ecs:UpdateExpressGatewayService`) — same container image, new variable value, no rebuild, no redeploy pipeline, no waiting on a CI job. Click **Apply changes** in the console, and the new catalog is live across your organization within minutes.

Because that value is substituted into `gateway.yaml` by the entrypoint, both sides validate it. The console accepts only model IDs that appear in its catalog and match `^[a-z0-9][a-z0-9.-]{0,63}$`. The entrypoint refuses to start the gateway unless `AVAILABLE_MODELS_RAW` is a single-line list such as `[claude-sonnet-4-6, claude-haiku-4-5]` made of lowercase letters, digits, `.` and `-`. A value set by hand through the ECS API that fails this check leaves the new tasks unable to start, and the Express deployment rolls back. The gateway container runs as an unprivileged user (UID 10001).

### The auditability difference from spend limits

Unlike spend limits, model-access changes are **not** gateway API calls — the gateway itself has no runtime API for its own model allow-list. Instead, the console's own AWS IAM task role calls `ecs:UpdateExpressGatewayService` directly against the gateway's ECS service. This means:

- Model-catalog changes do **not** appear in the gateway's own audit log.
- They are visible in AWS CloudTrail, attributed to the admin console's ECS task role — not to the individual admin who clicked "Apply changes" in the browser. If you need per-admin attribution for this action specifically, you'd need to add application-level logging in the console itself (not included in this reference implementation).

This is a real, intentional trade-off: it keeps the console's IAM permissions narrowly scoped to ECS operations on the gateway's own service (see `admin-console-stack.ts`'s task role policy) rather than requiring the gateway to expose a new admin API surface for something that's fundamentally an infrastructure change.
