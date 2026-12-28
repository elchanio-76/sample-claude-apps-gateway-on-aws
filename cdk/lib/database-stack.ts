import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as customResources from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { LAMBDA_LOG_GROUP_NAMES } from './log-group-names';

export interface DatabaseStackProps extends cdk.StackProps {
  readonly vpc: ec2.Vpc;
  readonly databaseSecurityGroup: ec2.SecurityGroup;
  // The gateway's private subnet pair, passed explicitly rather than
  // selected by subnet type: the VPC also has a dedicated admin-console
  // private pair, and the database must not span it.
  readonly privateSubnets: ec2.ISubnet[];
  // PLAN 0.9: the platform CMK encrypts Aurora storage. Storage encryption
  // is transparent to the gateway; the task roles do not need decrypt
  // grants on this key.
  readonly platformKey: kms.IKey;
  // PLAN 0.12: audit key for the database custom-resource Lambda log
  // groups and for the RDS-created PostgreSQL export log group.
  readonly auditKey: kms.IKey;
}

/**
 * Aurora Serverless v2 PostgreSQL cluster backing the gateway's device-grant
 * store and (if spend limits are enabled) its spend tracking tables.
 *
 * Credential handling: rather than generating and holding a master password
 * ourselves, this lets `rds.DatabaseCluster` create and manage its own
 * credentials secret (the default behavior when no `credentials` are
 * supplied) -- CDK never sees or holds a plaintext password at synth time.
 *
 * The gateway's config file wants a single connection-string secret
 * (`postgres_url`), not separate host/port/user/password fields. Building
 * that string by concatenating `SecretValue`s with `Fn.join` and
 * `unsafeUnwrap()` is a real anti-pattern (the name is a warning, not a
 * suggestion) -- it can leak the secret value into the synthesized
 * CloudFormation template. Instead, a small Lambda-backed Custom Resource
 * runs once at deploy time, reads the cluster credential secret's username
 * and password via `secretsmanager:GetSecretValue`, and writes the combined
 * URL into a second secret via `secretsmanager:PutSecretValue`. Neither
 * value ever appears in the CDK template or CloudFormation console.
 *
 * PLAN 0.9 hardens the cluster itself: deletion protection, a final
 * snapshot on removal, the `platform` CMK for storage, 35 days of automated
 * backups, a 0.5 ACU minimum (no auto-pause), and PostgreSQL log export to
 * CloudWatch.
 */
