import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejsLambda from 'aws-cdk-lib/aws-lambda-nodejs';
import * as customResources from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import * as path from 'path';
import { GatewaySecrets } from './secrets-stack';
import {
  GATEWAY_LOG_GROUP_NAME,
  LAMBDA_LOG_GROUP_NAMES,
} from './log-group-names';

// Express Mode's load balancer probes this path on every task. /readyz is
// store-aware, so a task that cannot reach PostgreSQL is removed from
// service instead of accepting requests it cannot serve.
export const GATEWAY_HEALTH_CHECK_PATH = '/readyz';

export interface GatewayScalingProfile {
  readonly minTaskCount: number;
  readonly maxTaskCount: number;
  readonly autoScalingMetric: 'AVERAGE_CPU';
  readonly autoScalingTargetValue: number;
}

// Default reference/dev profile: one task at rest, with one burst task
// available when average CPU exceeds the target. Keeps the always-on
// gateway cost to a single task.
export const GATEWAY_DEFAULT_SCALING: GatewayScalingProfile = {
  minTaskCount: 1,
  maxTaskCount: 2,
  autoScalingMetric: 'AVERAGE_CPU',
  autoScalingTargetValue: 60,
};

// Opt-in profile for the 250-300 user target. Two tasks at rest are spread
// by ECS across the two gateway private subnets (one per AZ), and the
// service can burst to four during peak load.
export const GATEWAY_HA_SCALING: GatewayScalingProfile = {
  minTaskCount: 2,
  maxTaskCount: 4,
  autoScalingMetric: 'AVERAGE_CPU',
  autoScalingTargetValue: 60,
};

export interface GatewayStackProps extends cdk.StackProps {
  readonly vpc: ec2.Vpc;
  readonly gatewayTaskSecurityGroup: ec2.SecurityGroup;
  readonly privateSubnets: ec2.ISubnet[];
  readonly oidcIssuer: string;
  readonly oidcClientId: string;
  readonly adminOktaGroupName: string;
  readonly secrets: GatewaySecrets;
  // PLAN 0.12: customer-managed key for the gateway audit log group and
  // the URL-fixer Lambda log groups.
  readonly auditKey: kms.IKey;
  // Built by BuildMachineStack on a real Linux x86_64 EC2 instance, not
  // locally via DockerImageAsset -- see build-machine-stack.ts for why
  // this is required, not optional, for this particular Dockerfile.
  readonly gatewayImageUri: string;
  // Additional ingress path supplied by ConnectivityStack in s2s-vpn/tgw
  // modes. Omitted in `none` mode.
  readonly additionalSecurityGroups?: ec2.ISecurityGroup[];
  // On-premises sources that must reach the shared internal ALB. Used to
  // add explicit rules to the Express-managed ALB security group.
  readonly onPremCidrs?: string[];
  // Opt-in 250-300 user capacity. Defaults to false so the reference
  // deployment keeps one task at rest and only bursts to a second.
  readonly highAvailability?: boolean;
}

/**
 * The Claude apps gateway itself, deployed as an ECS Express Mode service
 * on private subnets. Express Mode derives public-vs-private ingress from
 * the subnets' own routing, not an explicit flag -- placing this service on
 * subnets with no route to an internet gateway is what makes it provision
 * an INTERNAL Application Load Balancer, satisfying the deployment guide's
 * "deploy on your private network" requirement.
 *
 * Three IAM roles are required (confirmed empirically while building the
 * manual predecessor to this repo -- the blog-post-style deployment guide
 * this repo is based on only documents two, execution and task; Express
 * Mode's `create-express-gateway-service` API additionally requires an
 * INFRASTRUCTURE role, or the call fails outright):
 *   - executionRole: pulls the container image and injects the secrets
 *     listed in primaryContainer.secrets as environment variables.
 *   - taskRole: what the gateway PROCESS itself can call -- here, just
 *     bedrock:InvokeModel(WithResponseStream) on the Claude models.
 *   - infrastructureRole: what ECS Express Mode uses on your behalf to
 *     provision the ALB, target group, security groups, and autoscaling
 *     policy this service needs. Uses the AWS-managed policy
 *     AmazonECSInfrastructureRoleforExpressGatewayServices.
 */
