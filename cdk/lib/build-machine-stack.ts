import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as customResources from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import * as path from 'path';
import { LAMBDA_LOG_GROUP_NAMES } from './log-group-names';

export interface BuildMachineStackProps extends cdk.StackProps {
  readonly vpc: ec2.Vpc;
  /**
   * Dedicated build subnet pair. Keeping the temporary builder out of the
   * gateway's subnets lets the optional egress firewall allow the Claude
   * release site for the build machine only (PLAN 0.8).
   */
  readonly buildSubnets: ec2.ISubnet[];
  // PLAN 0.12: customer-managed key for the image-builder Lambda log
  // groups.
  readonly auditKey: kms.IKey;
}

/**
 * A temporary Linux x86_64 EC2 instance that builds and pushes both
 * container images (the gateway and the admin console), then is terminated
 * as soon as the build completes.
 *
 * WHY THIS EXISTS, rather than building locally via `DockerImageAsset`
 * (an earlier draft of this stack): the gateway's own Dockerfile hardcodes
 * `PLATFORM="linux-x64"` when downloading the `claude` binary, so the
 * resulting image is only correct when built ON an x86_64 Linux host.
 * Building directly on an Apple Silicon (arm64) Mac -- with no explicit
 * platform override -- produces an internally inconsistent image (arm64
 * image metadata containing an x86_64 binary and shell scripts) that
 * Fargate cannot execute at all. Confirmed the hard way during this
 * repo's own fresh-deploy test: every gateway task crashed immediately
 * with "exec /entrypoint.sh: exec format error" in CloudWatch Logs, which
 * is the kernel refusing to exec a binary built for the wrong CPU
 * architecture -- not an application bug.
 *
 * This mirrors the ORIGINAL manual predecessor to this repo, which used a
 * dedicated Amazon Linux 2023 x86_64 EC2 build machine (SSM-only access,
 * no SSH key pair, no inbound network access at all) for exactly this
 * reason, rather than relying on QEMU cross-architecture emulation (slower,
 * and was a contributing source of "is this hung or just slow" confusion
 * earlier in this project). This build machine is UNRELATED to the
 * Site-to-Site VPN or Transit Gateway that supplies developer connectivity
 * to the private gateway -- those are two independent pieces of
 * infrastructure in the manual predecessor this repo is based on, so this
 * build machine has no reason to stay running after the images are built.
 *
 * The instance is deliberately NOT a long-lived CloudFormation resource.
 * An earlier version kept an `AWS::EC2::Instance` for the life of the
 * stack, which left a billable instance running after every build (G17).
 * The image-builder Lambda now launches one instance per build with
 * `RunInstances`, terminates it in a `finally` block, and terminates any
 * tagged instance left behind when the stack is deleted. A scheduled
 * shutdown inside the build command is the backstop for a Lambda timeout,
 * which cannot run the `finally` block. See docs/02-deploy.md.
 */
export class BuildMachineStack extends cdk.Stack {
  public readonly gatewayImageUri: string;
  public readonly adminConsoleImageUri: string;

