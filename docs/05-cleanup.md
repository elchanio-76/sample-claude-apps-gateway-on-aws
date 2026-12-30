# 5. Cleanup

## Tear down the stacks

```bash
cd cdk
npx cdk destroy --all \
  -c oidcIssuer=https://your-org.okta.com \
  -c oidcClientId=0oaXXXXXXXXXXXXXXXXX \
  -c oidcClientSecretArn=<ARN of the pre-created Okta client secret> \
  -c adminOktaGroupName=claude-gateway-admins \
  -c connectivity=s2s-vpn \
  -c customerGatewayIp=<the value used for deploy> \
  -c customerGatewayAsn=65000 \
  -c onPremCidrs=10.20.0.0/16,10.30.0.0/16
```

The context values must match what you deployed with (CDK uses them to re-synthesize the same stacks before destroying them). For `staticRoutes`, `tgw`, or `none`, pass the corresponding mode-specific values from [02-deploy.md](02-deploy.md) instead. Confirm each stack's deletion when prompted.

**Disable Aurora deletion protection before destroying.** PLAN 0.9 sets `deletionProtection: true` on the gateway cluster, so `cdk destroy --all` fails until it is turned off:

```bash
CLUSTER_ID=$(aws rds describe-db-clusters \
  --query 'DBClusters[?DatabaseName==`claude_gateway`].DBClusterIdentifier | [0]' \
  --output text --region <your-region>)
aws rds modify-db-cluster \
  --db-cluster-identifier "$CLUSTER_ID" \
  --no-deletion-protection \
  --region <your-region>
```

