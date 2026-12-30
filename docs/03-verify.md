# 3. Verify

A quick end-to-end check that the deployment is genuinely working, not just "all resources show green in the console."

**Prerequisite: private connectivity first.** The gateway and the admin console both live on private subnets with no direct internet route, and Express Mode serves their hostnames from a shared internal load balancer, so the admin console's sign-in flow (3.2) and the CLI sign-in (3.5) both need a private network path. Complete [2.3 Establish and verify private connectivity](02-deploy.md#23-establish-and-verify-private-connectivity) first, including both Site-to-Site VPN tunnels (or the TGW attachment) and the DNS/ingress gate. Without it, step 3.2 will hang indefinitely with no error, which looks like the deployment is broken when it isn't. From the public internet, both hostnames should time out; that is expected.

## 3.1 Gateway health

```bash
curl -s https://<your-gateway-endpoint>/healthz
curl -s https://<your-gateway-endpoint>/readyz
```

Expect `{"status":"ok"}` or similar from both endpoints. `/healthz` is liveness; `/readyz` also checks the PostgreSQL store. ECS Express uses `/readyz` as its task health check in both capacity profiles, so a store outage can make the only task in a default deployment unhealthy. If either fails, check the gateway's CloudWatch Logs group (`ClaudeGatewayStack-GatewayLogGroup...` in the console, or `aws logs tail /aws/ecs/... --follow`) for the boot sequence — a healthy boot logs config load, database migrations, then `claude gateway listening on http://0.0.0.0:8080`.

## 3.2 Admin console sign-in

From a host behind the customer gateway (or connected through the TGW path):
1. Open `https://<your-admin-console-endpoint>/signin` in a browser.
2. Click through the device authorization flow — this hands off to your Okta sign-in page, then back to a device-code confirmation screen.
3. Sign in with a user who is a member of your admin Okta group ([01-prerequisites.md](01-prerequisites.md)).
4. You should land on `/spend/dashboard`. If instead you land on `/not-authorized`, the signed-in user isn't in the admin group, or the `groups` claim isn't reaching the gateway — recheck the Okta claims configuration and `adminOktaGroupName` context value from your deploy.

## 3.3 Spend limits

From the console, go to **Limits** (`/spend/limits`) and create a test organization-wide limit (e.g. $10/monthly). Confirm it appears in the list. Then check the gateway's own audit log — go to **Audit** (`/spend/audit`) in the console, or query the gateway directly:

```bash
curl -s -H "Authorization: Bearer <admin's gateway token>" \
  https://<your-gateway-endpoint>/v1/organizations/audit_log?limit=5
```

The entry for your test limit should show `actor: oidc:<the admin's Okta subject>` — confirming the console performed this write using the signed-in admin's own identity, not a shared service credential.

Delete the test limit when done.

## 3.4 Model access

Go to **Models** (`/models`) in the console. You should see the live Bedrock Anthropic models that have an `eu.anthropic.*` inference profile in the home region, each marked enabled/disabled based on the gateway's current `AVAILABLE_MODELS_RAW` setting (all three default models — Opus, Sonnet, Haiku — are enabled after a fresh deploy). See [04-admin-console-guide.md](04-admin-console-guide.md) for how to change this.

## 3.5 A real inference call

The CLI picks up the gateway URL from a **managed settings** file, not your personal `~/.claude/settings.json` — `forceLoginGatewayUrl`/`forceLoginMethod: "gateway"` are only honored from the managed tier. Create or edit the managed-settings file for your OS (e.g. on macOS, `/Library/Application Support/ClaudeCode/managed-settings.json`; requires `sudo` to write) with:

```json
{
  "forceLoginMethod": "gateway",
  "forceLoginGatewayUrl": "https://<your-gateway-endpoint>"
}
```

