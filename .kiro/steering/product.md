# Product

This repository is a deployable reference architecture for Anthropic's Claude apps gateway on AWS, using Amazon Bedrock as the model provider. It also includes an admin console and pluggable private connectivity. A clean account should reach a working deployment with one `cdk deploy --all` once the IdP and connectivity context values are supplied.

## Components

- **Gateway**: private ECS Express Mode Fargate service fronting Bedrock. Uses OIDC device-flow sign-in (Okta by default), Aurora PostgreSQL for gateway state, and per-user spend limits and model allow-lists.
- **Admin console**: private, server-rendered FastAPI app on its own subnet pair for spend dashboards, spend-limit CRUD, audit history, and model access. Admins reach it over the private network path, sign in through the gateway's device authorization flow, and the console acts with the admin's own gateway token. It must never use a shared gateway admin key.
- **Connectivity**: `ConnectivityStack` selected by `connectivity=s2s-vpn|tgw|none`. The default is a two-tunnel Site-to-Site VPN with IKEv2-only hardened proposals, generated PSKs, KMS-encrypted logs, and per-tunnel alarms. `tgw` attaches to the customer's existing Transit Gateway/DX landing zone. `none` leaves connectivity to the customer. There is no Client VPN or shared `.ovpn` profile.
- **Build machine**: temporary Linux x86_64 EC2 instance in a private subnet with no public IP that builds and pushes both container images, then is terminated by the image-builder Lambda when the build finishes. AWS API traffic uses the VPC endpoints; NAT carries the Claude release site and APIs without an endpoint. The gateway image cannot be built locally on Apple Silicon because its Dockerfile downloads an x86_64-only binary.

## Product rules

- Keep the gateway private. Express Mode chooses an internal load balancer based on private subnet routing; do not move it to public subnets. Private reachability comes from Site-to-Site VPN, a customer TGW/DX attachment, or the customer's own landing-zone networking.
- The admin console is private by design, on a dedicated subnet pair, with its hostname served by the shared internal Express Mode load balancer. It is protected by gateway-enforced admin group membership (`claude-gateway-admins` by default), not by network placement alone. Connectivity security groups/NACLs limit private sources to `onPremCidrs`, but per-console hostname allowlisting is not configured; the shared ALB makes that an L7 concern.
- Preserve per-admin attribution: gateway admin actions must audit as `oidc:<sub>`. The console's unverified JWT decoding is for UI gating only; the gateway is the authorization boundary.
- Model catalog changes are ECS environment updates (`AVAILABLE_MODELS_RAW`) plus a gateway redeploy, not image rebuilds.
- This is a reference/PoC deployment that favors easy setup and teardown. Production caveats belong explicitly in docs rather than being silently ignored.
- **Ephemeral tests leave no billable remnants.** For disposable test deployments, teardown includes the temporary customer-gateway resources, the retained VPN tunnel log group, and the `KeysStack` KMS keys. Capture the key ARNs before `cdk destroy`, then schedule the keys for deletion; they are not billed while pending deletion. Keep the RETAIN behavior for environments whose encrypted data or audit logs must be preserved.
