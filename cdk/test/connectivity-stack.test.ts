import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as kms from 'aws-cdk-lib/aws-kms';
import { ConnectivityMode, ConnectivityStack } from '../lib/connectivity-stack';
import {
  LAMBDA_LOG_GROUP_NAMES,
  S2S_VPN_TUNNEL_LOG_GROUP_NAME,
} from '../lib/log-group-names';
import {
  FixtureStack,
  TEST_ENV,
  createTestApp,
  expectLambdaFunctionsUseExplicitLogGroups,
  expectRetainedLogGroup,
} from './helpers';

const ON_PREM_CIDRS = ['10.20.0.0/16', '10.30.0.0/16'];

interface BuildOverrides {
  readonly onPremCidrs?: string[];
  readonly customerGatewayIp?: string;
  readonly customerGatewayAsn?: number;
  readonly staticRoutes?: boolean;
  readonly transitGatewayId?: string;
  readonly resolverInbound?: boolean;
}

function buildConnectivity(
  mode: ConnectivityMode,
  overrides: BuildOverrides = {},
): { stack: ConnectivityStack; template: Template } {
  const app = createTestApp();
  const fixture = new FixtureStack(app, 'Fixture');
  const keys = new cdk.Stack(app, 'Keys', { env: TEST_ENV });
  const stack = new ConnectivityStack(app, 'Connectivity', {
    env: TEST_ENV,
    vpc: fixture.vpc,
    privateSubnets: fixture.vpc.privateSubnets,
    adminConsoleSubnets: fixture.vpc.privateSubnets,
    platformKey: new kms.Key(keys, 'PlatformKey'),
    auditKey: new kms.Key(keys, 'AuditKey'),
    mode,
    ...overrides,
  });
  return { stack, template: Template.fromStack(stack) };
}

