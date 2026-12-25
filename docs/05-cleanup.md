# 5. Cleanup

## Tear down the stacks

```bash
cd cdk
npx cdk destroy --all \
  -c oidcIssuer=https://your-org.okta.com \
  -c oidcClientId=0oaXXXXXXXXXXXXXXXXX \
  -c oidcClientSecret="<your Okta app's client secret>" \
  -c adminOktaGroupName=claude-gateway-admins \
  -c connectivity=s2s-vpn \
  -c customerGatewayIp=<the value used for deploy> \
  -c customerGatewayAsn=65000 \
  -c onPremCidrs=10.20.0.0/16,10.30.0.0/16
```

The context values must match what you deployed with (CDK uses them to re-synthesize the same stacks before destroying them). For `staticRoutes`, `tgw`, or `none`, pass the corresponding mode-specific values from [02-deploy.md](02-deploy.md) instead. Confirm each stack's deletion when prompted.

This deletes, in reverse dependency order: both ECS Express Mode services (and the load balancers, target groups, and security groups Express Mode created for them), the Aurora Serverless v2 cluster, the connectivity resources (Site-to-Site VPN/TGW attachment and the connectivity NACLs), the generated Secrets Manager secrets, and the VPC (NAT Gateway, subnets, interface/gateway endpoints).

## What `cdk destroy` does not clean up

- **ECR repositories and their images.** `DockerImageAsset` creates a shared CDK bootstrap ECR repository (`cdk-hnb659fds-container-assets-<account>-<region>`) that isn't tied to these stacks' lifecycle — it may be used by other CDK apps in the same account/region too. It is not deleted by `cdk destroy`. If you want to remove the images from this deployment, either delete the specific image tags manually or leave it — a [lifecycle policy](https://docs.aws.amazon.com/AmazonECR/latest/userguide/LifecyclePolicies.html) to expire untagged/old images automatically is a reasonable alternative to manual cleanup if you deploy this repeatedly.
- **The customer-managed KMS keys.** `ClaudeGatewayKeysStack` uses `RemovalPolicy.RETAIN`, so the `platform`, `audit` and `prompt-data` keys survive `cdk destroy` and remain enabled and billable. That is deliberate for a long-lived environment: the keys are encryption boundaries, and losing one makes every encrypted log, secret and database snapshot unreadable. Only a disposable test deployment should schedule them for deletion; see [Ephemeral test teardown](#ephemeral-test-teardown-required).
- **CloudWatch Logs data.** The gateway and admin-console log groups are deleted with their stacks (they currently use `RemovalPolicy.DESTROY`). The Site-to-Site VPN tunnel log group uses `RemovalPolicy.RETAIN` and remains after teardown so the audit record is not lost; delete it explicitly for an ephemeral test deployment, or if your retention policy allows.
- **Your Okta application and group.** These are outside AWS and untouched by `cdk destroy`. Delete the Okta app registration and admin group yourself if you no longer need them.

## Ephemeral test teardown (required)

For a temporary validation deployment, `cdk destroy --all` is only the first step. Teardown is not complete until the temporary customer-gateway resources and retained VPN log group are deleted, and the retained KMS keys are scheduled for deletion. Do **not** use this section for an environment whose encrypted data or audit logs must remain readable.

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

2. **Run `cdk destroy --all`** using the deployment's exact context values, as shown above.

3. **Delete the retained Site-to-Site VPN tunnel log group**, if this deployment used `connectivity=s2s-vpn`:

   ```bash
   aws logs delete-log-group \
     --log-group-name /aws/vendedlogs/claude-gateway/site-to-site-vpn \
     --region <your-region>
   ```

4. **Schedule the captured keys for deletion.** Seven days is the minimum pending window. AWS KMS does not charge for customer-managed keys that are scheduled for deletion; cancelling deletion during the waiting period restores charges as though the key had never been scheduled. See [AWS KMS pricing](https://aws.amazon.com/kms/pricing/).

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

5. **Delete every temporary customer-gateway fixture** used for VPN testing: the EC2 instance, Elastic IP, security group, SSH key pair, test VPC/subnets/route tables/internet gateway, and the local private-key file. These resources are not part of the CDK stacks and are not removed by `cdk destroy`. Also remove any temporary downloaded VPN configuration or generated key material from your workstation.

## Verify nothing is left running

```bash
aws cloudformation list-stacks --region <your-region> \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE DELETE_FAILED \
  --query "StackSummaries[?starts_with(StackName,'ClaudeGateway')].{Name:StackName,Status:StackStatus}"
```

An empty result confirms all eight current stacks are gone. If any show `DELETE_FAILED`, check the stack's events in the CloudFormation console for the specific resource that failed to delete (most commonly: a security group still referenced by another resource, or a non-empty S3 bucket if you've customized this template to add one) and retry `cdk destroy` after resolving it.

For an ephemeral test deployment, also verify that:

- `aws logs describe-log-groups --log-group-name-prefix /aws/vendedlogs/claude-gateway` returns no test log groups.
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
