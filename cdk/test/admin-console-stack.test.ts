import { Match, Template } from 'aws-cdk-lib/assertions';
import * as kms from 'aws-cdk-lib/aws-kms';
import { AdminConsoleStack } from '../lib/admin-console-stack';
import {
  ADMIN_CONSOLE_LOG_GROUP_NAME,
  LAMBDA_LOG_GROUP_NAMES,
} from '../lib/log-group-names';
import {
  FixtureStack,
  TEST_ENV,
  createTestApp,
  expectLambdaFunctionsUseExplicitLogGroups,
  expectLambdaRuntime,
  expectRetainedLogGroup,
} from './helpers';

describe('AdminConsoleStack', () => {
  const consoleDigestImage =
    '123456789012.dkr.ecr.eu-central-1.amazonaws.com/admin-console@sha256:' +
    'b'.repeat(64);

  const app = createTestApp();
  const fixture = new FixtureStack(app, 'Fixture');
  const stack = new AdminConsoleStack(app, 'AdminConsole', {
    env: TEST_ENV,
    vpc: fixture.vpc,
    adminConsoleSecurityGroup: fixture.adminConsoleSecurityGroup,
    adminConsoleSubnets: fixture.vpc.privateSubnets,
    gatewayServiceArn:
      'arn:aws:ecs:eu-central-1:123456789012:express-gateway-service/gateway/abcdef',
    gatewayEndpoint: 'https://gateway.example.com',
    gatewayTaskRoleArn: 'arn:aws:iam::123456789012:role/gateway-task',
    gatewayExecutionRoleArn: 'arn:aws:iam::123456789012:role/gateway-execution',
    gatewayTaskDefinitionFamily: 'default-gateway',
    adminOktaGroupName: 'custom-gateway-admins',
    sessionSecret: fixture.consoleSessionSecret,
    auditKey: new kms.Key(fixture, 'AuditKey'),
    adminConsoleImageUri: consoleDigestImage,
  });
  const template = Template.fromStack(stack);

  test('runs one Express Mode service on the dedicated private subnets', () => {
    template.resourceCountIs('AWS::ECS::ExpressGatewayService', 1);
    const services = Object.values(
      template.findResources('AWS::ECS::ExpressGatewayService'),
    );
    const network = services[0].Properties.NetworkConfiguration;
    expect(network.Subnets).toHaveLength(2);
    // The service must reference the private pair, never the public one.
    expect(JSON.stringify(network.Subnets)).toContain('PrivateSubnet');
    expect(JSON.stringify(network.Subnets)).not.toContain('PublicSubnet');
    template.hasResourceProperties('AWS::ECS::ExpressGatewayService', {
      HealthCheckPath: '/healthz',
    });
  });

  test('passes the gateway endpoint and session secret to the container', () => {
    template.hasResourceProperties('AWS::ECS::ExpressGatewayService', {
      PrimaryContainer: Match.objectLike({
        Image: consoleDigestImage,
        ContainerPort: 8080,
        Environment: Match.arrayWith([
          Match.objectLike({
            Name: 'GATEWAY_BASE_URL',
            Value: 'https://gateway.example.com',
          }),
          Match.objectLike({
            Name: 'GATEWAY_SERVICE_ARN',
            Value:
              'arn:aws:ecs:eu-central-1:123456789012:express-gateway-service/gateway/abcdef',
          }),
        ]),
        Secrets: Match.arrayWith([
          Match.objectLike({ Name: 'SESSION_SECRET_KEY' }),
        ]),
      }),
    });
  });

  test('passes the configured admin group to the console', () => {
    // The console gates its pages on this group; it must match the
    // gateway's admin.admin_groups instead of a hard-coded default.
    template.hasResourceProperties('AWS::ECS::ExpressGatewayService', {
      PrimaryContainer: Match.objectLike({
        Environment: Match.arrayWith([
          { Name: 'ADMIN_OKTA_GROUP_NAME', Value: 'custom-gateway-admins' },
        ]),
      }),
    });
  });

  test('deploys the console image by digest', () => {
    template.hasResourceProperties('AWS::ECS::ExpressGatewayService', {
      PrimaryContainer: Match.objectLike({
        Image: Match.stringLikeRegexp('@sha256:[a-f0-9]{64}$'),
      }),
    });
  });

  test('lets the console manage the gateway model catalog', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Allow',
            Action: [
              'ecs:UpdateExpressGatewayService',
              'ecs:DescribeExpressGatewayService',
            ],
          }),
          Match.objectLike({
            Effect: 'Allow',
            Action: [
              'bedrock:ListFoundationModels',
              'bedrock:ListInferenceProfiles',
            ],
          }),
        ]),
      },
    });
  });

  test('keeps console audit logs for 400 days with the audit key', () => {
    expectRetainedLogGroup(
      template,
      ADMIN_CONSOLE_LOG_GROUP_NAME,
      400,
    );
  });

  test('gives the URL-fixer Lambdas 90-day encrypted log groups', () => {
    expectRetainedLogGroup(
      template,
      LAMBDA_LOG_GROUP_NAMES.adminConsoleUrlFixer,
      90,
    );
    expectRetainedLogGroup(
      template,
      LAMBDA_LOG_GROUP_NAMES.adminConsoleUrlFixerProvider,
      90,
    );
    expectLambdaFunctionsUseExplicitLogGroups(template);
  });

  test('passes Express endpoint URLs through without adding another scheme', () => {
    const endpointAttribute = {
      'Fn::GetAtt': Match.arrayEquals([
        Match.stringLikeRegexp('AdminConsoleService'),
        'Endpoint',
      ]),
    };
    template.hasResourceProperties('AWS::CloudFormation::CustomResource', {
      realPublicUrl: endpointAttribute,
    });
    template.hasOutput('AdminConsoleEndpoint', { Value: endpointAttribute });
  });

  test('exports the console endpoint', () => {
    template.hasOutput('AdminConsoleEndpoint', {});
  });

  test('runs the URL fixer on Node.js 26', () => {
    expectLambdaRuntime(template, 'AdminConsoleUrlFixerFunction');
  });
});
