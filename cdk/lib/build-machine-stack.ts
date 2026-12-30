import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejsLambda from 'aws-cdk-lib/aws-lambda-nodejs';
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
    // as Custom Resource output data. The handler lives in
    // lib/lambda/image-builder.ts so its IAM-propagation retry and
    // deadline handling are unit-tested.
    //
    // PLAN 0.13: both tags are source-addressed and both repositories are
    // immutable. The build skips a tag that already exists in ECR rather
    // than failing on the immutable re-push, and returns each image as
    // `repository@sha256:...`. ECS therefore deploys the exact image the
    // build produced, even if a tag is later deleted or a repository is
    // recreated, and a source change produces a new digest that rolls the
    // Express service.
    const builderFunction = new nodejsLambda.NodejsFunction(this, 'ImageBuilderFunction', {
      runtime: lambda.Runtime.NODEJS_26_X,
      entry: path.join(__dirname, 'lambda', 'image-builder.ts'),
      handler: 'handler',
      // Lambda's maximum. The handler stops waiting 75 seconds before this
      // to collect the build-log tail and terminate the instance, so a
      // slow or blocked build fails with a useful message.
      timeout: cdk.Duration.minutes(15),
      logGroup: builderLogGroup,
      // EC2 and SSM are long-standing APIs, so the runtime's bundled AWS
      // SDK is sufficient (unlike the ECS Express calls in the URL fixers).
    });
    builderFunction.role?.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: [
        'ssm:SendCommand',
        'ssm:GetCommandInvocation',
        'ssm:DescribeInstanceInformation',
      ],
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

    // The custom resource references only the instance profile, not the
    // build role's DefaultPolicy that grants S3 read on the source assets.
    // Without this, CloudFormation can start the build before that policy
    // exists and `aws s3 cp` fails with AccessDenied. Depending on the
    // role construct covers its DefaultPolicy child.
    builder.node.addDependency(buildRole);

    this.gatewayImageUri = builder.getAttString('GatewayImageUri');
    this.adminConsoleImageUri = builder.getAttString('AdminConsoleImageUri');

    new cdk.CfnOutput(this, 'BuildMachineNote', {
      value: 'The gateway and admin console images are built on a temporary Linux x86_64 EC2 instance launched by this stack\'s image-builder custom resource in a private subnet with no public IP -- required because the gateway\'s own Dockerfile downloads an x86_64-only binary. The instance is terminated automatically when the build finishes, including on failure, and any instance left behind is terminated when this stack is deleted. It is unrelated to developer private connectivity (see docs/02-deploy.md).',
    });
    new cdk.CfnOutput(this, 'GatewayImageUri', { value: this.gatewayImageUri });
    new cdk.CfnOutput(this, 'AdminConsoleImageUri', { value: this.adminConsoleImageUri });
  }
}
