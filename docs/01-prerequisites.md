# 1. Prerequisites

Before deploying, you need:

- An AWS account with permission to create VPCs, ECS Express Mode services, Aurora clusters, IAM roles, Secrets Manager secrets, Site-to-Site VPN/Transit Gateway attachments, CloudWatch Logs/alarms, and KMS grants.
- An EU home region (default `eu-central-1`; any `eu-*` region works). The app rejects a non-EU `region` context value, and every stack, log group, and bucket is created there.
- [Amazon Bedrock model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html) granted for the Anthropic Claude models you intend to use, in the home region. The default catalog (Opus 4.8, Sonnet 4.6, Haiku 4.5) has `eu.anthropic.*` inference profiles in the EU; the gateway maps to those profiles explicitly and its IAM denies non-EU inference.
- Node.js 26 (selected by `cdk/.nvmrc` under nvm) and the AWS CDK CLI (`npm install -g aws-cdk`) on your machine.
- Docker, running locally (CDK builds and pushes the gateway and admin console container images as part of `cdk deploy`).
- An Okta tenant where you can create an OIDC application and a group, described below.
- The AWS CLI, configured with credentials for the target account.
- A private-connectivity choice: a customer gateway device with a static public IPv4 address for the default Site-to-Site VPN, an existing Transit Gateway for `tgw`, or your own landing-zone routing for `none`.

## Private connectivity inputs

The gateway and admin console have no public ingress. The deploy needs enough context to establish a route from your network to them. `connectivity` defaults to `s2s-vpn`, so a default dev/test deployment supplies the customer-gateway and on-premises values:

| Context key | Required for | Example | Purpose |
|---|---|---|---|
| `region` | all modes | `eu-central-1` | EU home region for every stack. Defaults to `eu-central-1`; a non-`eu-*` value fails before synth. |
| `connectivity` | all modes | `s2s-vpn` | `s2s-vpn` (dev/test default), `tgw`, or `none`. |
| `customerGatewayIp` | `s2s-vpn` | `203.0.113.10` | Static public IPv4 address of the router, strongSwan host, or libreswan host that terminates both tunnels. |
| `customerGatewayAsn` | `s2s-vpn` with BGP | `65000` | Customer-side BGP ASN. Omit only when `staticRoutes=true`; the customer gateway resource still uses ASN 65000 in that case. |
| `staticRoutes` | optional | `false` | Set `true` when the customer gateway device does not support BGP. The deployment then creates static VPN routes and VPC routes. |
| `onPremCidrs` | `s2s-vpn`, `tgw` | `10.20.0.0/16,10.30.0.0/16` | Corporate IPv4 ranges allowed through the private path. Comma-separated; used for routing, security-group ingress, and private-subnet NACLs. |
| `transitGatewayId` | `tgw` | `tgw-0123456789abcdef0` | Existing TGW. Its route tables, DX gateway association, and on-premises routes must already exist. |
| `resolverInbound` | optional | `false` | Set `true` when on-premises DNS cannot resolve the Express Mode hostnames. Creates an inbound Route 53 Resolver endpoint for a corporate conditional forwarder. |

For `connectivity=none`, there are no connectivity context values and no connectivity resources. The customer is responsible for supplying the route, DNS, and security-group path. Do not use `none` for the dev/test deployment unless that path already exists.

## Okta OIDC application

The gateway authenticates every user — developers on the CLI and admins in the console — through Okta via OIDC. You need one Okta application and one Okta group before you deploy.

