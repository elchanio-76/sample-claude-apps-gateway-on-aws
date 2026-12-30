import { Match, Template } from 'aws-cdk-lib/assertions';
import * as kms from 'aws-cdk-lib/aws-kms';
import { BuildMachineStack } from '../lib/build-machine-stack';
import { LAMBDA_LOG_GROUP_NAMES } from '../lib/log-group-names';
import {
  FixtureStack,
  TEST_ENV,
  createTestApp,
  expectLambdaFunctionsUseExplicitLogGroups,
  expectLambdaRuntime,
  expectRetainedLogGroup,
} from './helpers';

describe('BuildMachineStack', () => {
  const app = createTestApp();
  const fixture = new FixtureStack(app, 'Fixture');
  const stack = new BuildMachineStack(app, 'BuildMachine', {
    env: TEST_ENV,
    vpc: fixture.vpc,
    buildSubnets: fixture.vpc.privateSubnets,
    auditKey: new kms.Key(fixture, 'AuditKey'),
  });
  const template = Template.fromStack(stack);

  test('does not leave a long-lived build instance in the stack', () => {
    // The builder Lambda launches and terminates the instance per build;
    // keeping an AWS::EC2::Instance here was the G17 leak.
    template.resourceCountIs('AWS::EC2::Instance', 0);
    template.resourceCountIs('AWS::IAM::InstanceProfile', 1);
  });

  test('passes the AL2023 x86_64 SSM parameter to the image builder', () => {
    template.hasResourceProperties('AWS::CloudFormation::CustomResource', {
      amiId: {
        Ref: Match.stringLikeRegexp(
          '^SsmParameterValueawsserviceamiamazonlinuxlatestal2023amikerneldefaultx8664',
        ),
      },
    });
  });

  test('launches the build instance into a private subnet', () => {
    const customResources = Object.values(
      template.findResources('AWS::CloudFormation::CustomResource'),
    );
    expect(customResources).toHaveLength(1);

    const subnetReference = JSON.stringify(customResources[0].Properties.subnetId);
    expect(subnetReference).toContain('PrivateSubnet');
    expect(subnetReference).not.toContain('PublicSubnet');
  });

  // The launch, retry, timeout and termination behavior lives in
  // lib/lambda/image-builder.ts and is unit-tested in
  // image-builder-handler.test.ts.
  test('bundles the image-builder handler with a 15-minute budget', () => {
    const builder = Object.entries(
      template.findResources('AWS::Lambda::Function'),
    ).find(([id]) => id.startsWith('ImageBuilderFunction'));
    expect(builder).toBeDefined();
    expect(builder![1].Properties.Handler).toBe('index.handler');
    expect(builder![1].Properties.Timeout).toBe(900);
    expect(builder![1].Properties.Code.ZipFile).toBeUndefined();
  });

  test('lets the builder launch, watch, and terminate its own instance', () => {
    const policies = JSON.stringify(
      template.findResources('AWS::IAM::Policy'),
    );
    for (const action of [
      'ec2:RunInstances',
      'ec2:TerminateInstances',
      'ec2:DescribeInstances',
      'ssm:SendCommand',
      'ssm:GetCommandInvocation',
      'ssm:DescribeInstanceInformation',
    ]) {
      expect(policies).toContain(action);
    }
  });

  test('starts the build only after the build role can read the source assets', () => {
    // The custom resource references the instance profile but not the
    // role's DefaultPolicy, so without an explicit dependency the build
    // could start before the S3 read grant exists (live review finding).
    const policyIds = Object.keys(
      template.findResources('AWS::IAM::Policy'),
    ).filter((id) => id.startsWith('BuildMachineRoleDefaultPolicy'));
    expect(policyIds).toHaveLength(1);
    const builder = Object.values(
      template.findResources('AWS::CloudFormation::CustomResource'),
    )[0];
    expect(builder.DependsOn).toEqual(expect.arrayContaining(policyIds));
  });

  test('creates ECR repositories with scan-on-push and immutable tags', () => {
    const repositories = Object.values(
      template.findResources('AWS::ECR::Repository'),
    );
    expect(repositories).toHaveLength(2);
    for (const repository of repositories) {
      expect(repository.Properties.ImageScanningConfiguration).toEqual({
        ScanOnPush: true,
      });
      expect(repository.Properties.ImageTagMutability).toBe('IMMUTABLE');
    }
  });

  test('creates the image-builder Lambda and custom resource', () => {
    template.resourceCountIs('AWS::Lambda::Function', 2);
    template.resourceCountIs('AWS::CloudFormation::CustomResource', 1);
  });

  test('runs the image builder on Node.js 26', () => {
    expectLambdaRuntime(template, 'ImageBuilderFunction');
  });

  test('gives the image-builder Lambdas 90-day encrypted log groups', () => {
    expectRetainedLogGroup(
      template,
      LAMBDA_LOG_GROUP_NAMES.imageBuilder,
      90,
    );
    expectRetainedLogGroup(
      template,
      LAMBDA_LOG_GROUP_NAMES.imageBuilderProvider,
      90,
    );
    expectLambdaFunctionsUseExplicitLogGroups(template);
  });

  test('uses source-addressed tags for both images', () => {
    template.hasResourceProperties('AWS::CloudFormation::CustomResource', {
      gatewayImageTag: Match.stringLikeRegexp('^gateway-[a-f0-9]{64}$'),
      adminConsoleImageTag: Match.stringLikeRegexp('^console-[a-f0-9]{64}$'),
    });
  });

  test('passes both repository names so the builder can resolve digests', () => {
    template.hasResourceProperties('AWS::CloudFormation::CustomResource', {
      gatewayRepoName: Match.anyValue(),
      adminConsoleRepoName: Match.anyValue(),
    });
  });
});
