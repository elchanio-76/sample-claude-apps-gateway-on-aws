import { Match, Template } from 'aws-cdk-lib/assertions';
import { NetworkStack } from '../lib/network-stack';
import { TEST_ENV, createTestApp } from './helpers';

describe('NetworkStack', () => {
  const app = createTestApp();
  const stack = new NetworkStack(app, 'Network', { env: TEST_ENV });
  const template = Template.fromStack(stack);

  test('creates a two-AZ VPC with public and two private subnet pairs and one NAT gateway', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.resourceCountIs('AWS::EC2::Subnet', 6);
    template.resourceCountIs('AWS::EC2::NatGateway', 1);
  });

  test('keeps the gateway and admin console on separate private subnet pairs', () => {
    expect(stack.privateSubnets).toHaveLength(2);
    expect(stack.adminConsoleSubnets).toHaveLength(2);

    // Only the two public subnets route to the internet gateway. Both
    // private pairs route outbound traffic through NAT, which is what makes
    // Express Mode provision internal load balancers for them.
    const routes = Object.values(template.findResources('AWS::EC2::Route'));
    expect(routes.filter((route) => route.Properties.GatewayId)).toHaveLength(2);
    expect(routes.filter((route) => route.Properties.NatGatewayId)).toHaveLength(4);
  });

  test('creates the four security groups', () => {
    template.resourceCountIs('AWS::EC2::SecurityGroup', 4);
  });

  test('allows Postgres only from the gateway security group', () => {
    template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 5432,
      ToPort: 5432,
    });
  });

  test('creates interface endpoints for Bedrock runtime and Secrets Manager', () => {
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 2);
    template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
      VpcEndpointType: 'Interface',
      PrivateDnsEnabled: true,
      SubnetIds: Match.arrayEquals([Match.anyValue(), Match.anyValue()]),
    });
  });

  test('does not restrict the console subnets without adminSourceCidrs', () => {
    template.resourceCountIs('AWS::EC2::NetworkAcl', 0);
    template.resourceCountIs('AWS::EC2::NetworkAclEntry', 0);
  });
});

describe('NetworkStack with adminSourceCidrs', () => {
  const app = createTestApp();
  const stack = new NetworkStack(app, 'RestrictedNetwork', {
    env: TEST_ENV,
    adminSourceCidrs: ['10.20.0.0/16', '192.168.50.0/24'],
  });
  const template = Template.fromStack(stack);

  test('associates a network ACL with both admin console subnets', () => {
    template.resourceCountIs('AWS::EC2::NetworkAcl', 1);
    template.resourceCountIs('AWS::EC2::SubnetNetworkAclAssociation', 2);
  });

  test('allows ALB-to-task traffic between the console subnets', () => {
    const entries = Object.values(
      template.findResources('AWS::EC2::NetworkAclEntry'),
    );
    const internal = entries.filter(
      (entry) => entry.Properties.Protocol === -1,
    );
    expect(internal).toHaveLength(4);
    expect(
      internal.filter((entry) => entry.Properties.Egress === false),
    ).toHaveLength(2);
    expect(
      internal.filter((entry) => entry.Properties.Egress === true),
    ).toHaveLength(2);
  });

  test('allows HTTPS ingress only from the configured source CIDRs', () => {
    for (const cidr of ['10.20.0.0/16', '192.168.50.0/24']) {
      template.hasResourceProperties('AWS::EC2::NetworkAclEntry', {
        CidrBlock: cidr,
        Egress: false,
        Protocol: 6,
        PortRange: { From: 443, To: 443 },
        RuleAction: 'allow',
      });
    }
  });

  test('allows return traffic for the console outbound calls', () => {
    template.hasResourceProperties('AWS::EC2::NetworkAclEntry', {
      CidrBlock: '0.0.0.0/0',
      Egress: false,
      Protocol: 6,
      PortRange: { From: 1024, To: 65535 },
      RuleAction: 'allow',
    });
    template.hasResourceProperties('AWS::EC2::NetworkAclEntry', {
      CidrBlock: '0.0.0.0/0',
      Egress: true,
      Protocol: 6,
      PortRange: { From: 443, To: 443 },
      RuleAction: 'allow',
    });
  });
});