1. In the Okta admin console, go to **Applications → Applications → Create App Integration**.
2. Choose **OIDC – OpenID Connect**, application type **Web Application**.
3. For the redirect URI, use a placeholder for now (e.g. `https://placeholder.invalid/oauth/callback`). The gateway's real URL is only known after it's deployed — you'll come back and update this once (see [02-deploy.md](02-deploy.md)).
4. Assign the app to whichever users or groups should be able to sign in.
5. From the app's **General** tab, note the **Client ID**. You'll pass this to `cdk deploy` as a context value.
6. Note your Okta org URL, e.g. `https://your-org.okta.com`. If you are using the default org authorization server (most tenants, unless you've explicitly created a custom one), the OIDC issuer is that bare org URL — not `https://your-org.okta.com/oauth2/default`. Confirm by fetching `https://your-org.okta.com/.well-known/openid-configuration` and checking the `issuer` field in the response.
7. Generate a **Client Secret** on the same tab. You will store this value in AWS Secrets Manager **before** deploying and pass the secret's ARN to CDK as `oidcClientSecretArn` (see below). The value itself is never passed as CDK context or written to a file in this repo.

### Store the client secret in Secrets Manager

Create the secret in the same account and region you will deploy to, using the Secrets Manager console or the CLI. The CLI form below reads the value without echoing it and references it through a shell variable, so the value does not appear in your shell history:

```bash
read -rsp "Okta client secret: " OKTA_CLIENT_SECRET; echo
aws secretsmanager create-secret \
  --name claude-gateway/okta-client-secret \
  --description "Okta OIDC client secret for the Claude apps gateway" \
  --secret-string "$OKTA_CLIENT_SECRET" \
  --region <your-region>
unset OKTA_CLIENT_SECRET
```

Note the `ARN` in the response and pass it to `cdk deploy` as `-c oidcClientSecretArn=<that ARN>`. The ARN is not a secret. The secret value never leaves Secrets Manager, so neither `cdk.context.json` nor the synthesized CloudFormation template can contain it. The gateway's task execution role is granted read access to this secret; the deploy does not create, populate, rotate, or delete it.

If you encrypt the secret with a customer-managed KMS key instead of the default `aws/secretsmanager` key, also grant the gateway's task execution role `kms:Decrypt` on that key; otherwise ECS cannot inject the secret at task start.

### Admin group

Create an Okta group (for example, `claude-gateway-admins`) and add to it every user who should be able to manage spend limits and model access through the admin console. Membership in this group — not network placement — is what the gateway and console use to decide who can reach admin-only functionality.

The group name is passed to `cdk deploy` as a context value (`adminOktaGroupName`) and is also the value the gateway checks against each signed-in user's `groups` claim.

### Groups claim and the org authorization server

For the gateway to see group membership, your Okta app's ID token (or `/userinfo` response) must include a `groups` claim listing each user's group memberships. Configure this under your Okta authorization server's **Claims** settings, scoping the claim to the groups you want exposed (e.g. a filter on group name, so you don't leak your entire org's group list into every token).

If you're using the default org authorization server (the common case, confirmed in this project's own deployment), it returns a thin ID token that omits `email` and `groups` regardless of claims configuration — the gateway must fall back to the `/userinfo` endpoint to get them. This repo's `gateway/gateway.yaml` template already sets `oidc.userinfo_fallback: true` for this reason. If you have a custom authorization server configured differently, you may not need this, but leaving it `true` is safe either way.

## What CDK deploy will ask for

`cdk deploy` needs the Okta configuration and the private-connectivity values from the table above, all passed as [CDK context values](https://docs.aws.amazon.com/cdk/v2/guide/context.html) on the command line (see [02-deploy.md](02-deploy.md) for exact commands):

| Context key | Example value | Where it comes from |
|---|---|---|
| `oidcIssuer` | `https://your-org.okta.com` | Okta app's General tab / discovery document, step 6 above |
| `oidcClientId` | `0oaXXXXXXXXXXXXXXXXX` | Okta app's General tab, step 5 above |
| `oidcClientSecretArn` | `arn:aws:secretsmanager:eu-central-1:123456789012:secret:claude-gateway/okta-client-secret-AbCdEf` | ARN of the pre-created secret from step 7 above |
| `adminOktaGroupName` | `claude-gateway-admins` | The group you created above |
| `connectivity` and mode-specific keys | `s2s-vpn`, `customerGatewayIp`, `customerGatewayAsn`, `onPremCidrs` | The private-connectivity table above |

Only the secret's ARN is passed as CDK context. Its value stays in Secrets Manager, so `cdk.context.json` and the synthesized CloudFormation template contain no client-secret value. CDK imports the secret and grants the gateway's task execution role read access; it does not create or manage the secret's lifecycle.
