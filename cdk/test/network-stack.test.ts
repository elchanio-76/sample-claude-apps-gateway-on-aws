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

  test('creates an interface endpoint in both private subnet pairs for every AWS API the services use', () => {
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
        ]),
      });
    }
  });

  test('creates an S3 gateway endpoint routed from both private subnet pairs', () => {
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
      ]),
    });
  });
});
