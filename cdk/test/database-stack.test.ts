import * as kms from 'aws-cdk-lib/aws-kms';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DatabaseStack } from '../lib/database-stack';
import {
  FixtureStack,
  TEST_ENV,
  createTestApp,
  expectLambdaRuntime,
} from './helpers';

describe('DatabaseStack', () => {
  const app = createTestApp();
  const fixture = new FixtureStack(app, 'Fixture');
  const platformKey = new kms.Key(fixture, 'PlatformKey');
  const stack = new DatabaseStack(app, 'Database', {
    env: TEST_ENV,
    vpc: fixture.vpc,
    databaseSecurityGroup: fixture.databaseSecurityGroup,
    privateSubnets: fixture.vpc.privateSubnets,
    platformKey,
  });
  const template = Template.fromStack(stack);

  test('creates a hardened Aurora PostgreSQL 16.16 serverless v2 cluster', () => {
    template.hasResourceProperties('AWS::RDS::DBCluster', {
      Engine: 'aurora-postgresql',
      EngineVersion: '16.16',
      DatabaseName: 'claude_gateway',
      StorageEncrypted: true,
      KmsKeyId: Match.anyValue(),
      DeletionProtection: true,
      BackupRetentionPeriod: 35,
      EnableCloudwatchLogsExports: ['postgresql'],
      ServerlessV2ScalingConfiguration: {
        MinCapacity: 0.5,
        MaxCapacity: 4,
      },
    });
    template.resourceCountIs('AWS::RDS::DBInstance', 1);
  });

  test('retains a final snapshot instead of destroying the cluster', () => {
    const clusters = Object.values(
      template.findResources('AWS::RDS::DBCluster'),
    );
    expect(clusters).toHaveLength(1);
    expect(clusters[0].DeletionPolicy).toBe('Snapshot');
    expect(clusters[0].UpdateReplacePolicy).toBe('Snapshot');
  });

  test('does not enable auto-pause', () => {
    const cluster = Object.values(
      template.findResources('AWS::RDS::DBCluster'),
    )[0];
    expect(
      cluster.Properties.ServerlessV2ScalingConfiguration.SecondsUntilAutoPause,
    ).toBeUndefined();
  });

  test('places the database on the supplied private subnets only', () => {
    const groups = Object.values(
      template.findResources('AWS::RDS::DBSubnetGroup'),
    );
    expect(groups[0].Properties.SubnetIds).toHaveLength(2);
    const subnetIds = JSON.stringify(groups[0].Properties.SubnetIds);
    expect(subnetIds).toContain('PrivateSubnet');
    expect(subnetIds).not.toContain('PublicSubnet');
  });

  test('creates the managed credentials and derived postgres URL secrets', () => {
    template.resourceCountIs('AWS::SecretsManager::Secret', 2);
    template.resourceCountIs('AWS::Lambda::Function', 2);
    template.resourceCountIs('AWS::CloudFormation::CustomResource', 1);
  });

  test('runs the postgres URL combiner on Node.js 26', () => {
    expectLambdaRuntime(template, 'PostgresUrlCombinerFunction');
  });
});
