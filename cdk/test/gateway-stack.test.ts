import { Match, Template } from 'aws-cdk-lib/assertions';
import * as kms from 'aws-cdk-lib/aws-kms';
import { GatewayStack } from '../lib/gateway-stack';
import {
  GATEWAY_LOG_GROUP_NAME,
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

describe('GatewayStack', () => {
  const gatewayDigestImage =
    '123456789012.dkr.ecr.eu-central-1.amazonaws.com/gateway@sha256:' +
    'a'.repeat(64);

  function synthesize(highAvailability?: boolean): Template {
    const app = createTestApp();
    const fixture = new FixtureStack(app, 'Fixture');
    const stack = new GatewayStack(app, 'Gateway', {
      env: TEST_ENV,
      vpc: fixture.vpc,
      gatewayTaskSecurityGroup: fixture.gatewayTaskSecurityGroup,
      privateSubnets: fixture.vpc.privateSubnets,
      oidcIssuer: 'https://example.okta.com',
      oidcClientId: 'test-client-id',
      adminOktaGroupName: 'claude-gateway-admins',
      secrets: fixture.secrets,
      auditKey: new kms.Key(fixture, 'AuditKey'),
      gatewayImageUri: gatewayDigestImage,
      onPremCidrs: ['10.20.0.0/16'],
      highAvailability,
    });
    return Template.fromStack(stack);
  }

  const template = synthesize();
  const haTemplate = synthesize(true);

  test('runs one Express Mode service on the private subnets', () => {
    template.resourceCountIs('AWS::ECS::ExpressGatewayService', 1);
    template.hasResourceProperties('AWS::ECS::ExpressGatewayService', {
      Cpu: '1024',
      Memory: '2048',
      HealthCheckPath: '/readyz',
      NetworkConfiguration: {
        Subnets: Match.arrayEquals([Match.anyValue(), Match.anyValue()]),
        SecurityGroups: Match.arrayEquals([Match.anyValue()]),
      },
    });
  });

  test('bursts from one to two tasks on CPU by default', () => {
    template.hasResourceProperties('AWS::ECS::ExpressGatewayService', {
      ScalingTarget: {
        MinTaskCount: 1,
        MaxTaskCount: 2,
        AutoScalingMetric: 'AVERAGE_CPU',
        AutoScalingTargetValue: 60,
      },
    });
  });

  test('runs two to four tasks across both private subnets in HA mode', () => {
    haTemplate.hasResourceProperties('AWS::ECS::ExpressGatewayService', {
      HealthCheckPath: '/readyz',
      NetworkConfiguration: {
        Subnets: Match.arrayEquals([Match.anyValue(), Match.anyValue()]),
      },
      ScalingTarget: {
        MinTaskCount: 2,
        MaxTaskCount: 4,
        AutoScalingMetric: 'AVERAGE_CPU',
        AutoScalingTargetValue: 60,
      },
    });
  });

  test('adds on-premises HTTPS ingress to the Express-managed ALB security group', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 443,
      ToPort: 443,
      CidrIp: '10.20.0.0/16',
      GroupId: Match.anyValue(),
    });
  });

  test('passes OIDC, admin group, and model catalog configuration to the container', () => {
    template.hasResourceProperties('AWS::ECS::ExpressGatewayService', {
      PrimaryContainer: Match.objectLike({
        Image: gatewayDigestImage,
        ContainerPort: 8080,
        Environment: Match.arrayWith([
          Match.objectLike({
            Name: 'OIDC_ISSUER',
            Value: 'https://example.okta.com',
          }),
          Match.objectLike({ Name: 'OIDC_CLIENT_ID', Value: 'test-client-id' }),
          Match.objectLike({
            Name: 'ADMIN_OKTA_GROUP_NAME',
            Value: 'claude-gateway-admins',
          }),
          Match.objectLike({
            Name: 'AVAILABLE_MODELS_RAW',
            Value: '[claude-opus-4-8, claude-sonnet-4-6, claude-haiku-4-5]',
          }),
        ]),
        Secrets: Match.arrayWith([
          Match.objectLike({ Name: 'OIDC_CLIENT_SECRET' }),
          Match.objectLike({ Name: 'GATEWAY_JWT_SECRET' }),
          Match.objectLike({ Name: 'GATEWAY_POSTGRES_URL' }),
          Match.objectLike({ Name: 'GATEWAY_ADMIN_WRITE_KEY' }),
        ]),
      }),
    });
  });

  test('deploys the gateway image by digest', () => {
    template.hasResourceProperties('AWS::ECS::ExpressGatewayService', {
      PrimaryContainer: Match.objectLike({
        Image: Match.stringLikeRegexp('@sha256:[a-f0-9]{64}$'),
      }),
    });
  });

  function policyStatements(): any[] {
    const policies = template.findResources('AWS::IAM::Policy');
    return Object.values(policies).flatMap(
      (policy) => policy.Properties.PolicyDocument.Statement as any[],
    );
  }

  test('allows Bedrock invocation only on EU inference profiles and EU foundation models', () => {
    const allows = policyStatements().filter(
      (statement) =>
        statement.Effect === 'Allow' &&
        JSON.stringify(statement.Action).includes('bedrock:InvokeModel'),
    );
    expect(allows.length).toBeGreaterThan(0);

    const allowJson = JSON.stringify(allows);
    // PLAN 0.14: no US, APAC, global or other non-EU profile in an Allow.
    expect(allowJson).not.toMatch(
      /inference-profile\/(us|apac|global|jp|au|in)\./,
    );
    expect(allowJson).not.toMatch(/:global:/);
    expect(allowJson).toContain('inference-profile/eu.anthropic.');
    expect(allowJson).toContain(
      ':bedrock:eu-*::foundation-model/anthropic.',
    );
    expect(allowJson).toContain('application-inference-profile/');

    // Application inference profiles are home-region only; a profile in
    // another region could route outside the EU.
    const customProfiles = allows.find(
      (statement) => statement.Sid === 'BedrockInvokeCustomInferenceProfiles',
    );
    expect(customProfiles).toBeDefined();
    const customJson = JSON.stringify(customProfiles.Resource);
    expect(customJson).not.toContain(':bedrock:*:');
    expect(customJson).toContain('application-inference-profile/*');
  });

  test('explicitly denies non-EU inference profiles and foundation models', () => {
    const statements = policyStatements();

    const profileDeny = statements.find(
      (statement) => statement.Sid === 'DenyNonEuInferenceProfiles',
    );
    expect(profileDeny).toBeDefined();
    expect(profileDeny.Effect).toBe('Deny');
    const profileDenyJson = JSON.stringify(profileDeny.Resource);
    for (const prefix of ['us.', 'apac.', 'global.', 'jp.', 'au.', 'in.']) {
      expect(profileDenyJson).toContain(`inference-profile/${prefix}`);
    }
    expect(profileDenyJson).not.toContain('inference-profile/eu.');

    const foundationModelDeny = statements.find(
      (statement) => statement.Sid === 'DenyNonEuFoundationModels',
    );
    expect(foundationModelDeny).toBeDefined();
    expect(foundationModelDeny.Effect).toBe('Deny');
    const foundationModelDenyJson = JSON.stringify(
      foundationModelDeny.Resource,
    );
    for (const regionPrefix of [
      'us-*',
      'ap-*',
      'ca-*',
      'sa-*',
      'me-*',
      'af-*',
    ]) {
      expect(foundationModelDenyJson).toContain(
        `:bedrock:${regionPrefix}::foundation-model/anthropic.`,
      );
    }
    expect(foundationModelDenyJson).not.toContain(
      ':bedrock:eu-*::foundation-model',
    );
  });

  test('keeps gateway audit logs for 400 days with the audit key', () => {
    expectRetainedLogGroup(template, GATEWAY_LOG_GROUP_NAME, 400);
  });

  test('gives the URL-fixer Lambdas 90-day encrypted log groups', () => {
    expectRetainedLogGroup(
      template,
      LAMBDA_LOG_GROUP_NAMES.gatewayUrlFixer,
      90,
    );
    expectRetainedLogGroup(
      template,
      LAMBDA_LOG_GROUP_NAMES.gatewayUrlFixerProvider,
      90,
    );
    expectLambdaFunctionsUseExplicitLogGroups(template);
  });

  test('passes the Express endpoint URL through without adding another scheme', () => {
    const endpointAttribute = {
      'Fn::GetAtt': Match.arrayEquals([
        Match.stringLikeRegexp('GatewayService'),
        'Endpoint',
      ]),
    };
    template.hasResourceProperties('AWS::CloudFormation::CustomResource', {
      realPublicUrl: endpointAttribute,
    });
    template.hasOutput('GatewayEndpoint', { Value: endpointAttribute });
  });

  test('exports the gateway endpoint and service ARN', () => {
    template.hasOutput('GatewayEndpoint', {});
    template.hasOutput('GatewayServiceArn', {});
  });

  test('runs the URL fixer on Node.js 26', () => {
    expectLambdaRuntime(template, 'GatewayUrlFixerFunction');
  });
});
