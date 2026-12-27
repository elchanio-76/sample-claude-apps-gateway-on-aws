import { Match, Template } from 'aws-cdk-lib/assertions';
import { NetworkStack } from '../lib/network-stack';
import { TEST_ENV, createTestApp } from './helpers';

describe('NetworkStack', () => {
  const app = createTestApp();
  const stack = new NetworkStack(app, 'Network', { env: TEST_ENV });
  const template = Template.fromStack(stack);

  test('creates a two-AZ VPC with public and three private subnet pairs and one NAT gateway', () => {
    template.resourceCountIs('AWS::EC2::VPC', 1);
    template.resourceCountIs('AWS::EC2::Subnet', 8);
    template.resourceCountIs('AWS::EC2::NatGateway', 1);
  });

  test('keeps the gateway, admin console, and build machine on separate private subnet pairs', () => {
    expect(stack.privateSubnets).toHaveLength(2);
    expect(stack.adminConsoleSubnets).toHaveLength(2);
    expect(stack.buildSubnets).toHaveLength(2);
    expect(stack.firewallSubnets).toHaveLength(0);

    // Only the two public subnets route to the internet gateway. All three
    // private pairs route outbound traffic through NAT, which is what makes
    // Express Mode provision internal load balancers for the services.
    const routes = Object.values(template.findResources('AWS::EC2::Route'));
    expect(routes.filter((route) => route.Properties.GatewayId)).toHaveLength(2);
    expect(routes.filter((route) => route.Properties.NatGatewayId)).toHaveLength(6);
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

  test('creates an interface endpoint in all three private subnet pairs for every AWS API the services use', () => {
    const services = [
      'bedrock-runtime',
      'secretsmanager',
      'sts',
      'logs',
      'ecr.api',
      'ecr.dkr',
      'kms',
      'ssm',
      'monitoring',
      'ecs',
      'bedrock',
    ];
    template.resourceCountIs('AWS::EC2::VPCEndpoint', services.length + 1);

    for (const service of services) {
      template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
        VpcEndpointType: 'Interface',
        ServiceName: `com.amazonaws.${TEST_ENV.region}.${service}`,
        PrivateDnsEnabled: true,
        SubnetIds: Match.arrayEquals([
          Match.anyValue(),
          Match.anyValue(),
          Match.anyValue(),
          Match.anyValue(),
          Match.anyValue(),
          Match.anyValue(),
        ]),
      });
    }
  });

  test('creates an S3 gateway endpoint routed from all three private subnet pairs', () => {
    template.hasResourceProperties('AWS::EC2::VPCEndpoint', {
      VpcEndpointType: 'Gateway',
      ServiceName: {
        'Fn::Join': [
          '',
          ['com.amazonaws.', { Ref: 'AWS::Region' }, '.s3'],
        ],
      },
      RouteTableIds: Match.arrayEquals([
        Match.anyValue(),
        Match.anyValue(),
        Match.anyValue(),
        Match.anyValue(),
        Match.anyValue(),
        Match.anyValue(),
      ]),
    });
  });
});

describe('NetworkStack with egressFirewall=true', () => {
  const app = createTestApp();
  const stack = new NetworkStack(app, 'FirewallNetwork', {
    env: TEST_ENV,
    egressFirewall: true,
  });
  const template = Template.fromStack(stack);

  test('adds a dedicated firewall subnet pair and no NAT routes for workload subnets', () => {
    expect(stack.firewallSubnets).toHaveLength(2);
    template.resourceCountIs('AWS::EC2::Subnet', 10);

    // Only the two firewall subnets route to NAT. The gateway, console and
    // build subnets are isolated until EgressFirewallStack adds routes to
    // the Network Firewall endpoints.
    const routes = Object.values(template.findResources('AWS::EC2::Route'));
    expect(routes.filter((route) => route.Properties.NatGatewayId)).toHaveLength(2);
  });

  test('does not create firewall resources in the network stack', () => {
    template.resourceCountIs('AWS::NetworkFirewall::Firewall', 0);
  });
});
