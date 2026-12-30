import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Match, Template } from 'aws-cdk-lib/assertions';
import {
  BUILD_EGRESS_DOMAINS,
  ENTRA_IDP_DOMAINS,
  EgressFirewallStack,
} from '../lib/egress-firewall-stack';
import { NETWORK_FIREWALL_LOG_GROUP_NAME } from '../lib/log-group-names';
import { TEST_ENV, createTestApp } from './helpers';

/**
 * Network topology matching NetworkStack with `egressFirewall=true`:
 * workload subnets have no NAT route, and a dedicated firewall subnet pair
 * has NAT egress.
 */
class FirewallFixtureStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly auditKey: kms.Key;

  constructor(scope: cdk.App, id: string) {
    super(scope, id, { env: TEST_ENV });

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        {
          name: 'public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          name: 'private',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
        {
          name: 'admin-console',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
        {
          name: 'build',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
        {
          name: 'firewall',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: 28,
        },
      ],
    });
    this.auditKey = new kms.Key(this, 'AuditKey');
  }
}

describe('EgressFirewallStack', () => {
  const app = createTestApp();
  const fixture = new FirewallFixtureStack(app, 'Fixture');
  const stack = new EgressFirewallStack(app, 'EgressFirewall', {
    env: TEST_ENV,
    vpc: fixture.vpc,
    privateSubnets: fixture.vpc.selectSubnets({ subnetGroupName: 'private' })
      .subnets,
    adminConsoleSubnets: fixture.vpc.selectSubnets({
      subnetGroupName: 'admin-console',
    }).subnets,
    buildSubnets: fixture.vpc.selectSubnets({ subnetGroupName: 'build' }).subnets,
    firewallSubnets: fixture.vpc.selectSubnets({ subnetGroupName: 'firewall' })
      .subnets,
    publicSubnets: fixture.vpc.publicSubnets,
    auditKey: fixture.auditKey,
    oidcIssuer: 'https://example.okta.com/oauth2/default',
    additionalAllowedDomains: ['login.example.com', '.examplecdn.com'],
  });
  const template = Template.fromStack(stack);

  test('creates one firewall per AZ, one policy, two allowlists, and logging', () => {
    template.resourceCountIs('AWS::NetworkFirewall::Firewall', 2);
    template.resourceCountIs('AWS::NetworkFirewall::FirewallPolicy', 1);
    template.resourceCountIs('AWS::NetworkFirewall::RuleGroup', 2);
    template.resourceCountIs('AWS::NetworkFirewall::LoggingConfiguration', 2);
  });

  test('does not depend on CloudFormation conditions for endpoint mapping', () => {
    // Fn::GetAtt/Fn::Split are not valid inside Fn::Equals conditions. One
    // firewall per AZ lets routes use the only endpoint ID directly.
    expect(template.findConditions('*')).toEqual({});
  });

  test('allows IdP domains only from the gateway and admin-console subnets', () => {
    template.hasResourceProperties('AWS::NetworkFirewall::RuleGroup', {
      RuleGroupName: 'claude-gateway-egress-idp',
      Type: 'STATEFUL',
      RuleGroup: {
        RuleVariables: {
          IPSets: {
            HOME_NET: {
              Definition: Match.arrayEquals([
                Match.anyValue(),
                Match.anyValue(),
                Match.anyValue(),
                Match.anyValue(),
              ]),
            },
          },
        },
        RulesSource: {
          RulesSourceList: {
            GeneratedRulesType: 'ALLOWLIST',
            TargetTypes: ['TLS_SNI'],
            Targets: Match.arrayWith([
              ...ENTRA_IDP_DOMAINS,
              'example.okta.com',
              'login.example.com',
              '.examplecdn.com',
            ]),
          },
        },
        StatefulRuleOptions: { RuleOrder: 'STRICT_ORDER' },
      },
    });
  });

  test('allows every host a live image build reaches', () => {
    // Found in the firewall ALERT log on the first live build: ECR Public
    // serves image layers from its CloudFront distribution, and the
    // console image installs its requirements from PyPI.
    for (const host of [
      'downloads.claude.ai',
      'public.ecr.aws',
      'd2glxqk2uabbnd.cloudfront.net',
      'deb.debian.org',
      'security.debian.org',
      'pypi.org',
      'files.pythonhosted.org',
      'cdn.amazonlinux.com',
    ]) {
      expect(BUILD_EGRESS_DOMAINS).toContain(host);
    }
  });

  test('allows the Claude release site only from the build subnets', () => {
    template.hasResourceProperties('AWS::NetworkFirewall::RuleGroup', {
      RuleGroupName: 'claude-gateway-egress-build',
      Type: 'STATEFUL',
      RuleGroup: {
        RulesSource: {
          RulesSourceList: {
            GeneratedRulesType: 'ALLOWLIST',
            TargetTypes: ['HTTP_HOST', 'TLS_SNI'],
            Targets: Match.arrayWith(BUILD_EGRESS_DOMAINS),
          },
        },
        StatefulRuleOptions: { RuleOrder: 'STRICT_ORDER' },
      },
    });
  });

  test('drops established flows no allowlist passes, after the handshake', () => {
    // drop_strict would drop the TCP SYN before the TLS SNI or HTTP Host
    // exists, so no domain-list rule could ever match (live finding).
    template.hasResourceProperties('AWS::NetworkFirewall::FirewallPolicy', {
      FirewallPolicy: {
        StatelessDefaultActions: ['aws:forward_to_sfe'],
        StatelessFragmentDefaultActions: ['aws:forward_to_sfe'],
        StatefulEngineOptions: { RuleOrder: 'STRICT_ORDER' },
        StatefulDefaultActions: [
          'aws:drop_established',
          'aws:alert_established',
        ],
        StatefulRuleGroupReferences: Match.arrayWith([
          Match.objectLike({ Priority: 100 }),
          Match.objectLike({ Priority: 200 }),
        ]),
      },
    });
  });

  test('creates one endpoint per AZ with teardown-friendly protection settings', () => {
    template.hasResourceProperties('AWS::NetworkFirewall::Firewall', {
      FirewallName: 'claude-gateway-egress',
      DeleteProtection: false,
      SubnetChangeProtection: false,
      FirewallPolicyChangeProtection: false,
      SubnetMappings: [
        Match.objectLike({ SubnetId: Match.anyValue() }),
      ],
    });
    template.hasResourceProperties('AWS::NetworkFirewall::Firewall', {
      FirewallName: 'claude-gateway-egress-2',
      SubnetMappings: [
        Match.objectLike({ SubnetId: Match.anyValue() }),
      ],
    });
  });

  test('routes workload default traffic and NAT return traffic through firewall endpoints', () => {
    const routes = Object.values(template.findResources('AWS::EC2::Route'));
    const firewallRoutes = routes.filter(
      (route) => route.Properties.VpcEndpointId !== undefined,
    );

    // Six workload default routes plus one return route per workload
    // subnet in each of the two public route tables.
    expect(firewallRoutes).toHaveLength(18);
    expect(
      firewallRoutes.filter(
        (route) => route.Properties.DestinationCidrBlock === '0.0.0.0/0',
      ),
    ).toHaveLength(6);
  });

  test('encrypts 400-day firewall logs with the audit key', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: NETWORK_FIREWALL_LOG_GROUP_NAME,
      RetentionInDays: 400,
      KmsKeyId: Match.anyValue(),
    });
    template.hasResourceProperties(
      'AWS::NetworkFirewall::LoggingConfiguration',
      {
        LoggingConfiguration: {
          LogDestinationConfigs: Match.arrayWith([
            Match.objectLike({
              LogType: 'ALERT',
              LogDestinationType: 'CloudWatchLogs',
            }),
            Match.objectLike({
              LogType: 'FLOW',
              LogDestinationType: 'CloudWatchLogs',
            }),
          ]),
        },
      },
    );
  });
});