export class DatabaseStack extends cdk.Stack {
  public readonly cluster: rds.DatabaseCluster;
  public readonly postgresUrlSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: DatabaseStackProps) {
    super(scope, id, props);

    const subnetGroup = new rds.SubnetGroup(this, 'DbSubnetGroup', {
      vpc: props.vpc,
      description: 'Private subnets for the Claude gateway Aurora cluster',
      vpcSubnets: { subnets: props.privateSubnets },
    });

    this.cluster = new rds.DatabaseCluster(this, 'GatewayDatabase', {
      engine: rds.DatabaseClusterEngine.auroraPostgres({
        // Aurora 16.16 is available in RDS before aws-cdk-lib 2.279.0
        // exposes a VER_16_16 constant. Keep the version explicit until
        // the pinned CDK version catches up with the engine release.
        version: rds.AuroraPostgresEngineVersion.of('16.16', '16'),
      }),
      vpc: props.vpc,
      subnetGroup,
      securityGroups: [props.databaseSecurityGroup],
      credentials: rds.Credentials.fromGeneratedSecret('gateway'),
      defaultDatabaseName: 'claude_gateway',
      // 0.5 ACU minimum: no auto-pause. With 250-300 developers, the first
      // request after an idle night must not wait for the cluster to
      // resume, and the gateway's readiness probe depends on the store.
      serverlessV2MinCapacity: 0.5,
      serverlessV2MaxCapacity: 4,
      writer: rds.ClusterInstance.serverlessV2('Writer'),
      storageEncrypted: true,
      storageEncryptionKey: props.platformKey,
      // PLAN 0.9 allows 14-35 days; the regulated target takes the longest
      // automated-backup window.
      backup: {
        retention: cdk.Duration.days(35),
      },
      // PostgreSQL server logs to CloudWatch for audit/troubleshooting.
      // RDS creates the log group; retention/KMS hardening for exported
      // logs is handled separately from the cluster resource.
      cloudwatchLogsExports: ['postgresql'],
      // A stack delete must not silently destroy the gateway's system of
      // record. CloudFormation takes a final snapshot on delete;
      // docs/05-cleanup.md covers disabling deletion protection and
      // removing that snapshot for disposable test deployments.
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
    });

    // The old auto-pause escape hatch is intentionally gone: Aurora only
    // accepts `secondsUntilAutoPause` when the minimum is 0 ACU, and 0.9
    // sets the minimum to 0.5. Keeping the escape hatch would override the
    // CDK prop and silently re-enable auto-pause.

    // Placeholder secret; its real value is written by the Custom Resource
    // below immediately after the cluster becomes available. Creating it
    // here (rather than letting the Custom Resource create it) means CDK
    // owns its lifecycle -- deleted on stack teardown -- and other stacks
    // can reference it by construct before the Custom Resource has run.
    //
    // No explicit secretName -- see the comment in secrets-stack.ts for why
    // (name collisions with a pre-existing same-named secret cause a real
    // CREATE_FAILED, confirmed during this repo's own fresh-deploy test).
    this.postgresUrlSecret = new secretsmanager.Secret(this, 'PostgresUrlSecret', {
      description: "Full Postgres connection URL for the Claude apps gateway store, derived from the Aurora cluster's own managed credential secret by a deploy-time Custom Resource.",
      generateSecretString: {
        // Real value overwritten by the Custom Resource; this placeholder
        // just satisfies Secret's requirement that it hold some string.
        secretStringTemplate: JSON.stringify({}),
        generateStringKey: 'placeholder',
      },
    });

    // Lambda's auto-created log groups have infinite retention and no KMS
    // key. Give the URL combiner and its provider framework explicit
    // groups with 90-day retention and the audit key (PLAN 0.12).
    const combinerLogGroup = new logs.LogGroup(
      this,
      'PostgresUrlCombinerLogGroup',
      {
        logGroupName: LAMBDA_LOG_GROUP_NAMES.postgresUrlCombiner,
        encryptionKey: props.auditKey,
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      },
    );
    const combinerProviderLogGroup = new logs.LogGroup(
      this,
      'PostgresUrlCombinerProviderLogGroup',
      {
        logGroupName: LAMBDA_LOG_GROUP_NAMES.postgresUrlCombinerProvider,
        encryptionKey: props.auditKey,
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      },
    );

    const combinerFunction = new lambda.Function(this, 'PostgresUrlCombinerFunction', {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      logGroup: combinerLogGroup,
      code: lambda.Code.fromInline(`
        const { SecretsManagerClient, GetSecretValueCommand, PutSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
        const client = new SecretsManagerClient({});

        exports.handler = async (event) => {
          if (event.RequestType === 'Delete') {
            return { PhysicalResourceId: event.PhysicalResourceId };
          }

          const { clusterSecretArn, clusterEndpoint, clusterPort, databaseName, targetSecretArn } = event.ResourceProperties;

          const clusterSecretResp = await client.send(new GetSecretValueCommand({ SecretId: clusterSecretArn }));
          const { username, password } = JSON.parse(clusterSecretResp.SecretString);

          const url = \`postgresql://\${encodeURIComponent(username)}:\${encodeURIComponent(password)}@\${clusterEndpoint}:\${clusterPort}/\${databaseName}?sslmode=require\`;

          await client.send(new PutSecretValueCommand({ SecretId: targetSecretArn, SecretString: url }));

          return { PhysicalResourceId: \`postgres-url-combiner-\${targetSecretArn}\` };
        };
      `),
    });

    this.cluster.secret!.grantRead(combinerFunction);
    this.postgresUrlSecret.grantWrite(combinerFunction);

    const provider = new customResources.Provider(this, 'PostgresUrlCombinerProvider', {
      onEventHandler: combinerFunction,
      logGroup: combinerProviderLogGroup,
    });

    new cdk.CustomResource(this, 'PostgresUrlCombiner', {
      serviceToken: provider.serviceToken,
      properties: {
        clusterSecretArn: this.cluster.secret!.secretArn,
        clusterEndpoint: this.cluster.clusterEndpoint.hostname,
        clusterPort: this.cluster.clusterEndpoint.port,
        databaseName: 'claude_gateway',
        targetSecretArn: this.postgresUrlSecret.secretArn,
        // Bump this whenever the cluster is replaced, so the Custom
        // Resource re-runs against the new endpoint/secret rather than
        // reusing a stale combined URL from a prior deployment.
        clusterResourceId: this.cluster.clusterResourceIdentifier,
      },
    }).node.addDependency(this.cluster);

    this.configurePostgresLogGroup(props.auditKey);
  }

  /**
   * RDS creates the PostgreSQL export log group itself, named
   * `/aws/rds/cluster/<cluster-identifier>/postgresql`, with infinite
   * retention and no KMS key. Declaring a `logs.LogGroup` with that name
   * would race the RDS-created group, so set the properties after the
   * cluster exists through the CloudWatch Logs API instead.
   *
   * Both calls share one singleton custom-resource Lambda and its
   * explicit 90-day log group. The log group name is an RDS-owned
   * resource, so there is no Delete call: teardown removes it with the
   * cluster (or explicitly for ephemeral test deployments, as
   * docs/05-cleanup.md describes).
   */
  private configurePostgresLogGroup(auditKey: kms.IKey): void {
    const logGroupName = `/aws/rds/cluster/${this.cluster.clusterIdentifier}/postgresql`;
    const logGroupArn = this.formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: logGroupName,
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });
    const logSettingsLogGroup = new logs.LogGroup(
      this,
      'RdsLogSettingsLogGroup',
      {
        logGroupName: LAMBDA_LOG_GROUP_NAMES.rdsLogSettings,
        encryptionKey: auditKey,
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      },
    );
    const policy = customResources.AwsCustomResourcePolicy.fromStatements([
      new iam.PolicyStatement({
        actions: ['logs:PutRetentionPolicy', 'logs:AssociateKmsKey'],
        resources: [logGroupArn],
      }),
      new iam.PolicyStatement({
        actions: ['kms:DescribeKey'],
        resources: [auditKey.keyArn],
      }),
    ]);
    const physicalResourceId = customResources.PhysicalResourceId.of(
      'rds-postgresql-log-settings',
    );
    const shared = {
      // The APIs are long-standing and available in the Lambda runtime's
      // built-in SDK; avoid an unnecessary npm install at deploy time.
      installLatestAwsSdk: false,
      logGroup: logSettingsLogGroup,
      policy,
    };

    new customResources.AwsCustomResource(this, 'PostgresLogRetention', {
      resourceType: 'Custom::RdsPostgresLogRetention',
      ...shared,
      onCreate: {
        service: 'CloudWatchLogs',
        action: 'putRetentionPolicy',
        parameters: { logGroupName, retentionInDays: 400 },
        physicalResourceId,
      },
      onUpdate: {
        service: 'CloudWatchLogs',
        action: 'putRetentionPolicy',
        parameters: { logGroupName, retentionInDays: 400 },
        physicalResourceId,
      },
    });

    new customResources.AwsCustomResource(this, 'PostgresLogEncryption', {
      resourceType: 'Custom::RdsPostgresLogEncryption',
      ...shared,
      onCreate: {
        service: 'CloudWatchLogs',
        action: 'associateKmsKey',
        parameters: { logGroupName, kmsKeyId: auditKey.keyArn },
        physicalResourceId,
      },
      onUpdate: {
        service: 'CloudWatchLogs',
        action: 'associateKmsKey',
        parameters: { logGroupName, kmsKeyId: auditKey.keyArn },
        physicalResourceId,
      },
    });
  }
}
