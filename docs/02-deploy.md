# 2. Deploy

These are the literal steps to deploy this repo into your own AWS account. Complete [01-prerequisites.md](01-prerequisites.md) first — you need an Okta client ID, issuer, admin group name, and the ARN of the Secrets Manager secret holding the client secret before starting.

## 2.1 Install and bootstrap

```bash
git clone <this-repo-url>
cd claude-apps-gateway-on-aws/cdk
npm install
```

This deployment has an EU home region. It defaults to `eu-central-1`; pass `-c region=eu-west-1` (or another `eu-*` region) to choose a different one. The app rejects a non-`eu-*` region before synth, because PLAN 0.14 restricts Bedrock to `eu.anthropic.*` inference profiles and keeps every log and bucket in the home region. If this is the first CDK deployment in this account/region, bootstrap it with that same region:

```bash
npx cdk bootstrap aws://<your-account-id>/<your-region>
```

## 2.2 Deploy all eight stacks (the default)

For the default dev/test Site-to-Site VPN, pass your customer gateway's public IPv4 address, its BGP ASN, and the corporate CIDRs that will use the private path:

```bash
npx cdk deploy --all \
  -c region=eu-central-1 \
  -c oidcIssuer=https://your-org.okta.com \
  -c oidcClientId=0oaXXXXXXXXXXXXXXXXX \
  -c oidcClientSecretArn=<ARN of the pre-created Okta client secret> \
  -c adminOktaGroupName=claude-gateway-admins \
  -c connectivity=s2s-vpn \
  -c customerGatewayIp=<your customer gateway public IPv4> \
  -c customerGatewayAsn=65000 \
  -c onPremCidrs=10.20.0.0/16,10.30.0.0/16
```

If the customer gateway device does not support BGP, add `-c staticRoutes=true`. `customerGatewayAsn` may then be omitted; the customer gateway resource uses ASN 65000, but the deployment creates static VPN and VPC routes instead of relying on BGP propagation.

For an existing Transit Gateway, use `-c connectivity=tgw -c transitGatewayId=tgw-0123456789abcdef0 -c onPremCidrs=...`. The TGW must already have its route tables and, if used, Direct Connect gateway association. For a landing zone that supplies its own routes and DNS, use `-c connectivity=none`; no Site-to-Site VPN, TGW attachment, security-group ingress, or connectivity NACLs are created.

The gateway's Bedrock IAM policy allows only the home-region `eu.anthropic.*` inference profiles, EU foundation-model ARNs, and home-region application inference profiles, with explicit denies for US, APAC, global, and other non-EU profiles. `gateway.yaml` maps the three default models to their EU profiles explicitly; see [06-custom-inference-profile.md](06-custom-inference-profile.md) before changing the model catalog.
This builds and pushes two container images (the gateway and the admin console) on a temporary Linux x86_64 EC2 instance this deployment provisions for exactly that purpose — not locally on your machine — because the gateway's own Dockerfile downloads an x86_64-only binary; building it locally on an Apple Silicon Mac produces an image Fargate can't run at all. The build instance runs in a dedicated build subnet with no public IP and no inbound security-group rules. AWS API traffic uses the VPC endpoints; the NAT gateway carries the Claude release site and any API without an endpoint. The image-builder Lambda launches it for the build and terminates it when the build finishes, whether the build succeeds or fails. It retries the launch while the just-created instance profile propagates through IAM, starts only after the build role's S3 read policy exists, and stops waiting about a minute before the 15-minute Lambda limit, so a slow or blocked build fails with the tail of the docker build log instead of a bare timeout. A shutdown backstop covers a Lambda that dies before cleanup, and deleting the stack terminates any instance left by an interrupted build and waits for it to be gone. No build instance keeps running after the deploy. Both image tags are derived from their source hashes, and both ECR repositories use scan-on-push and immutable tags. The builder resolves each pushed image to a `repository@sha256:...` reference, and the ECS services deploy by that digest, so changing the Dockerfile, binary pin, or gateway config changes the image URI and makes CloudFormation replace the tasks on redeploy. Re-running the builder with unchanged sources reuses the existing image instead of pushing the immutable tag again. To force a fresh build of the same source (for example, to pick up a newer base image), delete the corresponding image tag in ECR before redeploying. The full deploy order is: the network stack (VPC, subnets, NAT Gateway, security groups), the keys stack (customer-managed KMS keys), the connectivity stack (Site-to-Site VPN, TGW attachment, or nothing), the database stack (Aurora Serverless v2 Postgres with deletion protection, a final snapshot on removal, `platform`-CMK storage, 35-day backups, a 0.5 ACU minimum and PostgreSQL log export), the secrets stack, the build-machine stack, the gateway stack, and the admin console stack. The optional `-c egressFirewall=true` adds the egress firewall stack. When the firewall is enabled, the build-machine stack explicitly depends on it: the build subnet has no default route until the firewall endpoints and routes exist, so the image build must not start first. Expect this to take 25–35 minutes — most of it Aurora cluster creation, the build machine's Docker build/push cycle, and the two ECS Express Mode services and their shared internal load balancer.

