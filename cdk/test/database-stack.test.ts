import * as kms from "aws-cdk-lib/aws-kms";
import { Match, Template } from "aws-cdk-lib/assertions";
import { DatabaseStack } from "../lib/database-stack";
import { LAMBDA_LOG_GROUP_NAMES } from "../lib/log-group-names";
import {
  FixtureStack,
  TEST_ENV,
  createTestApp,
  expectLambdaFunctionsUseExplicitLogGroups,
  expectLambdaRuntime,
  expectRetainedLogGroup,
} from "./helpers";

describe("DatabaseStack", () => {
  const app = createTestApp();
  const fixture = new FixtureStack(app, "Fixture");
  const platformKey = new kms.Key(fixture, "PlatformKey");
  const auditKey = new kms.Key(fixture, "AuditKey");
  const stack = new DatabaseStack(app, "Database", {
    env: TEST_ENV,
    vpc: fixture.vpc,
    databaseSecurityGroup: fixture.databaseSecurityGroup,
    privateSubnets: fixture.vpc.privateSubnets,
    platformKey,
    auditKey,
  });
  const template = Template.fromStack(stack);

  test("creates a hardened Aurora PostgreSQL 16.16 serverless v2 cluster", () => {
    template.hasResourceProperties("AWS::RDS::DBCluster", {
      Engine: "aurora-postgresql",
      EngineVersion: "16.16",
      DatabaseName: "claude_gateway",
      StorageEncrypted: true,
      KmsKeyId: Match.anyValue(),
      DeletionProtection: true,
      BackupRetentionPeriod: 35,
      EnableCloudwatchLogsExports: ["postgresql"],
      ServerlessV2ScalingConfiguration: {
        MinCapacity: 0.5,
        MaxCapacity: 4,
      },
    });
    template.resourceCountIs("AWS::RDS::DBInstance", 1);
  });

  test("retains a final snapshot instead of destroying the cluster", () => {
    const clusters = Object.values(
      template.findResources("AWS::RDS::DBCluster"),
    );
    expect(clusters).toHaveLength(1);
    expect(clusters[0].DeletionPolicy).toBe("Snapshot");
    expect(clusters[0].UpdateReplacePolicy).toBe("Snapshot");
  });

  test("does not enable auto-pause", () => {
    const cluster = Object.values(
      template.findResources("AWS::RDS::DBCluster"),
    )[0];
    expect(
      cluster.Properties.ServerlessV2ScalingConfiguration.SecondsUntilAutoPause,
    ).toBeUndefined();
  });

  test("places the database on the supplied private subnets only", () => {
    const groups = Object.values(
      template.findResources("AWS::RDS::DBSubnetGroup"),
    );
    expect(groups[0].Properties.SubnetIds).toHaveLength(2);
    const subnetIds = JSON.stringify(groups[0].Properties.SubnetIds);
    expect(subnetIds).toContain("PrivateSubnet");
    expect(subnetIds).not.toContain("PublicSubnet");
  });

  test("creates the managed credentials and derived postgres URL secrets", () => {
    template.resourceCountIs("AWS::SecretsManager::Secret", 2);
    // URL combiner, its provider framework, the RDS log-settings handler,
    // and that handler's provider framework.
    template.resourceCountIs("AWS::Lambda::Function", 4);
    template.resourceCountIs("AWS::CloudFormation::CustomResource", 1);
  });

  test("runs the postgres URL combiner and log-settings handler on Node.js 26", () => {
    expectLambdaRuntime(template, "PostgresUrlCombinerFunction");
    expectLambdaRuntime(template, "PostgresLogSettingsFunction");
  });

  test("gives database Lambdas 90-day encrypted log groups", () => {
    expectRetainedLogGroup(
      template,
      LAMBDA_LOG_GROUP_NAMES.postgresUrlCombiner,
      90,
    );
    expectRetainedLogGroup(
      template,
      LAMBDA_LOG_GROUP_NAMES.postgresUrlCombinerProvider,
      90,
    );
    expectRetainedLogGroup(template, LAMBDA_LOG_GROUP_NAMES.rdsLogSettings, 90);
    expectLambdaFunctionsUseExplicitLogGroups(template);
  });

  test("applies 400-day retention and audit-key encryption to the RDS export log group", () => {
    // RDS owns the log group, so the settings are applied through the
    // Logs API after the cluster exists rather than as a LogGroup
    // resource that would race RDS's own creation. The handler waits for
    // the RDS-created group before applying both settings.
    const settings = Object.values(
      template.findResources("Custom::RdsPostgresLogSettings"),
    )[0];
    const properties = JSON.stringify(stack.resolve(settings.Properties));
    expect(properties).toContain("retentionInDays");
    expect(properties).toContain("400");
    expect(properties).toContain("kmsKeyId");
    expect(properties).toContain("/aws/rds/cluster/");
  });

  test("waits for the writer instance before polling for the RDS log group", () => {
    // RDS creates the export log group only once the writer runs. Without
    // this dependency the handler starts polling at cluster creation and
    // spends most of its budget waiting for the writer (live finding).
    const writerIds = Object.keys(
      template.findResources("AWS::RDS::DBInstance"),
    );
    expect(writerIds).toHaveLength(1);
    const settings = Object.values(
      template.findResources("Custom::RdsPostgresLogSettings"),
    )[0];
    expect(settings.DependsOn).toEqual(expect.arrayContaining(writerIds));
  });
});