export class GatewayStack extends cdk.Stack {
  public readonly serviceArn: string;
  public readonly endpoint: string;
  public readonly taskRoleArn: string;
  public readonly executionRoleArn: string;
  public readonly taskDefinitionFamily: string;

  constructor(scope: Construct, id: string, props: GatewayStackProps) {
    super(scope, id, props);

    const executionRole = new iam.Role(this, 'GatewayExecutionRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'ECS task execution role for the Claude gateway: pulls the image and injects secrets as environment variables',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
      ],
    });
    props.secrets.jwtSecret.grantRead(executionRole);
    props.secrets.oidcClientSecret.grantRead(executionRole);
    props.secrets.postgresUrl.grantRead(executionRole);
    props.secrets.adminWriteKey.grantRead(executionRole);

    const taskRole = new iam.Role(this, 'GatewayTaskRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: 'What the gateway process itself can call: Bedrock model invocation only',
    });
    const bedrockInvokeActions = [
      'bedrock:InvokeModel',
      'bedrock:InvokeModelWithResponseStream',
    ];
    const euInferenceProfileArn =
      `arn:${cdk.Aws.PARTITION}:bedrock:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:inference-profile/eu.anthropic.*`;
    const euFoundationModelArn =
      `arn:${cdk.Aws.PARTITION}:bedrock:eu-*::foundation-model/anthropic.*`;
    const applicationInferenceProfileArn =
      `arn:${cdk.Aws.PARTITION}:bedrock:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:application-inference-profile/*`;

    // PLAN 0.14 (Q3): EU data residency. The only inference profiles the
    // gateway may invoke are the EU cross-region profiles, and the only
    // foundation models are those in EU regions. The inference-profile
    // ARN is account/region-scoped; the foundation-model ARN uses the
    // eu-* region wildcard because an EU cross-region profile can route
    // to any destination region in the EU geo (see the model cards).
    taskRole.addToPolicy(new iam.PolicyStatement({
      sid: 'BedrockInvokeEuClaudeModels',
      actions: bedrockInvokeActions,
      resources: [euInferenceProfileArn, euFoundationModelArn],
    }));
    // Application inference profiles created for cost allocation,
    // provisioned throughput, or guardrails (docs/06). Scoped to this
    // account and the home region: an application inference profile in
    // another region could route outside the EU, so it is deliberately
    // not covered. Adding a models: entry in gateway.yaml needs no IAM
    // change as long as its profile lives in the home region.
    taskRole.addToPolicy(new iam.PolicyStatement({
      sid: 'BedrockInvokeCustomInferenceProfiles',
      actions: bedrockInvokeActions,
      resources: [applicationInferenceProfileArn, euFoundationModelArn],
    }));

    // Defense in depth for Q3. The Allow statements above are already
    // EU-only, but these explicit Denies stop a later edit that widens an
    // Allow to `inference-profile/*` or `foundation-model/*` from
    // silently re-enabling US, APAC, global, or any other non-EU
    // inference path. Deny always wins over Allow.
    taskRole.addToPolicy(new iam.PolicyStatement({
      sid: 'DenyNonEuInferenceProfiles',
      effect: iam.Effect.DENY,
      actions: bedrockInvokeActions,
      resources: [
        `arn:${cdk.Aws.PARTITION}:bedrock:*:${cdk.Aws.ACCOUNT_ID}:inference-profile/us.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:*:${cdk.Aws.ACCOUNT_ID}:inference-profile/apac.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:*:${cdk.Aws.ACCOUNT_ID}:inference-profile/global.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:*:${cdk.Aws.ACCOUNT_ID}:inference-profile/jp.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:*:${cdk.Aws.ACCOUNT_ID}:inference-profile/au.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:*:${cdk.Aws.ACCOUNT_ID}:inference-profile/in.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:*:${cdk.Aws.ACCOUNT_ID}:inference-profile/us-gov.*`,
      ],
    }));
    // A cross-region profile authorizes each destination foundation-model
    // ARN separately, so non-EU destinations are denied by region family.
    // These are explicit resource patterns rather than a StringNotLike
    // condition on aws:ResourceArn: a negated condition with an absent
    // key evaluates to true, which could turn this into a blanket deny.
    taskRole.addToPolicy(new iam.PolicyStatement({
      sid: 'DenyNonEuFoundationModels',
      effect: iam.Effect.DENY,
      actions: bedrockInvokeActions,
      resources: [
        `arn:${cdk.Aws.PARTITION}:bedrock:us-*::foundation-model/anthropic.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:ap-*::foundation-model/anthropic.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:ca-*::foundation-model/anthropic.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:sa-*::foundation-model/anthropic.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:mx-*::foundation-model/anthropic.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:il-*::foundation-model/anthropic.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:me-*::foundation-model/anthropic.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:af-*::foundation-model/anthropic.*`,
        `arn:${cdk.Aws.PARTITION}:bedrock:us-gov-*::foundation-model/anthropic.*`,
      ],
    }));

    const infrastructureRole = new iam.Role(this, 'GatewayInfrastructureRole', {
      assumedBy: new iam.ServicePrincipal('ecs.amazonaws.com'),
      description: 'Lets ECS Express Mode provision the ALB, target group, security groups, and autoscaling policy for the gateway service',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSInfrastructureRoleforExpressGatewayServices'),
      ],
    });

    const logGroup = new logs.LogGroup(this, 'GatewayLogGroup', {
      // Stable name so the KeysStack audit key policy can scope its
      // CloudWatch Logs grant to this exact log-group ARN (PLAN 0.3), and
      // so Logs Insights queries and alarms do not depend on random
      // CloudFormation suffixes.
      logGroupName: GATEWAY_LOG_GROUP_NAME,
      // This group holds the gateway's audit events, so it gets the
      // audit-retention period and the audit key (PLAN 0.12).
      encryptionKey: props.auditKey,
      retention: logs.RetentionDays.THIRTEEN_MONTHS, // 400 days
      // Retain the audit log on stack deletion or replacement, but delete
      // it if the initial stack creation rolls back so a retry does not
      // collide with this stable name. Same policy as the VPN and
      // firewall audit log groups.
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    // Lambda's auto-created log groups have infinite retention and no KMS
    // key, and CDK cannot change those properties. Give the URL fixer and
    // its provider framework explicit groups with 90-day retention and
    // the audit key (PLAN 0.12).
    const urlFixerLogGroup = new logs.LogGroup(
      this,
      'GatewayUrlFixerLogGroup',
      {
        logGroupName: LAMBDA_LOG_GROUP_NAMES.gatewayUrlFixer,
        encryptionKey: props.auditKey,
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      },
    );
    const urlFixerProviderLogGroup = new logs.LogGroup(
      this,
      'GatewayUrlFixerProviderLogGroup',
      {
        logGroupName: LAMBDA_LOG_GROUP_NAMES.gatewayUrlFixerProvider,
        encryptionKey: props.auditKey,
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      },
    );

    // Express Mode's generated ingress hostname is unpredictable and known
    // only after the service is created -- it bears no relation to
    // serviceName. GATEWAY_PUBLIC_URL is set to a placeholder on creation
    // and corrected to the real value by a second update-express-gateway-
    // service call, made from a Custom Resource immediately after this
    // resource exists (see below) -- avoiding the manual two-pass "deploy,
    // note the URL, patch it in by hand" step the predecessor to this repo
    // required.
    // No fixed serviceName here -- an earlier draft hardcoded "claude-gateway",
    // which collided with a pre-existing ECS Express Mode service of the
    // same name in the same account/region (confirmed the hard way during
    // this repo's own fresh-deploy test, which hit exactly this collision
    // against an unrelated prior manual deployment). Deriving the name from
    // the stack name keeps it unique per deployment without a user-supplied
    // parameter, and ECS Express Mode's task-definition family name is
    // always `default-${serviceName}` (confirmed via
    // `list-task-definition-families` against a real deployment), so this
    // one value drives both the service name and every IAM policy below
    // that needs to reference the resulting task-definition family --
    // no second hardcoded literal to keep in sync.
    const serviceName = `${cdk.Stack.of(this).stackName.toLowerCase()}-gateway`;
    this.taskDefinitionFamily = `default-${serviceName}`;

    const scaling = props.highAvailability
      ? GATEWAY_HA_SCALING
      : GATEWAY_DEFAULT_SCALING;

    const service = new ecs.CfnExpressGatewayService(this, 'GatewayService', {
      serviceName,
      executionRoleArn: executionRole.roleArn,
      taskRoleArn: taskRole.roleArn,
      infrastructureRoleArn: infrastructureRole.roleArn,
      cpu: '1024',
      memory: '2048',
      // Store-aware readiness, not just process liveness. This means a
      // database outage also affects task health; the trade-off and the
      // failover verification steps are documented in docs/03-verify.md.
      healthCheckPath: GATEWAY_HEALTH_CHECK_PATH,
      networkConfiguration: {
        subnets: props.privateSubnets.map((s) => s.subnetId),
        securityGroups: [
          props.gatewayTaskSecurityGroup.securityGroupId,
          ...(props.additionalSecurityGroups ?? []).map(
            (securityGroup) => securityGroup.securityGroupId,
          ),
        ],
      },
      scalingTarget: scaling,
      primaryContainer: {
        image: props.gatewayImageUri,
        containerPort: 8080,
        awsLogsConfiguration: {
          logGroup: logGroup.logGroupName,
          logStreamPrefix: 'ecs',
        },
        environment: [
          // Placeholder; corrected in place by the Custom Resource below
          // once the real endpoint is known.
          { name: 'GATEWAY_PUBLIC_URL', value: 'https://placeholder.invalid' },
          { name: 'OIDC_ISSUER', value: props.oidcIssuer },
          { name: 'OIDC_CLIENT_ID', value: props.oidcClientId },
          { name: 'ADMIN_OKTA_GROUP_NAME', value: props.adminOktaGroupName },
          { name: 'AWS_REGION', value: cdk.Aws.REGION },
          // The three models with eu.anthropic.* profiles enabled by
          // default (PLAN 0.14). gateway.yaml maps each of these IDs to
          // its EU profile explicitly; adding another model requires both
          // a models: entry there and this list. Change the list via the
          // admin console's "Available models" page after deploy -- no
          // image rebuild required; see gateway/entrypoint.sh and
          // docs/04-admin-console-guide.md for how this works.
          { name: 'AVAILABLE_MODELS_RAW', value: '[claude-opus-4-8, claude-sonnet-4-6, claude-haiku-4-5]' },
        ],
        secrets: [
          { name: 'OIDC_CLIENT_SECRET', valueFrom: props.secrets.oidcClientSecret.secretArn },
          { name: 'GATEWAY_JWT_SECRET', valueFrom: props.secrets.jwtSecret.secretArn },
          { name: 'GATEWAY_POSTGRES_URL', valueFrom: props.secrets.postgresUrl.secretArn },
          { name: 'GATEWAY_ADMIN_WRITE_KEY', valueFrom: props.secrets.adminWriteKey.secretArn },
        ],
      },
    });

    // Express Mode owns the internal ALB security group. In private-network
    // modes the client source addresses are the on-premises CIDRs, not the
    // VPC CIDR (Client VPN used to NAT them). Add explicit ingress rules to
    // the managed security group; the ECS `AmazonECSManaged=true` tag is
    // left untouched so the service can continue to manage the resource.
    // The admin console shares this ALB, so its host is covered by the same
    // rules; adding the same rule from the console stack would conflict.
    if (props.onPremCidrs && props.onPremCidrs.length > 0) {
      const albSecurityGroupId = cdk.Fn.select(
        1,
        cdk.Fn.split(
          '/',
          cdk.Fn.select(
            0,
            service.attrEcsManagedResourceArnsIngressPathLoadBalancerSecurityGroups,
          ),
        ),
      );
      props.onPremCidrs.forEach((cidr, index) => {
        new ec2.CfnSecurityGroupIngress(this, `OnPremAlbIngress${index}`, {
          groupId: albSecurityGroupId,
          ipProtocol: 'tcp',
          fromPort: 443,
          toPort: 443,
          cidrIp: cidr,
          description: `Allow HTTPS from on-premises CIDR ${cidr}`,
        });
      });
    }

    this.serviceArn = service.attrServiceArn;
    this.endpoint = service.attrEndpoint;
    this.taskRoleArn = taskRole.roleArn;
    this.executionRoleArn = executionRole.roleArn;

    // Second-pass correction: now that `service.attrEndpoint` is known,
    // patch GATEWAY_PUBLIC_URL to the real value with an
    // update-express-gateway-service call from a Custom Resource. This
    // resource depends on `service`, so CloudFormation always creates the
    // gateway (and learns its endpoint) first, then runs this correction.
    const urlFixerRole = new iam.Role(this, 'GatewayUrlFixerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });
    urlFixerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ecs:UpdateExpressGatewayService', 'ecs:DescribeExpressGatewayService'],
      resources: [service.attrServiceArn],
    }));
    urlFixerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ecs:RegisterTaskDefinition'],
      resources: [`arn:${cdk.Aws.PARTITION}:ecs:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:task-definition/${this.taskDefinitionFamily}:*`],
    }));
    urlFixerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ecs:DescribeTaskDefinition'],
      resources: ['*'],
    }));
    urlFixerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['iam:PassRole'],
      resources: [taskRole.roleArn, executionRole.roleArn],
    }));

    const urlFixerFunction = new nodejsLambda.NodejsFunction(this, 'GatewayUrlFixerFunction', {
      runtime: lambda.Runtime.NODEJS_26_X,
      entry: path.join(__dirname, 'lambda', 'gateway-url-fixer.ts'),
      handler: 'handler',
      role: urlFixerRole,
      // Covers the fixer's retries while Express settles the service's
      // first deployment (4 attempts, 15 seconds apart).
      timeout: cdk.Duration.minutes(2),
      logGroup: urlFixerLogGroup,
      bundling: {
        // Bundle a real, current @aws-sdk/client-ecs from this project's
        // own node_modules rather than relying on the Lambda Node.js
        // runtime's own pre-bundled AWS SDK v3 -- confirmed the hard way
        // that the runtime's bundled version predates
        // DescribeExpressGatewayServiceCommand/UpdateExpressGatewayServiceCommand
        // (ECS Express Mode is too new for it), which made an earlier
        // Code.fromInline draft fail immediately with
        // "DescribeExpressGatewayServiceCommand is not a constructor".
        externalModules: [],
      },
    });

    const urlFixerProvider = new customResources.Provider(this, 'GatewayUrlFixerProvider', {
      onEventHandler: urlFixerFunction,
      logGroup: urlFixerProviderLogGroup,
    });

    new cdk.CustomResource(this, 'GatewayUrlFixer', {
      serviceToken: urlFixerProvider.serviceToken,
      properties: {
        serviceArn: service.attrServiceArn,
        // attrEndpoint already includes the https:// scheme. Prepending it
        // again produces https://https://... and breaks OIDC redirects.
        realPublicUrl: service.attrEndpoint,
        // Forces this custom resource to re-run on every deploy, not just
        // when serviceArn/realPublicUrl themselves change (they don't --
        // Express Mode's endpoint hostname is stable across redeploys).
        // Without this, a redeploy that only changes the container image
        // (e.g. rebuilding after a Dockerfile fix) has CloudFormation
        // re-apply this stack's own CfnExpressGatewayService definition --
        // which still has the literal "https://placeholder.invalid" baked
        // into its template -- and since this custom resource's own
        // properties are unchanged, CloudFormation skips re-invoking it,
        // leaving the placeholder live and unpatched. Confirmed the hard
        // way: a redeploy left GATEWAY_PUBLIC_URL as the placeholder and
        // broke sign-in, even though the original deploy had patched it
        // correctly.
        deployTrigger: Date.now().toString(),
      },
    }).node.addDependency(service);

    new cdk.CfnOutput(this, 'GatewayEndpoint', {
      value: service.attrEndpoint,
      description: "The gateway's real, unpredictable ECS Express Mode ingress hostname. Set forceLoginGatewayUrl to this in managed-settings.json on developer machines (see docs/03-verify.md).",
    });
    new cdk.CfnOutput(this, 'GatewayServiceArn', {
      value: service.attrServiceArn,
    });

    // Also expose OIDC issuer/client ID and the admin group name as stack
    // outputs purely for operator convenience when cross-checking against
    // the Okta app registration -- these aren't secrets.
    new cdk.CfnOutput(this, 'OidcIssuer', { value: props.oidcIssuer });
    new cdk.CfnOutput(this, 'AdminOktaGroupName', { value: props.adminOktaGroupName });
  }
}