This deletes, in reverse dependency order: the optional egress firewall stack (Network Firewall, its policy/rule groups, and the firewall routes), both ECS Express Mode services (and the load balancers, target groups, and security groups Express Mode created for them), the Aurora Serverless v2 cluster (leaving a final DB cluster snapshot because PLAN 0.9 uses `RemovalPolicy.SNAPSHOT`), the connectivity resources (Site-to-Site VPN/TGW attachment and the connectivity NACLs), the generated Secrets Manager secrets, and the VPC (NAT Gateway, subnets, interface/gateway endpoints). If the optional firewall was enabled, pass `-c egressFirewall=true` with the same context so `cdk destroy --all` includes it. Omitting the flag does not delete the firewall stack; it only removes it from the app, and the remaining firewall routes block VPC deletion. To disable the firewall without destroying the rest of the deployment, follow the two-step procedure in [02-deploy.md](02-deploy.md#optional-filter-egress-with-aws-network-firewall).

## What `cdk destroy` does not clean up

- **ECR repositories and their images.** This deployment's two repositories are owned by `ClaudeGatewayBuildMachineStack` with `RemovalPolicy.DESTROY` and `emptyOnDelete`, so `cdk destroy` deletes both repositories and every image in them. Immutable tags (PLAN 0.13) do not block repository deletion; change the removal policy before teardown if images must be retained. The shared CDK bootstrap asset bucket/repository is separate and is not deleted by these stacks.
- **The customer-managed KMS keys.** `ClaudeGatewayKeysStack` uses `RemovalPolicy.RETAIN`, so the `platform`, `audit` and `prompt-data` keys survive `cdk destroy` and remain enabled and billable. That is deliberate for a long-lived environment: the keys are encryption boundaries, and losing one makes every encrypted log, secret and database snapshot unreadable. Only a disposable test deployment should schedule them for deletion; see [Ephemeral test teardown](#ephemeral-test-teardown-required).
- **The Aurora final snapshot.** `ClaudeGatewayDatabaseStack` uses `RemovalPolicy.SNAPSHOT`, so deleting the cluster creates a final snapshot encrypted with the `platform` key. Keep it for a long-lived environment; delete it for an ephemeral test deployment. The cluster also has `deletionProtection: true`, which must be disabled before `cdk destroy` can succeed.
- **CloudWatch Logs data.** The gateway, admin-console, Lambda, Site-to-Site VPN tunnel and optional Network Firewall log groups use a retained removal policy and remain after teardown so the audit record is not lost; delete them explicitly for an ephemeral test deployment, or if your retention policy allows. The RDS-created PostgreSQL export log group under `/aws/rds/cluster/` also remains; delete it explicitly for an ephemeral test deployment. Retained removal still deletes a stable-named group if the initial stack creation rolls back, so a failed first deploy does not block a retry.
- **The pre-created Okta client secret.** `ClaudeGatewaySecretsStack` imports the secret by ARN (`oidcClientSecretArn`) and does not own it, so `cdk destroy` leaves it in Secrets Manager. Delete it yourself if you no longer need it, and remove any customer-managed KMS grant you added for the gateway execution role. The stack-generated JWT, admin write-key, and console session secrets are deleted with the stack.
- **Your Okta application and group.** These are outside AWS and untouched by `cdk destroy`. Delete the Okta app registration and admin group yourself if you no longer need them.

## Ephemeral test teardown (required)

For a temporary validation deployment, `cdk destroy --all` is only the first step. Teardown is not complete until the temporary customer-gateway resources, retained gateway/console/Lambda/VPN/firewall log groups, Aurora final snapshot and PostgreSQL export log group are deleted, the retained KMS keys are scheduled for deletion, and the OIDC client secret created for the test is deleted. Do **not** use this section for an environment whose encrypted data or audit logs must remain readable.

1. **Before destroying the stacks, capture the three KMS key ARNs created by this deployment.** Use the same terminal for the later steps so these values are available. If you are using a temporary AWS profile or shell environment, reload it before continuing.

   ```bash
   aws cloudformation describe-stacks \
     --stack-name ClaudeGatewayKeysStack \
     --query 'Stacks[0].Outputs[?contains(OutputKey,`KeyArn`)].[OutputKey,OutputValue]' \
     --output json --region <your-region> \
     > /tmp/claude-gateway-test-keys.json
   cat /tmp/claude-gateway-test-keys.json
   ```

   The file contains the `platform`, `audit`, and `prompt-data` ARNs for this deployment only. Do not substitute a broad `kms list-keys` result, which can include keys belonging to other deployments.

   Also capture the Aurora cluster identifier for the final-snapshot and log-group cleanup:

   ```bash
   CLUSTER_ID=$(aws rds describe-db-clusters \
     --query 'DBClusters[?DatabaseName==`claude_gateway`].DBClusterIdentifier | [0]' \
     --output text --region <your-region>)
   echo "$CLUSTER_ID"
   ```

2. **Disable Aurora deletion protection** so `cdk destroy` can delete the database stack:

   ```bash
   aws rds modify-db-cluster \
     --db-cluster-identifier "$CLUSTER_ID" \
     --no-deletion-protection \
     --region <your-region>
   ```

3. **Run `cdk destroy --all`** using the deployment's exact context values, as shown above.

4. **Delete the retained log groups.** This covers the gateway, admin console, every Lambda log group under `/claude-gateway/lambda/`, the Site-to-Site VPN tunnel log group when `connectivity=s2s-vpn` was used, and the Network Firewall log group when `egressFirewall=true` was used. Also delete the RDS-created PostgreSQL export log group:

   ```bash
   for prefix in /claude-gateway /aws/vendedlogs/claude-gateway; do
     aws logs describe-log-groups \
       --log-group-name-prefix "$prefix" \
       --query 'logGroups[].logGroupName' --output text \
       --region <your-region> \
       | tr '\t' '\n' | while read -r log_group; do
           [ -z "$log_group" ] && continue
           aws logs delete-log-group \
             --log-group-name "$log_group" \
             --region <your-region>
         done
   done
   aws logs delete-log-group \
     --log-group-name "/aws/rds/cluster/$CLUSTER_ID/postgresql" \
     --region <your-region>
   ```

   Ignore `ResourceNotFoundException` for log groups that this deployment did not create.

5. **Delete the Aurora final snapshot.** `RemovalPolicy.SNAPSHOT` created it during `cdk destroy`:

   ```bash
   aws rds describe-db-cluster-snapshots \
     --snapshot-type manual \
     --query "DBClusterSnapshots[?DBClusterIdentifier=='$CLUSTER_ID'].DBClusterSnapshotIdentifier" \
     --output text --region <your-region> \
     | tr '\t' '\n' | while read -r snapshot_id; do
         [ -z "$snapshot_id" ] && continue
         aws rds delete-db-cluster-snapshot \
           --db-cluster-snapshot-identifier "$snapshot_id" \
           --region <your-region>
       done
   ```

6. **Schedule the captured keys for deletion.** Seven days is the minimum pending window. AWS KMS does not charge for customer-managed keys that are scheduled for deletion; cancelling deletion during the waiting period restores charges as though the key had never been scheduled. See [AWS KMS pricing](https://aws.amazon.com/kms/pricing/).

   ```bash
   jq -r '.[][1]' /tmp/claude-gateway-test-keys.json \
     | while read -r key_arn; do
         aws kms schedule-key-deletion \
           --key-id "$key_arn" \
           --pending-window-in-days 7 \
           --region <your-region>
       done
   rm -f /tmp/claude-gateway-test-keys.json
   ```

7. **Terminate any leftover image-builder instance.** The builder Lambda tags its instances `claude-gateway-build-machine=ClaudeGatewayBuildMachineStack`; an interrupted build can leave one running. `aws ec2 describe-instances --filters Name=tag:claude-gateway-build-machine,Values=ClaudeGatewayBuildMachineStack Name=instance-state-name,Values=pending,running,stopping,stopped` must return nothing.

8. **Delete every temporary customer-gateway fixture** used for VPN testing: the EC2 instance, Elastic IP, security group, SSH key pair, test VPC/subnets/route tables/internet gateway, and the local private-key file. These resources are not part of the CDK stacks and are not removed by `cdk destroy`. Also remove any temporary downloaded VPN configuration or generated key material from your workstation.

## Verify nothing is left running

```bash
aws cloudformation list-stacks --region <your-region> \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE DELETE_FAILED \
  --query "StackSummaries[?starts_with(StackName,'ClaudeGateway')].{Name:StackName,Status:StackStatus}"
```

An empty result confirms all eight default stacks are gone (nine when the optional egress firewall was enabled). If any show `DELETE_FAILED`, check the stack's events in the CloudFormation console for the specific resource that failed to delete (most commonly: a security group still referenced by another resource, or a non-empty S3 bucket if you've customized this template to add one) and retry `cdk destroy` after resolving it.

For an ephemeral test deployment, also verify that:

- `aws logs describe-log-groups --log-group-name-prefix /claude-gateway` and the same command with `--log-group-name-prefix /aws/vendedlogs/claude-gateway` return no test log groups, and no `/aws/rds/cluster/` log group remains for the test cluster.
- `aws rds describe-db-cluster-snapshots --snapshot-type manual --query "DBClusterSnapshots[?DBClusterIdentifier=='$CLUSTER_ID']"` returns no snapshots.
- The captured KMS keys report `PendingDeletion` from `aws kms describe-key`.
- No temporary customer-gateway instance, EIP, VPC, security group, or key pair remains.

## Upgrading from the old Client VPN

Releases before PLAN 0.6 created `ClaudeGatewayVpnStack`. It is no longer part of the CDK app, so `cdk deploy --all` will not delete it for you. After the new private connectivity is verified, delete the old stack directly:

```bash
aws cloudformation delete-stack --stack-name ClaudeGatewayVpnStack --region <your-region>
aws cloudformation wait stack-delete-complete --stack-name ClaudeGatewayVpnStack --region <your-region>
```

The old custom resource deletes the imported ACM certificates with the stack. Verify that no `AWS::EC2::ClientVpnEndpoint` or imported VPN certificate remains:

```bash
aws ec2 describe-client-vpn-endpoints --region <your-region>
aws acm list-certificates --region <your-region>
```