  constructor(scope: Construct, id: string, props: BuildMachineStackProps) {
    super(scope, id, props);

    // Both source directories are zipped and uploaded to the CDK bootstrap
    // asset bucket, then pulled down onto the build instance via
    // `aws s3 cp` -- there's no SSH key pair on this instance, so this (and
    // SSM send-command below) are the only two ways anything reaches it.
    const gatewaySource = new s3assets.Asset(this, 'GatewaySource', {
      path: path.join(__dirname, '..', '..', 'gateway'),
    });
    const adminConsoleSource = new s3assets.Asset(this, 'AdminConsoleSource', {
      path: path.join(__dirname, '..', '..', 'admin-console'),
    });

    // PLAN 0.13: both repositories scan on push and use immutable tags.
    // Immutability is what makes a digest reference meaningful: a tag can
    // never be repointed at different image content after a task has been
    // deployed from it. The build therefore uses source-addressed tags
    // and must skip a tag that already exists instead of pushing twice.
    const gatewayRepo = new ecr.Repository(this, 'GatewayRepository', {
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
    const adminConsoleRepo = new ecr.Repository(this, 'AdminConsoleRepository', {
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });

    // Same access pattern as the manual predecessor: SSM-only, no SSH key,
    // no inbound rules at all -- the security group below has no ingress.
    const buildRole = new iam.Role(this, 'BuildMachineRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Temporary role for the EC2 build machine to fetch the claude binary, read source assets from S3, and push images to ECR',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonEC2ContainerRegistryPowerUser'),
      ],
    });
    gatewaySource.grantRead(buildRole);
    adminConsoleSource.grantRead(buildRole);

    const buildSecurityGroup = new ec2.SecurityGroup(this, 'BuildMachineSecurityGroup', {
      vpc: props.vpc,
      description: 'SG for the temporary build machine: no inbound rules at all, SSM-only access',
      allowAllOutbound: true,
    });

    // Amazon Linux 2023, x86_64 -- looked up dynamically via the same SSM
    // public parameter the manual predecessor used
    // (/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64),
    // so this stays current rather than pinning a specific, eventually
    // stale AMI ID. The resolved AMI ID is passed to the builder Lambda,
    // which launches the instance at build time.
    const machineImage = ec2.MachineImage.fromSsmParameter(
      '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64',
      { os: ec2.OperatingSystemType.LINUX }
    );
    const amiId = machineImage.getImage(this).imageId;

    // The instance is launched by the Lambda below, so the role is attached
    // through an instance profile rather than through an ec2.Instance.
    const instanceProfile = new iam.CfnInstanceProfile(this, 'BuildMachineInstanceProfile', {
      roles: [buildRole.roleName],
    });

    // One subnet is enough: the instance only needs egress to fetch the
    // release binary, source assets, and AWS APIs. It has no public IP and
    // no inbound security-group rules. The dedicated build subnet keeps it
    // separate from the gateway tasks for egress filtering (PLAN 0.8).
    const buildSubnet = props.buildSubnets[0];

    // Lambda's auto-created log groups have infinite retention and no KMS
    // key. Give the image builder and its provider framework explicit
    // groups with 90-day retention and the audit key (PLAN 0.12).
    const builderLogGroup = new logs.LogGroup(this, 'ImageBuilderLogGroup', {
      logGroupName: LAMBDA_LOG_GROUP_NAMES.imageBuilder,
      encryptionKey: props.auditKey,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });
    const builderProviderLogGroup = new logs.LogGroup(
      this,
      'ImageBuilderProviderLogGroup',
      {
        logGroupName: LAMBDA_LOG_GROUP_NAMES.imageBuilderProvider,
        encryptionKey: props.auditKey,
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      },
    );

    // Custom Resource: launches the temporary instance, waits for it to
    // register with SSM, then runs the actual build/push via
    // ssm:SendCommand (not SSH -- there is no key pair on this instance),
    // polling until the command finishes. The instance is terminated in a
    // finally block on both success and failure. Both image URIs come back
    // as Custom Resource output data.
    //
    // PLAN 0.13: both tags are source-addressed and both repositories are
    // immutable. The build skips a tag that already exists in ECR rather
    // than failing on the immutable re-push, and returns each image as
    // `repository@sha256:...`. ECS therefore deploys the exact image the
    // build produced, even if a tag is later deleted or a repository is
    // recreated, and a source change produces a new digest that rolls the
    // Express service.
    const builderFunction = new lambda.Function(this, 'ImageBuilderFunction', {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: 'index.handler',
      timeout: cdk.Duration.minutes(14),
      logGroup: builderLogGroup,
      code: lambda.Code.fromInline(`
        const {
          EC2Client, RunInstancesCommand, TerminateInstancesCommand,
          DescribeInstancesCommand,
        } = require('@aws-sdk/client-ec2');
        const { SSMClient, SendCommandCommand, GetCommandInvocationCommand } = require('@aws-sdk/client-ssm');
        const ec2 = new EC2Client({});
        const ssm = new SSMClient({});

        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const BUILD_MACHINE_TAG = 'claude-gateway-build-machine';
        const ACTIVE_STATES = ['pending', 'running', 'stopping', 'stopped', 'shutting-down'];

        async function terminateTaggedInstances(stackName) {
          const resp = await ec2.send(new DescribeInstancesCommand({
            Filters: [
              { Name: \`tag:\${BUILD_MACHINE_TAG}\`, Values: [stackName] },
              { Name: 'instance-state-name', Values: ACTIVE_STATES },
            ],
          }));
          const instanceIds = [];
          for (const reservation of resp.Reservations || []) {
            for (const instance of reservation.Instances || []) {
              instanceIds.push(instance.InstanceId);
            }
          }
          if (instanceIds.length > 0) {
            await ec2.send(new TerminateInstancesCommand({ InstanceIds: instanceIds }));
          }
          return instanceIds;
        }

        async function launchInstance({ amiId, subnetId, securityGroupId, instanceProfileArn, stackName }) {
          const resp = await ec2.send(new RunInstancesCommand({
            ImageId: amiId,
            InstanceType: 't3.small',
            MinCount: 1,
            MaxCount: 1,
            NetworkInterfaces: [{
              DeviceIndex: 0,
              SubnetId: subnetId,
              Groups: [securityGroupId],
              AssociatePublicIpAddress: false,
            }],
            IamInstanceProfile: { Arn: instanceProfileArn },
            MetadataOptions: {
              HttpTokens: 'required',
              HttpEndpoint: 'enabled',
            },
            // The shutdown backstop in the build command terminates rather
            // than stops the instance.
            InstanceInitiatedShutdownBehavior: 'terminate',
            TagSpecifications: [{
              ResourceType: 'instance',
              Tags: [
                { Key: BUILD_MACHINE_TAG, Value: stackName },
                { Key: 'Name', Value: \`\${stackName}-image-builder\` },
              ],
            }],
          }));
          const instanceId = resp.Instances && resp.Instances[0] && resp.Instances[0].InstanceId;
          if (!instanceId) {
            throw new Error('RunInstances returned no instance ID');
          }
          return instanceId;
        }

        async function waitForSsm(instanceId, maxAttempts = 30) {
          for (let i = 0; i < maxAttempts; i++) {
            try {
              await ssm.send(new SendCommandCommand({
                InstanceIds: [instanceId],
                DocumentName: 'AWS-RunShellScript',
                Parameters: { commands: ['echo ready'] },
              }));
              return;
            } catch (e) {
              await sleep(10000);
            }
          }
          throw new Error('Instance never registered with SSM in time');
        }

        async function runCommand(instanceId, commands, timeoutSeconds = 780) {
          const send = await ssm.send(new SendCommandCommand({
            InstanceIds: [instanceId],
            DocumentName: 'AWS-RunShellScript',
            Parameters: { commands },
            TimeoutSeconds: timeoutSeconds,
          }));
          const commandId = send.Command.CommandId;

          const deadline = Date.now() + timeoutSeconds * 1000;
          while (Date.now() < deadline) {
            await sleep(10000);
            let invocation;
            try {
              invocation = await ssm.send(new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: instanceId }));
            } catch (e) {
              continue; // not registered yet
            }
            if (invocation.Status === 'Success') {
              return invocation.StandardOutputContent || '';
            }
            if (['Failed', 'Cancelled', 'TimedOut'].includes(invocation.Status)) {
              // CloudFormation Custom Resource responses have a hard size
              // limit (well under a typical docker-build log), so the raw
              // SSM output can't be thrown verbatim here -- doing so
              // previously surfaced as an opaque "Response object is too
              // long" error that hid the actual failure entirely. Truncate
              // to the last part of the output, which is where the actual
              // failing command's error normally appears.
              const raw = invocation.StandardErrorContent || invocation.StandardOutputContent || '';
              const truncated = raw.length > 1000 ? '...(truncated)...\\n' + raw.slice(-1000) : raw;
              throw new Error(\`Command failed (\${invocation.Status}): \${truncated}\`);
            }
          }
          throw new Error('Command timed out waiting for completion');
        }

        exports.handler = async (event) => {
          const {
            stackName, amiId, subnetId, securityGroupId, instanceProfileArn,
            region, accountId,
            gatewaySourceBucket, gatewaySourceKey,
            adminConsoleSourceBucket, adminConsoleSourceKey,
            gatewayRepoUri, adminConsoleRepoUri,
            gatewayRepoName, adminConsoleRepoName,
            gatewayImageTag, adminConsoleImageTag,
          } = event.ResourceProperties;

          // The instance is not a CloudFormation resource, so stack
          // deletion cannot remove it. Clean up anything a failed or
          // interrupted build left behind before returning.
          if (event.RequestType === 'Delete') {
            await terminateTaggedInstances(stackName);
            return { PhysicalResourceId: event.PhysicalResourceId };
          }

          const instanceId = await launchInstance({
            amiId, subnetId, securityGroupId, instanceProfileArn, stackName,
          });

          try {
            await waitForSsm(instanceId);

            const ecrHost = \`\${accountId}.dkr.ecr.\${region}.amazonaws.com\`;
            const gatewayTag = \`\${gatewayRepoUri}:\${gatewayImageTag}\`;
            const consoleTag = \`\${adminConsoleRepoUri}:\${adminConsoleImageTag}\`;

            // ECR tags are immutable (PLAN 0.13). Resolve an existing
            // source-addressed tag first so a redeploy with unchanged
            // sources skips the build/push instead of failing on the
            // immutable re-push. When the source changed, the tag is new,
            // the lookup returns nothing, and the image is built and
            // pushed before the same lookup resolves its digest.
            const digestCommand = (repositoryName, imageTag) =>
              'aws ecr describe-images --region ' + region +
              ' --repository-name ' + repositoryName +
              ' --image-ids imageTag=' + imageTag +
              " --query 'imageDetails[0].imageDigest' --output text 2>/dev/null || true";

            const output = await runCommand(instanceId, [
              'set -euxo pipefail',
              // Backstop for a Lambda timeout: if this function is killed
              // before its finally block can terminate the instance, the
              // instance shuts itself down and (because of
              // InstanceInitiatedShutdownBehavior) terminates 20 minutes
              // after this command runs. That is longer than the 13-minute
              // SSM command timeout, so a normal build always finishes
              // first; the Lambda's finally block terminates it sooner.
              'sudo shutdown -h +20',
              // Install Docker here, inside the SSM command itself, rather
              // than relying on the instance's UserData script having
              // already finished by the time this runs. An earlier draft
              // installed Docker only via UserData and just waited for SSM
              // registration before sending the build command -- but the
              // SSM agent registers with the SSM service well before
              // cloud-init finishes running UserData, so the build command
              // raced ahead of the Docker install and failed with
              // "docker: command not found" on every attempt. Making this
              // idempotent (dnf install is a no-op if already installed)
              // means it's correct whether UserData has finished or not.
              'sudo dnf install -y docker unzip',
              'sudo systemctl enable --now docker',
              'sudo usermod -aG docker ec2-user',
              'mkdir -p /home/ec2-user/build/gateway /home/ec2-user/build/admin-console',
              \`aws s3 cp s3://\${gatewaySourceBucket}/\${gatewaySourceKey} /home/ec2-user/build/gateway.zip\`,
              \`aws s3 cp s3://\${adminConsoleSourceBucket}/\${adminConsoleSourceKey} /home/ec2-user/build/admin-console.zip\`,
              'cd /home/ec2-user/build/gateway && unzip -o ../gateway.zip',
              'cd /home/ec2-user/build/admin-console && unzip -o ../admin-console.zip',
              \`aws ecr get-login-password --region \${region} | sudo docker login --username AWS --password-stdin \${ecrHost}\`,
              // Keep docker build/push output in files. SSM returns only
              // the first 24,000 characters of stdout, so a verbose build
              // would otherwise truncate the digest markers printed at
              // the end. On failure, print the tail before exiting.
              \`gateway_digest=$(\${digestCommand(gatewayRepoName, gatewayImageTag)})\`,
              'if [ -z "$gateway_digest" ] || [ "$gateway_digest" = "None" ]; then',
              \`  if ! sudo docker build -t \${gatewayTag} /home/ec2-user/build/gateway > /tmp/gateway-build.log 2>&1; then\`,
              '    tail -n 50 /tmp/gateway-build.log',
              '    exit 1',
              '  fi',
              \`  if ! sudo docker push \${gatewayTag} > /tmp/gateway-push.log 2>&1; then\`,
              '    tail -n 50 /tmp/gateway-push.log',
              '    exit 1',
              '  fi',
              \`  gateway_digest=$(\${digestCommand(gatewayRepoName, gatewayImageTag)})\`,
              'fi',
              'if [ -z "$gateway_digest" ] || [ "$gateway_digest" = "None" ]; then',
              '  echo "Failed to resolve gateway image digest" >&2',
              '  exit 1',
              'fi',
              \`console_digest=$(\${digestCommand(adminConsoleRepoName, adminConsoleImageTag)})\`,
              'if [ -z "$console_digest" ] || [ "$console_digest" = "None" ]; then',
              \`  if ! sudo docker build -t \${consoleTag} /home/ec2-user/build/admin-console > /tmp/console-build.log 2>&1; then\`,
              '    tail -n 50 /tmp/console-build.log',
              '    exit 1',
              '  fi',
              \`  if ! sudo docker push \${consoleTag} > /tmp/console-push.log 2>&1; then\`,
              '    tail -n 50 /tmp/console-push.log',
              '    exit 1',
              '  fi',
              \`  console_digest=$(\${digestCommand(adminConsoleRepoName, adminConsoleImageTag)})\`,
              'fi',
              'if [ -z "$console_digest" ] || [ "$console_digest" = "None" ]; then',
              '  echo "Failed to resolve console image digest" >&2',
              '  exit 1',
              'fi',
              'set +x',
              'echo "GATEWAY_DIGEST=$gateway_digest"',
              'echo "ADMIN_CONSOLE_DIGEST=$console_digest"',
            ]);

            const gatewayDigest = output.match(/GATEWAY_DIGEST=(sha256:[a-f0-9]{64})/)?.[1];
            const consoleDigest = output.match(/ADMIN_CONSOLE_DIGEST=(sha256:[a-f0-9]{64})/)?.[1];
            if (!gatewayDigest || !consoleDigest) {
              throw new Error(
                'Could not resolve both image digests from the build output. Tail: ' +
                output.slice(-1000),
              );
            }

            return {
              PhysicalResourceId: \`image-builder-\${stackName}\`,
              Data: {
                GatewayImageUri: \`\${gatewayRepoUri}@\${gatewayDigest}\`,
                AdminConsoleImageUri: \`\${adminConsoleRepoUri}@\${consoleDigest}\`,
              },
            };
          } finally {
            // A termination failure must not turn a successful image push
            // into a failed deployment. The 20-minute shutdown backstop
            // and the Delete handler still remove the instance.
            try {
              await ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }));
            } catch (e) {
              // Intentionally ignore: see the backstop comment above.
            }
          }
        };
      `),
    });
    builderFunction.role?.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['ssm:SendCommand', 'ssm:GetCommandInvocation'],
      resources: ['*'],
    }));
    // The builder launches and terminates its own instance. RunInstances
    // needs broad resource coverage because the instance, ENI, volume,
    // subnet, security group, and AMI are all separate resource types.
    builderFunction.role?.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: [
        'ec2:RunInstances',
        'ec2:CreateTags',
        'ec2:DescribeInstances',
        'ec2:TerminateInstances',
      ],
      resources: ['*'],
    }));
    builderFunction.role?.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['iam:PassRole'],
      resources: [buildRole.roleArn],
      conditions: {
        StringEquals: { 'iam:PassedToService': 'ec2.amazonaws.com' },
      },
    }));

    const builderProvider = new customResources.Provider(this, 'ImageBuilderProvider', {
      onEventHandler: builderFunction,
      logGroup: builderProviderLogGroup,
    });

    const builder = new cdk.CustomResource(this, 'ImageBuilder', {
      serviceToken: builderProvider.serviceToken,
      properties: {
        stackName: cdk.Aws.STACK_NAME,
        amiId,
        subnetId: buildSubnet.subnetId,
        securityGroupId: buildSecurityGroup.securityGroupId,
        instanceProfileArn: instanceProfile.attrArn,
        region: cdk.Aws.REGION,
        accountId: cdk.Aws.ACCOUNT_ID,
        gatewaySourceBucket: gatewaySource.s3BucketName,
        gatewaySourceKey: gatewaySource.s3ObjectKey,
        adminConsoleSourceBucket: adminConsoleSource.s3BucketName,
        adminConsoleSourceKey: adminConsoleSource.s3ObjectKey,
        gatewayRepoUri: gatewayRepo.repositoryUri,
        adminConsoleRepoUri: adminConsoleRepo.repositoryUri,
        gatewayRepoName: gatewayRepo.repositoryName,
        adminConsoleRepoName: adminConsoleRepo.repositoryName,
        gatewayImageTag: `gateway-${gatewaySource.assetHash}`,
        adminConsoleImageTag: `console-${adminConsoleSource.assetHash}`,
      },
    });

    this.gatewayImageUri = builder.getAttString('GatewayImageUri');
    this.adminConsoleImageUri = builder.getAttString('AdminConsoleImageUri');

    new cdk.CfnOutput(this, 'BuildMachineNote', {
      value: 'The gateway and admin console images are built on a temporary Linux x86_64 EC2 instance launched by this stack\'s image-builder custom resource in a private subnet with no public IP -- required because the gateway\'s own Dockerfile downloads an x86_64-only binary. The instance is terminated automatically when the build finishes, including on failure, and any instance left behind is terminated when this stack is deleted. It is unrelated to developer private connectivity (see docs/02-deploy.md).',
    });
    new cdk.CfnOutput(this, 'GatewayImageUri', { value: this.gatewayImageUri });
    new cdk.CfnOutput(this, 'AdminConsoleImageUri', { value: this.adminConsoleImageUri });
  }
}