The network stack keeps AWS API traffic inside the VPC with private-DNS interface endpoints for Bedrock runtime and control plane, Secrets Manager, STS, CloudWatch Logs and monitoring, ECR API/Docker, KMS, SSM (including SSM Messages and EC2 Messages for the agent's control channel), and ECS, plus an S3 gateway endpoint for ECR image layers and build assets. Each interface endpoint has one ENI per AZ in the gateway subnets; the admin-console and build subnets reach the same endpoints over the VPC-local route. Every private subnet can reach the interface endpoints, so the gateway, admin console, and build machine can reach them without NAT. The AWS SDKs and CLIs need no configuration change: their normal service hostnames resolve to the endpoint ENIs. The NAT gateway remains for the Claude release site, the Okta IdP, and any AWS API without an endpoint.

### Optional: gateway capacity for 250–300 users
The default deployment runs one gateway task and lets Express Mode burst to a second when average CPU exceeds 60%. For the 250–300 user target, add this context value to the deploy command:
```bash
-c gatewayHighAvailability=true
```
This keeps two gateway tasks running across the two private subnets (one per AZ) and allows up to four under load. It doubles the always-on gateway Fargate cost, so leave it off for dev/test and reference evaluations. Both profiles use `/readyz` as the Express health check, so store readiness is part of task health. Verify task count, AZ placement, and one-task-stop behavior after deployment in [03-verify.md](03-verify.md).
### Optional: filter egress with AWS Network Firewall

By default the private subnets route Internet-bound traffic straight to NAT. To default-deny egress and allow only the IdP and the build machine's package/release sources, add this context value to the deploy command:

```bash
-c egressFirewall=true
```

That creates a ninth stack, `ClaudeGatewayEgressFirewallStack`. It is never created without the flag. Network Firewall is billed per endpoint-hour in each AZ and can be one of the more expensive parts of this deployment, so most dev/test deployments should leave it off. Customers who already run a different firewall appliance can leave the flag off and replace the private subnet default routes with their own appliance or Transit Gateway routes; the dedicated build subnet remains available for their own source-scoped rules. The deploying principal needs permission to create the Network Firewall service-linked role (`iam:CreateServiceLinkedRole`) and to manage CloudWatch Logs resource policies for the log group (`logs:PutResourcePolicy`, `logs:DescribeResourcePolicies`, `logs:DescribeLogGroups`).

The stack uses one Network Firewall resource per AZ, each with one endpoint in a dedicated firewall subnet. One endpoint per firewall keeps the route target unambiguous without a lookup custom resource. The gateway, admin-console, and build subnets route `0.0.0.0/0` to the endpoint in their own AZ, the firewall subnets route to NAT, and the public subnets route each private subnet CIDR back to the same endpoint so return traffic is inspected by the stateful firewall. Two strict-order allowlists apply:

- **IdP hosts** for the gateway and admin-console subnets: `login.microsoftonline.com`, `login.microsoft.com`, `login.windows.net`, `sts.windows.net`, and the host from `oidcIssuer` (for example `your-org.okta.com`). Add a customer IdP or proxy host with `-c egressFirewallAdditionalDomains=login.example.com,.examplecdn.com`.
- **Build-only hosts** for the temporary build subnet: `downloads.claude.ai`, `public.ecr.aws` and its image-layer CloudFront host `d2glxqk2uabbnd.cloudfront.net`, `deb.debian.org`, `security.debian.org`, `pypi.org` and `files.pythonhosted.org` (the admin console's Python dependencies), and `cdn.amazonlinux.com`. The Claude release site is therefore not reachable from the long-lived gateway or console tasks. If you change base images, package mirrors, or the release source, update `BUILD_EGRESS_DOMAINS` in `cdk/lib/egress-firewall-stack.ts` before enabling the firewall.

The policy's default action drops established flows that no allowlist passes (`aws:drop_established`) and logs each one as an alert (`aws:alert_established`). A drop-all default (`aws:drop_strict`) does not work with these allowlists: the TLS SNI and HTTP Host they match exist only after the TCP handshake, so drop-all blocks every connection, allowed hosts included. UDP and ICMP through the firewall are dropped; DNS uses the VPC resolver and time sync uses the link-local Amazon Time Sync Service, neither of which traverses the firewall.

AWS API traffic does not go through the firewall: interface endpoints and the S3 gateway endpoint keep it on the VPC-local path. The firewall's alert and flow logs go to `/aws/vendedlogs/claude-gateway/network-firewall`, encrypted with the `audit` KMS key and retained 400 days. If a build or sign-in fails under the firewall, the ALERT entries name the blocked host in `event.tls.sni` or `event.http.hostname`:

```bash
aws logs filter-log-events \
  --log-group-name /aws/vendedlogs/claude-gateway/network-firewall \
  --filter-pattern '{ $.event.event_type = "alert" }' \
  --query 'events[].message' --output text --region <your-region> | head -n 20
```

Add a missing build host to `BUILD_EGRESS_DOMAINS`, or a missing IdP host with `egressFirewallAdditionalDomains`.

**Disabling or removing the firewall is a two-step operation.** The stack is not part of the CDK app when the flag is false, so a later `cdk deploy --all` without the flag does not delete it. Do not simply omit the flag on an existing deployment: the network stack would try to restore NAT default routes while the firewall stack's routes still occupy those route tables. To turn it off:

1. Destroy only the firewall stack, using the same context values as the deploy:
   ```bash
   npx cdk destroy ClaudeGatewayEgressFirewallStack \
     -c oidcIssuer=https://your-org.okta.com \
     -c oidcClientId=0oaXXXXXXXXXXXXXXXXX \
     -c oidcClientSecretArn=<ARN of the pre-created Okta client secret> \
     -c connectivity=s2s-vpn \
     -c customerGatewayIp=<the value used for deploy> \
     -c customerGatewayAsn=65000 \
     -c onPremCidrs=10.20.0.0/16,10.30.0.0/16 \
     -c egressFirewall=true
   ```
2. Re-run the deploy command from [2.2](#22-deploy-all-eight-stacks-the-default) without `egressFirewall` (or with `-c egressFirewall=false`) to restore the NAT routes.

Verify the firewall resources and routes after deploy:

```bash
for firewall in claude-gateway-egress claude-gateway-egress-2; do
  aws network-firewall describe-firewall \
    --firewall-name "$firewall" \
    --query 'FirewallStatus.{Status:Status,Endpoints:SyncStates}' \
    --region <your-region>
done

aws ec2 describe-route-tables \
  --filters "Name=vpc-id,Values=<vpc-id>" \
  --query 'RouteTables[].{RouteTable:RouteTableId,Routes:Routes[].[DestinationCidrBlock,GatewayId,NatGatewayId]}' \
  --output table --region <your-region>
```

The private workload route tables should target firewall endpoint IDs (`vpce-...`), not the NAT gateway. The firewall subnet route tables should target the NAT gateway. For a data-plane check, run `curl https://example.com` from a task in a gateway private subnet: it must fail. Then complete the normal Okta/Entra device-flow sign-in to prove the IdP allowlist works. The emulator test in `cdk/test/emulator-egress-firewall.test.ts` covers the control-plane lifecycle; it does not test packet filtering.

To inspect the build instance's network placement while a build is running, run:

```bash
aws ec2 describe-instances \
  --filters "Name=tag:claude-gateway-build-machine,Values=ClaudeGatewayBuildMachineStack" \
            "Name=instance-state-name,Values=pending,running" \
  --query 'Reservations[].Instances[].[InstanceId,SubnetId,PublicIpAddress]' \
  --output table --region <your-region>
```

`PublicIpAddress` is absent for the private build instance. The instance is terminated automatically when the build finishes, so this command returns no rows after a successful deploy; run it during a rebuild (for example after changing `gateway/Dockerfile`) to observe the temporary instance.

The Okta client secret is created in Secrets Manager before the deploy ([01-prerequisites.md](01-prerequisites.md)) and referenced by ARN, because the gateway validates its full configuration schema at boot and treats `client_secret` as required — an earlier design that deployed with an empty placeholder secret and asked you to fill it in afterward caused the gateway to crash-loop on every launch attempt, since ECS Express Mode gives up and CloudFormation rolls back the whole stack before there's ever a chance to patch it in. The secret must therefore exist before `ClaudeGatewayStack` creates the ECS service.

Only the ARN passes through CDK context. The secret value never leaves Secrets Manager, so it cannot appear in `cdk.context.json` or the synthesized template. The deployment does not create, rotate, or delete the secret. If the secret uses a customer-managed KMS key, grant the gateway's task execution role `kms:Decrypt` on that key so ECS can inject it at task start.

CDK will prompt you to approve IAM policy changes before creating any of the roles described in [the architecture overview](../README.md#architecture) — this is expected the first time; review and accept.

When it finishes, note the two URLs printed in the outputs:

```
ClaudeGatewayStack.GatewayEndpoint = https://cl-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.ecs.<region>.on.aws
ClaudeGatewayAdminConsoleStack.AdminConsoleEndpoint = https://cl-yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy.ecs.<region>.on.aws
```

These hostnames are generated by ECS Express Mode and are not predictable before deployment — that's expected, and both stacks already patch their own `*_PUBLIC_URL` environment variable to the correct value automatically as part of the deploy (see the "URL fixer" custom resource in `gateway-stack.ts`/`admin-console-stack.ts` if you want to see how). The fixer sends the service's container definition back with only that variable changed, so the log configuration and secrets are preserved, and it makes no update when the value is already correct. When it does update, ECS runs a second rolling deployment that CloudFormation does not wait for: wait for the service to be stable (`aws ecs wait services-stable`) before testing.

The ECS Express Mode `Endpoint` attribute already includes the `https://` scheme. The stacks pass it through verbatim when setting `*_PUBLIC_URL` and `GATEWAY_BASE_URL`; prepending another `https://` produces `https://https://...` and breaks sign-in redirects.

## 2.3 Establish and verify private connectivity

The gateway and admin console are on private subnets with no direct internet route (see [the architecture overview](../README.md#architecture)). Finish this section before the sign-in steps: both the browser device-authorization flow and the CLI must resolve the private hostnames and reach the shared internal ALB from your network.

### Site-to-Site VPN (the dev/test default)

The connection has two tunnels. Configure the customer gateway device so it can bring up **both** tunnels; one is not a hot spare you configure later. Use route-based IPsec, IKEv2 only, AES-256-GCM, SHA-384 or stronger, DH group 20 or higher, NAT traversal, and DPD restart. The CDK template does not weaken these settings to support older IKEv1 proposals.

For a dev/test far end, use either a router that supports those proposals or a small Linux host running strongSwan/libreswan with a static public IPv4 address. Give it a security group/NACL that permits UDP 500 and 4500 from the two AWS tunnel outside addresses (and ESP if you deliberately run without NAT-T), then use the [AWS device-sample configuration API](https://docs.aws.amazon.com/vpn/latest/s2svpn/SetUpVPNConnections.html) to generate the starting configuration:

```bash
VPN_CONNECTION_ID=$(aws cloudformation describe-stacks \
  --stack-name ClaudeGatewayConnectivityStack \
  --query "Stacks[0].Outputs[?OutputKey=='VpnConnectionId'].OutputValue" \
  --output text --region <your-region>)

aws ec2 describe-vpn-connections \
  --vpn-connection-ids "$VPN_CONNECTION_ID" \
  --query 'VpnConnections[0].VgwTelemetry[].{TunnelOutsideIp:OutsideIpAddress,Status:Status,Message:StatusMessage}' \
  --output table --region <your-region>

aws ec2 describe-vpn-connection-device-types --region <your-region>

aws ec2 get-vpn-connection-device-sample-configuration \
  --vpn-connection-id "$VPN_CONNECTION_ID" \
  --vpn-connection-device-type-id <device-type-id-from-the-previous-command> \
  --internet-key-exchange-version ikev2 \
  --query VpnConnectionDeviceSampleConfiguration --output text \
  --region <your-region> > customer-gateway.cfg
```

For the default dynamic/BGP VPN, use the **Generic / Vendor Agnostic** device type for the sample: the StrongSwan-specific sample type only supports `staticRoutesOnly=true` connections. The sample is a starting point. For a Linux host, prefer a route-based VTI/XFRM configuration over a policy-based `leftsubnet`/`rightsubnet` tunnel, and make sure the kernel installs routes for the on-premises CIDRs. Configure each tunnel with its own outside address and PSK. The PSK values are generated into Secrets Manager, encrypted with the `platform` KMS key; they are deliberately **not** CloudFormation outputs:

```bash
# Repeat for Tunnel1PreSharedKeySecretArn and Tunnel2PreSharedKeySecretArn.
aws secretsmanager get-secret-value \
  --secret-id "$(aws cloudformation describe-stacks \
      --stack-name ClaudeGatewayConnectivityStack \
      --query "Stacks[0].Outputs[?OutputKey=='Tunnel1PreSharedKeySecretArn'].OutputValue" \
      --output text --region <your-region>)" \
  --query SecretString --output text --region <your-region> \
  | jq -r .preSharedKey
```

Do not paste the PSK into a shell command, ticket, or source file. Put it directly into the device's secret store. Because rotation is coordinated with the device, there is no automatic rotation that could silently break both tunnels.

Once both customer-gateway tunnels are configured, verify the AWS side:

```bash
aws ec2 describe-vpn-connections \
  --vpn-connection-ids "$VPN_CONNECTION_ID" \
  --query 'VpnConnections[0].VgwTelemetry[].{TunnelOutsideIp:OutsideIpAddress,Status:Status,AcceptedRoutes:AcceptedRouteCount}' \
  --output table --region <your-region>
```

Both tunnels should show `UP` (for static routing) or an established BGP session (for dynamic routing). If one does not, inspect the 400-day, KMS-encrypted tunnel log:

```bash
aws logs tail /aws/vendedlogs/claude-gateway/site-to-site-vpn \
  --since 15m --region <your-region>
```

The stack also creates one CloudWatch alarm per tunnel, using the tunnel's `TunnelState` metric. Alarm actions are not wired in this step; connecting them to the security notification channel is part of the later alarm-action work. To test failover, schedule maintenance, take one customer-gateway tunnel down, and confirm the corresponding alarm reaches `ALARM` after three five-minute datapoints while `/readyz` remains reachable over the other tunnel. Restore the tunnel afterward.

### Transit Gateway

For `connectivity=tgw`, verify that the `ClaudeGatewayConnectivityStack` attachment is `available`, that the TGW route table has the on-premises/DX routes, and that the VPC's private route tables point `onPremCidrs` at the TGW. The deployment creates the attachment and VPC routes only; the TGW route-table associations/propagations, DX gateway association, and corporate-side routes remain in the landing-zone configuration.

### DNS and the ingress reachability gate

The deployment passes a dedicated on-premises ingress security group to both Express Mode services, adds explicit HTTPS rules for the on-premises CIDRs to the gateway's Express-managed ALB security group (the admin console shares that ALB), and replaces the private subnets' default NACL with explicit on-premises HTTPS and required return-path rules. Verify these layers before continuing:

```bash
# The managed ALB security group should include TCP 443 from each onPremCidr.
aws ecs describe-express-gateway-service \
  --service-arn <gateway-service-arn-from-ClaudeGatewayStack> \
  --query 'service.ecsManagedResourceArns.ingressPath.loadBalancerSecurityGroups' \
  --region <your-region>
aws ec2 describe-security-groups --group-ids <security-group-id-from-the-previous-command> \
  --query 'SecurityGroups[].IpPermissions' --region <your-region>

# The hostname must resolve to private ALB addresses.
dig +short <gateway-hostname>
dig +short <admin-console-hostname>

# From a host in the on-premises CIDR, not from an EC2 instance in the VPC.
curl -sS https://<gateway-hostname>/healthz
curl -sS https://<gateway-hostname>/readyz
```

If the Express hostname does not resolve from on-premises DNS, rerun the deploy with `-c resolverInbound=true`. That creates a Route 53 Resolver inbound endpoint in the gateway private subnets. Read its addresses with `aws route53resolver get-resolver-endpoint --resolver-endpoint-id <ResolverEndpointId output>`, then configure a corporate DNS conditional forwarder for the `ecs.<region>.on.aws` zone (or the relevant private hosted zone) to those addresses. If the managed ALB security group does not include the on-premises sources, stop and resolve that ingress before proceeding; do not work around it by exposing the service publicly. The 0.6d live gate also requires the CLI device-flow login to complete from the same host.

### Note: no per-console source-IP allowlist

Express Mode shares a single internal Application Load Balancer per VPC across Express services, so the console's hostname is served from the gateway's subnets. The private-subnet NACL can permit the on-premises ranges, but it cannot distinguish gateway traffic from console traffic. Access is controlled by private connectivity and by the gateway's admin-group checks on every admin API call. If a narrower console allowlist is required, add an L7 control on the shared ALB, such as AWS WAF with a rule matching the console hostname and the approved source ranges.

**Do this before the sign-in step below, not after** — the admin console itself and the gateway's `/device` page (which its sign-in flow redirects to) only resolve and respond if you already have a route to their private subnets. Without the private path, those pages will hang indefinitely with no error at all, which can look like the deployment itself is broken when it isn't.

## 2.4 Update the Okta redirect URI

Go back to your Okta app registration ([01-prerequisites.md](01-prerequisites.md), step 3) and replace the placeholder redirect URI with the real one, using the gateway's actual endpoint from the stack output:

```
https://<your-gateway-endpoint>/oauth/callback
```

Save the change in Okta.

**If you skip this step** (or set the wrong URL), you'll get all the way through the VPN connection and the device-authorization flow, and then Okta itself will reject the sign-in with a page like this:

```
Bad Request
The 'redirect_uri' parameter must be a Login redirect URI in the client app settings: <link to your app>
Error: The 'redirect_uri' parameter must be a Login redirect URI in the client app settings...
```

That's Okta telling you exactly what's wrong — the URL above must be entered verbatim (including `/oauth/callback`) as a **Sign-in redirect URI** on your Okta app's General tab. Save the change, then start the sign-in flow again from the beginning (the device code from the failed attempt will have expired).

## 2.5 Verify the gateway booted successfully

```bash
curl -s https://<your-gateway-endpoint>/healthz
curl -s https://<your-gateway-endpoint>/readyz
```

`/healthz` is the liveness check. `/readyz` also verifies that the gateway can reach PostgreSQL, so both must succeed before sign-in will work.

## 2.6 Done

At this point the gateway and admin console are both running with real Okta authentication wired up. Continue to [03-verify.md](03-verify.md) to confirm everything works end to end.