If your machine also has a user-level copy of this file (e.g. `~/Library/Application Support/ClaudeCode/managed-settings.json` on macOS), the **system-level file takes precedence** — editing only the user-level copy will silently have no effect. With the private route still active, open a new terminal, run `claude`, and `/login` (or the CLI's normal startup flow) should resolve to your gateway's URL. Confirm this on the "Trust gateway" prompt — it should show your actual gateway hostname, not a stale or unrelated one. Approve the device-authorization prompt the same way as 3.2, then run a simple prompt and confirm it completes. Then check the audit log again — you should see the inference call recorded with the model used and the actor's identity.

If 3.1–3.5 pass, the deployment is fully verified: authentication, spend-limit management, model-access management, and real inference through Bedrock.

## 3.6 AWS service endpoints

This infrastructure check does not require an IdP. The network stack routes AWS API traffic through private-DNS interface endpoints and an S3 gateway endpoint instead of NAT. List them:

```bash
VPC_ID=$(aws ec2 describe-vpcs \
  --filters "Name=tag:aws:cloudformation:stack-name,Values=ClaudeGatewayNetworkStack" \
  --query 'Vpcs[0].VpcId' --output text --region <your-region>)

aws ec2 describe-vpc-endpoints \
  --filters "Name=vpc-id,Values=$VPC_ID" \
  --query 'VpcEndpoints[].{Service:ServiceName,Type:VpcEndpointType,State:State}' \
  --output table --region <your-region>
```

Expect the S3 gateway endpoint and interface endpoints for `bedrock`, `bedrock-runtime`, `logs`, `monitoring`, `ecr.api`, `ecr.dkr`, `ecs`, `kms`, `secretsmanager`, `ssm`, `ssmmessages`, `ec2messages`, and `sts`, all in the `available` state.

From a host in a gateway private subnet — the temporary build instance works while a build is running, or launch a short-lived test instance there — confirm that private DNS resolves the service hostnames to private addresses:

```bash
getent hosts sts.<your-region>.amazonaws.com
getent hosts <your-account-id>.dkr.ecr.<your-region>.amazonaws.com
```

Both must return private VPC addresses, not public IPs. The NAT gateway's `AWS/NATGateway` `BytesOutToDestination` metric should be near zero at idle; the remaining runtime traffic is the IdP, with build-time release downloads and package installs accounting for short bursts.

## 3.7 Optional egress firewall (only with `-c egressFirewall=true`)

Skip this section if the deployment uses the default unfiltered NAT egress. If the optional firewall stack is enabled, first confirm that the firewall is ready and has one endpoint per AZ:

```bash
for firewall in claude-gateway-egress claude-gateway-egress-2; do
  aws network-firewall describe-firewall \
    --firewall-name "$firewall" \
    --query 'FirewallStatus.{Status:Status,Endpoints:SyncStates}' \
    --region <your-region>
done

aws logs describe-log-groups \
  --log-group-name-prefix /aws/vendedlogs/claude-gateway/network-firewall \
  --query 'logGroups[].{Name:logGroupName,Retention:retentionInDays,KmsKey:kmsKeyId}' \
  --region <your-region>
```

Each firewall must report `READY`, and its `SyncStates` map must contain an `Attachment.EndpointId` for its AZ. The log group must report 400 days and the `audit` KMS key ARN.

Then confirm the route tables. Workload subnets must default-route to a firewall endpoint, firewall subnets must default-route to NAT, and public subnet route tables must route each private subnet CIDR to a firewall endpoint for symmetric return inspection:

```bash
aws ec2 describe-route-tables \
  --filters "Name=vpc-id,Values=<vpc-id>" \
  --query 'RouteTables[].{RouteTable:RouteTableId,Routes:Routes[].[DestinationCidrBlock,GatewayId,NatGatewayId]}' \
  --region <your-region>
```

For the data-plane gate, launch a short-lived test instance in a gateway private subnet and run:

```bash
curl -sS --max-time 10 https://example.com
```

It must fail with a timeout, and the firewall log must show an ALERT entry for `example.com` (see [02-deploy.md](02-deploy.md#optional-filter-egress-with-aws-network-firewall) for the query). An allowed host such as `https://login.microsoftonline.com` must return an HTTP status. Then complete the normal Okta/Entra device-flow sign-in from the private network and confirm `/readyz` returns 200; the IdP allowlist must permit that flow. Trigger an image rebuild as well, so the build machine proves that its own allowlist still reaches the Claude release site, Debian mirrors, Amazon Linux repositories, and ECR. The emulator test covers the control-plane lifecycle only; it cannot prove packet filtering.

## 3.8 Database hardening

This infrastructure check does not require an IdP. Confirm the cluster's protection, encryption, backup, scaling and logging settings:

```bash
aws rds describe-db-clusters \
  --query 'DBClusters[?DatabaseName==`claude_gateway`].{Cluster:DBClusterIdentifier,StorageEncrypted:StorageEncrypted,DeletionProtection:DeletionProtection,KmsKey:KmsKeyId,BackupRetention:BackupRetentionPeriod,MinCapacity:ServerlessV2ScalingConfiguration.MinCapacity,MaxCapacity:ServerlessV2ScalingConfiguration.MaxCapacity,LogExports:EnabledCloudwatchLogsExports}' \
  --region <your-region>
```

Expect `DeletionProtection: true`, the `platform` KMS key ARN, `BackupRetention: 35`, `MinCapacity: 0.5`, `MaxCapacity: 4`, and `postgresql` in `LogExports`. The scaling configuration must not contain `SecondsUntilAutoPause`; PLAN 0.9 keeps a 0.5 ACU floor so the cluster never pauses. Also confirm the cluster's `StorageEncrypted` is `true` and its final-snapshot policy is exercised only during teardown.

The gateway retention settings live in `gateway/gateway.yaml`: `admin.audit_retention_days: 400`, `spend_retention_months: 13`, `identity_retention_days: 90`, and `enforcement.fail_closed_on_error: false` (fail open per Q8).

## 3.9 Gateway capacity (only with `-c gatewayHighAvailability=true`)
This infrastructure check does not require an IdP. The HA profile runs two gateway tasks at rest and allows four under load. The default profile remains one task with CPU burst to two. Find the service and its tasks:
```bash
SERVICE_ARN=$(aws cloudformation describe-stacks \
  --stack-name ClaudeGatewayStack \
  --query "Stacks[0].Outputs[?OutputKey=='GatewayServiceArn'].OutputValue" \
  --output text --region <your-region>)
SERVICE_NAME=${SERVICE_ARN##*/}
aws ecs describe-services \
  --services "$SERVICE_ARN" \
  --query 'services[0].{Desired:desiredCount,Running:runningCount,Pending:pendingCount,Status:status}' \
  --region <your-region>
CLUSTER=$(aws ecs describe-services \
  --services "$SERVICE_ARN" \
  --query 'services[0].clusterArn' --output text --region <your-region>)
TASK_ARNS=$(aws ecs list-tasks \
  --cluster "$CLUSTER" --service-name "$SERVICE_NAME" \
  --query 'taskArns[]' --output text --region <your-region>)
aws ecs describe-tasks \
  --cluster "$CLUSTER" --tasks $TASK_ARNS \
  --query 'tasks[].{Task:taskArn,AZ:availabilityZone,Status:lastStatus,Health:healthStatus}' \
  --region <your-region>
```
Expect `Desired` and `Running` to be 2, with two tasks in different Availability Zones. The emulator test in `cdk/test/emulator-gateway-capacity.test.ts` covers the control-plane profile only; it cannot verify task placement or target health.
For a no-auth failover proxy, run a continuous readiness loop from the private network:
```bash
while true; do
  curl -sS -o /dev/null -w '%{http_code}\n' https://<your-gateway-endpoint>/readyz
  sleep 1
done
```
While the loop runs, stop one task:
```bash
aws ecs stop-task \
  --cluster "$CLUSTER" --task <one task ARN> \
  --reason "PLAN 0.10 failover test" --region <your-region>
```
Expect no non-200 responses, and expect ECS to replace the task until two are running again. The connected-CLI equivalent requires working Okta/Entra authentication and remains deferred until an IdP is available.
The approximately 100-session streaming load test also requires CLI authentication. Run it only in a non-production copy with `load_test_mode` enabled, never on a live gateway, and confirm CPU stays below the 60% scale target.

## 3.10 OIDC client secret handling (PLAN 0.11)

This check does not require an IdP. The deployment references a pre-created secret; it does not create one. Confirm the secret still exists in Secrets Manager and that no secret value reached the synthesized templates or context:

```bash
aws secretsmanager describe-secret \
  --secret-id <your-oidc-client-secret-arn> \
  --query '{Arn:ARN,Name:Name,KmsKeyId:KmsKeyId}' \
  --region <your-region>

# Run from the repo root after cdk synth. Both greps must return no matches.
grep -R '"SecretString"' cdk/cdk.out/*.template.json
grep -n 'oidcClientSecret=' cdk/cdk.context.json
```

`grep` exits 1 with no output when there are no matches. The generated JWT, admin write-key, and console session secrets use `GenerateSecretString` and are expected in the templates; the Okta client secret must not appear as a `SecretString` value. Only `oidcClientSecretArn` may appear in context.
## 3.11 Log retention and encryption (PLAN 0.12)
This infrastructure check does not require an IdP. List the log groups the deployment owns, with their retention and KMS key:
```bash
aws logs describe-log-groups \
  --log-group-name-prefix /claude-gateway \
  --query 'logGroups[].{Name:logGroupName,Retention:retentionInDays,KmsKey:kmsKeyId}' \
  --region <your-region>
aws logs describe-log-groups \
  --log-group-name-prefix /aws/vendedlogs/claude-gateway \
  --query 'logGroups[].{Name:logGroupName,Retention:retentionInDays,KmsKey:kmsKeyId}' \
  --region <your-region>
aws logs describe-log-groups \
  --log-group-name-prefix "/aws/rds/cluster/$CLUSTER_ID/postgresql" \
  --query 'logGroups[].{Name:logGroupName,Retention:retentionInDays,KmsKey:kmsKeyId}' \
  --region <your-region>
```
`$CLUSTER_ID` is the Aurora cluster identifier captured in [05-cleanup.md](05-cleanup.md). Expect:

| Log group | Retention | KMS key |
|---|---|---|
| `/claude-gateway/gateway` | 400 | `audit` key ARN |
| `/claude-gateway/admin-console` | 400 | `audit` key ARN |
| `/claude-gateway/lambda/*` | 90 | `audit` key ARN |
| `/aws/vendedlogs/claude-gateway/site-to-site-vpn` | 400 | `audit` key ARN |
| `/aws/vendedlogs/claude-gateway/network-firewall` (only with `egressFirewall=true`) | 400 | `audit` key ARN |
| `/aws/rds/cluster/<cluster-id>/postgresql` | 400 | `audit` key ARN |

No group may show a `null` retention or key.

Both services must still log to their own groups after the deploy-time URL fixer updates them. Check the active task definitions' `awslogs-group`:

```bash
for service in <gateway-service-arn> <console-service-arn>; do
  TD=$(aws ecs describe-services --services "$service" \
    --query 'services[0].taskDefinition' --output text --region <your-region>)
  aws ecs describe-task-definition --task-definition "$TD" \
    --query 'taskDefinition.containerDefinitions[0].logConfiguration.options."awslogs-group"' \
    --output text --region <your-region>
done
```

Expect `/claude-gateway/gateway` and `/claude-gateway/admin-console`. The RDS group is created by RDS and configured by the `ClaudeGatewayDatabaseStack` retrying Lambda-backed custom resource, which waits for the group to appear before setting the 400-day retention and `audit` key, so it appears after the cluster is available. All of these groups are retained when their stack is deleted; ephemeral teardown deletes them explicitly. PLAN 0.12 deliberately creates no S3 log bucket and no Object Lock: the long-term S3 archive is PLAN B7.

## 3.12 ECR image hardening (PLAN 0.13)

This infrastructure check does not require an IdP. Both repositories must scan on push and reject tag overwrites:

```bash
REPO_NAMES=$(aws cloudformation describe-stack-resources \
  --stack-name ClaudeGatewayBuildMachineStack \
  --query 'StackResources[?ResourceType==`AWS::ECR::Repository`].PhysicalResourceId' \
  --output text --region <your-region>)

aws ecr describe-repositories \
  --repository-names $REPO_NAMES \
  --query 'repositories[].{Name:repositoryName,ScanOnPush:imageScanningConfiguration.scanOnPush,TagMutability:imageTagMutability}' \
  --output table --region <your-region>
```

Expect both repositories to report `ScanOnPush: True` and `TagMutability: IMMUTABLE`.

The build-machine stack outputs must be digest references, not tags:

```bash
aws cloudformation describe-stacks \
  --stack-name ClaudeGatewayBuildMachineStack \
  --query 'Stacks[0].Outputs[?OutputKey==`GatewayImageUri` || OutputKey==`AdminConsoleImageUri`].{Image:OutputKey,Uri:OutputValue}' \
  --output table --region <your-region>
```

Then confirm the running task definitions use the same form. Find the latest gateway and console task definitions:

```bash
aws ecs list-task-definitions \
  --family-prefix default-claudegatewaystack-gateway \
  --sort DESC \
  --query 'taskDefinitionArns[0]' --output text --region <your-region>
aws ecs list-task-definitions \
  --family-prefix default-claudegatewayadminconsolestack-console \
  --sort DESC \
  --query 'taskDefinitionArns[0]' --output text --region <your-region>
```

For each returned task-definition ARN:

```bash
aws ecs describe-task-definition \
  --task-definition <task-definition-arn> \
  --query 'taskDefinition.containerDefinitions[0].image' \
  --output text --region <your-region>
```

Both images must end in `@sha256:<64 hex characters>`. The admin console's model-access updates pass the gateway's current image string through unchanged, so a model change preserves the digest rather than reverting to a tag.

## 3.13 EU data residency (PLAN 0.14)

This section combines the offline assertions with the live checks to run during the Section 0 test. The gateway's IAM policy must allow only EU inference, and every enabled model must actually answer from an EU destination.

First confirm the EU inference profiles exist in the home region:

```bash
aws bedrock list-inference-profiles --region <your-region> \
  --type-equals SYSTEM_DEFINED \
  --query 'inferenceProfileSummaries[?starts_with(inferenceProfileId, `eu.anthropic.`)].inferenceProfileId' \
  --output table
```

Expect at least `eu.anthropic.claude-opus-4-8`, `eu.anthropic.claude-sonnet-4-6`, and `eu.anthropic.claude-haiku-4-5-20251001-v1:0`. The gateway maps these exact IDs in `gateway/gateway.yaml`; if Bedrock has published an EU profile for a newer model, it is not offered until you add a `models:` entry there and to `AVAILABLE_MODELS_RAW`.

The CDK assertions in `cdk/test/gateway-stack.test.ts` verify that no Allow statement contains a `us.`, `apac.`, `global.`, or other non-EU inference-profile ARN, that the foundation-model grant is `eu-*` only, and that explicit Deny statements cover the non-EU profiles and non-EU foundation models. They run as part of `npm test`.

For the live check, sign in through the CLI as in 3.5 and send a prompt with each enabled model selected through `/model`. Each must return a normal completion. Then inspect the gateway log group for the corresponding `inference` events with `status: 200` and the expected `model` IDs.

The destination-region check uses CloudTrail's service events for Bedrock. Once CloudTrail delivers to CloudWatch Logs (C4), run this Logs Insights query against the CloudTrail log group over a test day and keep it as a standing dashboard check (C10):

```text
fields @timestamp,
       serviceEventDetails.AdditionalEventData.additionalEntries.inferenceRegion as inferenceRegion
| filter eventType = "AwsServiceEvent"
| filter eventSource = "bedrock.amazonaws.com"
| stats count() as requests by inferenceRegion
| sort requests desc
```

Every row must have an `inferenceRegion` beginning with `eu-`. A `us-`, `ap-`, or empty value means a request left the EU and must be investigated before the deployment is used.

Finally, confirm the deployment's resources are in the home region. `aws logs describe-log-groups --region <your-region>` and `aws s3api list-buckets` must show the gateway, console, VPN, firewall, Lambda, and RDS log groups and any buckets in the EU home region, and the ADOT collector (C6) must run in the same region. The V3 residency script will automate this inventory.