describe('ConnectivityStack', () => {
  test('none creates no connectivity resources', () => {
    const { template } = buildConnectivity('none');

    template.resourceCountIs('AWS::EC2::VPNConnection', 0);
    template.resourceCountIs('AWS::EC2::VPNGateway', 0);
    template.resourceCountIs('AWS::EC2::CustomerGateway', 0);
    template.resourceCountIs('AWS::EC2::TransitGatewayVpcAttachment', 0);
    template.resourceCountIs('AWS::EC2::NetworkAcl', 0);
    template.resourceCountIs('AWS::EC2::SecurityGroup', 0);
    template.hasOutput('ConnectivityMode', { Value: 'none' });
  });

  test('s2s-vpn creates a customer gateway, virtual private gateway, and two-tunnel VPN', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      customerGatewayAsn: 65000,
    });

    template.resourceCountIs('AWS::EC2::CustomerGateway', 1);
    template.resourceCountIs('AWS::EC2::VPNGateway', 1);
    template.resourceCountIs('AWS::EC2::VPCGatewayAttachment', 1);
    template.resourceCountIs('AWS::EC2::VPNConnection', 1);
    template.hasResourceProperties('AWS::EC2::CustomerGateway', {
      IpAddress: '203.0.113.10',
      BgpAsn: 65000,
      Type: 'ipsec.1',
    });
    template.hasResourceProperties('AWS::EC2::VPNConnection', {
      Type: 'ipsec.1',
      StaticRoutesOnly: false,
    });
  });

  test('s2s-vpn hardens both tunnels to IKEv2, GCM, SHA-384+, and DH group 20+', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      customerGatewayAsn: 65000,
    });

    const connections = Object.values(template.findResources('AWS::EC2::VPNConnection'));
    const tunnels = connections[0].Properties.VpnTunnelOptionsSpecifications;
    expect(tunnels).toHaveLength(2);

    for (const tunnel of tunnels) {
      expect(tunnel.IKEVersions).toEqual([{ Value: 'ikev2' }]);
      expect(tunnel.Phase1EncryptionAlgorithms).toEqual([{ Value: 'AES256-GCM-16' }]);
      expect(tunnel.Phase2EncryptionAlgorithms).toEqual([{ Value: 'AES256-GCM-16' }]);
      expect(tunnel.Phase1IntegrityAlgorithms).toEqual(expect.arrayContaining([{ Value: 'SHA2-384' }]));
      expect(tunnel.Phase2IntegrityAlgorithms).toEqual(expect.arrayContaining([{ Value: 'SHA2-384' }]));
      expect(tunnel.Phase1DHGroupNumbers.every((group: { Value: number }) => group.Value >= 20)).toBe(true);
      expect(tunnel.Phase2DHGroupNumbers.every((group: { Value: number }) => group.Value >= 20)).toBe(true);

      const preSharedKey = JSON.stringify(tunnel.PreSharedKey);
      expect(preSharedKey).toContain('resolve:secretsmanager');
      expect(preSharedKey).toContain('SecretString:preSharedKey');
    }
  });

  test('s2s-vpn encrypts generated PSK secrets with the platform key', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      customerGatewayAsn: 65000,
    });

    const secrets = Object.values(template.findResources('AWS::SecretsManager::Secret'));
    expect(secrets).toHaveLength(2);
    for (const secret of secrets) {
      expect(secret.Properties.KmsKeyId).toBeDefined();
      expect(secret.Properties.GenerateSecretString).toMatchObject({
        GenerateStringKey: 'preSharedKey',
        PasswordLength: 64,
        ExcludeNumbers: true,
        ExcludePunctuation: true,
      });
    }
  });

  test('s2s-vpn enables KMS-encrypted 400-day tunnel logging and per-tunnel alarms', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      customerGatewayAsn: 65000,
    });

    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: S2S_VPN_TUNNEL_LOG_GROUP_NAME,
      RetentionInDays: 400,
      KmsKeyId: Match.anyValue(),
    });
    template.hasResource('AWS::Logs::LogGroup', {
      DeletionPolicy: 'RetainExceptOnCreate',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        LogGroupName: S2S_VPN_TUNNEL_LOG_GROUP_NAME,
        RetentionInDays: 400,
      },
    });
    template.hasResourceProperties('AWS::Logs::ResourcePolicy', {
      PolicyName: 'claude-gateway-s2s-vpn-log-delivery',
    });
    template.resourceCountIs('AWS::CloudWatch::Alarm', 2);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'AWS/VPN',
      MetricName: 'TunnelState',
      ComparisonOperator: 'LessThanThreshold',
      Threshold: 1,
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
    });
  });

  test('s2s-vpn creates the VPN only after its log group and delivery policy', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      customerGatewayAsn: 65000,
    });
    const policyIds = Object.keys(template.findResources('AWS::Logs::ResourcePolicy'));
    const logGroupIds = Object.keys(
      template.findResources('AWS::Logs::LogGroup', {
        Properties: { LogGroupName: S2S_VPN_TUNNEL_LOG_GROUP_NAME },
      }),
    );
    expect(policyIds).toHaveLength(1);
    expect(logGroupIds).toHaveLength(1);
    const vpn = Object.values(template.findResources('AWS::EC2::VPNConnection'))[0];
    expect(vpn.DependsOn).toEqual(expect.arrayContaining([...policyIds, ...logGroupIds]));
  });

  test('gives the tunnel-telemetry Lambda a 90-day encrypted log group', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      customerGatewayAsn: 65000,
    });
    expectRetainedLogGroup(
      template,
      LAMBDA_LOG_GROUP_NAMES.vpnTunnelTelemetry,
      90,
    );
    expectLambdaFunctionsUseExplicitLogGroups(template);
  });
  test('s2s-vpn propagates dynamic routes to both private route tables', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      customerGatewayAsn: 65000,
    });

    // The fixture supplies the same gateway pair for both route-table
    // lists, so the two unique route tables get one propagation each.
    template.resourceCountIs('AWS::EC2::VPNGatewayRoutePropagation', 2);
    template.resourceCountIs('AWS::EC2::VPNConnectionRoute', 0);
  });

  test('s2s-vpn static mode creates VPN routes and route-table routes without propagation', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      staticRoutes: true,
    });

    template.hasResourceProperties('AWS::EC2::VPNConnection', {
      StaticRoutesOnly: true,
    });
    template.resourceCountIs('AWS::EC2::VPNConnectionRoute', 2);
    template.resourceCountIs('AWS::EC2::VPNGatewayRoutePropagation', 0);
    template.resourceCountIs('AWS::EC2::Route', 4);
  });

  test('on-premises CIDRs drive the additional security group and NACL rules', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      customerGatewayAsn: 65000,
    });

    template.hasResourceProperties('AWS::EC2::SecurityGroup', {
      SecurityGroupIngress: Match.arrayWith([
        Match.objectLike({
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
          CidrIp: '10.20.0.0/16',
        }),
        Match.objectLike({
          IpProtocol: 'tcp',
          FromPort: 443,
          ToPort: 443,
          CidrIp: '10.30.0.0/16',
        }),
      ]),
    });
    template.resourceCountIs('AWS::EC2::NetworkAcl', 2);
    template.hasResourceProperties('AWS::EC2::NetworkAclEntry', {
      CidrBlock: '10.20.0.0/16',
      Egress: false,
      Protocol: 6,
      PortRange: { From: 443, To: 443 },
      RuleAction: 'allow',
    });
  });

  test('tgw attaches the VPC and routes every on-premises CIDR to the transit gateway', () => {
    const { template } = buildConnectivity('tgw', {
      onPremCidrs: ON_PREM_CIDRS,
      transitGatewayId: 'tgw-0123456789abcdef0',
    });

    template.resourceCountIs('AWS::EC2::TransitGatewayVpcAttachment', 1);
    template.hasResourceProperties('AWS::EC2::TransitGatewayVpcAttachment', {
      TransitGatewayId: 'tgw-0123456789abcdef0',
      SubnetIds: Match.arrayEquals([Match.anyValue(), Match.anyValue()]),
    });
    template.resourceCountIs('AWS::EC2::Route', 4);
    template.hasResourceProperties('AWS::EC2::Route', {
      DestinationCidrBlock: '10.20.0.0/16',
      TransitGatewayId: 'tgw-0123456789abcdef0',
    });
    template.resourceCountIs('AWS::EC2::VPNConnection', 0);
    template.resourceCountIs('AWS::EC2::VPNGateway', 0);
  });

  test('optional inbound DNS creates a resolver endpoint and DNS NACL rules', () => {
    const { template } = buildConnectivity('s2s-vpn', {
      onPremCidrs: ON_PREM_CIDRS,
      customerGatewayIp: '203.0.113.10',
      customerGatewayAsn: 65000,
      resolverInbound: true,
    });

    template.resourceCountIs('AWS::Route53Resolver::ResolverEndpoint', 1);
    template.hasResourceProperties('AWS::Route53Resolver::ResolverEndpoint', {
      Direction: 'INBOUND',
      IpAddresses: Match.arrayEquals([
        Match.objectLike({ SubnetId: Match.anyValue() }),
        Match.objectLike({ SubnetId: Match.anyValue() }),
      ]),
    });
    template.hasResourceProperties('AWS::EC2::NetworkAclEntry', {
      CidrBlock: '10.20.0.0/16',
      Egress: false,
      Protocol: 17,
      PortRange: { From: 53, To: 53 },
      RuleAction: 'allow',
    });
  });

  test('rejects missing mode-specific inputs', () => {
    expect(() =>
      buildConnectivity('s2s-vpn', {
        customerGatewayIp: '203.0.113.10',
        customerGatewayAsn: 65000,
      }),
    ).toThrow(/onPremCidrs is required/);
    expect(() =>
      buildConnectivity('s2s-vpn', {
        onPremCidrs: ON_PREM_CIDRS,
        customerGatewayIp: '203.0.113.10',
      }),
    ).toThrow(/customerGatewayAsn is required/);
    expect(() =>
      buildConnectivity('tgw', {
        onPremCidrs: ON_PREM_CIDRS,
      }),
    ).toThrow(/transitGatewayId is required/);
  });
});
