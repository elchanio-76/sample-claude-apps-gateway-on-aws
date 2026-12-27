/**
 * Emulator-backed test for PLAN 0.10.
 *
 * Exercises the ECS Express Gateway control plane with the same capacity
 * profiles the CDK stack uses. The emulator does not run tasks, so it
 * cannot prove AZ spread, ALB health checking, /readyz behavior, or CLI
 * failover; those remain live checks in docs/03-verify.md.
 *
 * This file is skipped during the normal offline `npm test` run; run it
 * with:
 *
 *   AWS_EMULATOR=1 NODE_EXTRA_CA_CERTS=$HOME/.aws/emulator/9297/ca.pem \
 *     bash -c 'set -a; . ~/.aws/emulator/9297.env; set +a; \
 *     npx jest test/emulator-gateway-capacity.test.ts --runInBand'
 */
import {
  CreateSubnetCommand,
  CreateVpcCommand,
  DeleteSubnetCommand,
  DeleteVpcCommand,
  EC2Client,
} from '@aws-sdk/client-ec2';
import {
  CreateExpressGatewayServiceCommand,
  DeleteExpressGatewayServiceCommand,
  DescribeExpressGatewayServiceCommand,
  ECSClient,
  UpdateExpressGatewayServiceCommand,
} from '@aws-sdk/client-ecs';
import {
  GATEWAY_DEFAULT_SCALING,
  GATEWAY_HA_SCALING,
  GATEWAY_HEALTH_CHECK_PATH,
} from '../lib/gateway-stack';

const runAgainstEmulator = process.env.AWS_EMULATOR === '1';
const describeEmulator = runAgainstEmulator ? describe : describe.skip;

const region = process.env.AWS_REGION ?? 'us-east-1';
const ec2 = new EC2Client({ region });
const ecs = new ECSClient({ region });
const serviceName = `emulator-capacity-${Date.now()}`;

const created = {
  vpcId: undefined as string | undefined,
  subnetIds: [] as string[],
  serviceArn: undefined as string | undefined,
};

async function ignore<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch {
    return undefined;
  }
}

describeEmulator('Gateway capacity against AWS Emulator', () => {
  beforeAll(async () => {
    const vpc = await ec2.send(
      new CreateVpcCommand({ CidrBlock: '10.98.0.0/16' }),
    );
    created.vpcId = vpc.Vpc?.VpcId;
    expect(created.vpcId).toBeDefined();

    for (const [cidr, az] of [
      ['10.98.0.0/24', 'us-east-1a'],
      ['10.98.1.0/24', 'us-east-1b'],
    ]) {
      const subnet = await ec2.send(
        new CreateSubnetCommand({
          VpcId: created.vpcId,
          CidrBlock: cidr,
          AvailabilityZone: az,
        }),
      );
      const subnetId = subnet.Subnet?.SubnetId;
      expect(subnetId).toBeDefined();
      created.subnetIds.push(subnetId!);
    }

    const response = await ecs.send(
      new CreateExpressGatewayServiceCommand({
        serviceName,
        executionRoleArn: 'arn:aws:iam::123456789012:role/emulator-execution',
        taskRoleArn: 'arn:aws:iam::123456789012:role/emulator-task',
        infrastructureRoleArn:
          'arn:aws:iam::123456789012:role/emulator-infrastructure',
        cpu: '1024',
        memory: '2048',
        healthCheckPath: GATEWAY_HEALTH_CHECK_PATH,
        networkConfiguration: {
          subnets: created.subnetIds,
          securityGroups: [],
        },
        scalingTarget: GATEWAY_HA_SCALING,
        primaryContainer: {
          image: 'public.ecr.aws/nginx/nginx:latest',
          containerPort: 8080,
        },
      }),
    );
    created.serviceArn = response.service?.serviceArn;
    expect(created.serviceArn).toBeDefined();
  }, 120000);

  afterAll(async () => {
    if (created.serviceArn) {
      await ignore(
        ecs.send(
          new DeleteExpressGatewayServiceCommand({
            serviceArn: created.serviceArn,
          }),
        ),
      );
    }
    for (const subnetId of created.subnetIds) {
      await ignore(ec2.send(new DeleteSubnetCommand({ SubnetId: subnetId })));
    }
    if (created.vpcId) {
      await ignore(ec2.send(new DeleteVpcCommand({ VpcId: created.vpcId })));
    }
  }, 120000);

  test('stores the HA profile and store-aware health check on both subnets', async () => {
    const response = await ecs.send(
      new DescribeExpressGatewayServiceCommand({
        serviceArn: created.serviceArn,
      }),
    );
    const configuration = response.service?.activeConfigurations?.[0];

    expect(configuration?.healthCheckPath).toBe(GATEWAY_HEALTH_CHECK_PATH);
    expect(configuration?.scalingTarget).toMatchObject(GATEWAY_HA_SCALING);
    expect(configuration?.networkConfiguration?.subnets).toEqual(
      expect.arrayContaining(created.subnetIds),
    );
  });

  test('switches the same service to the default burst profile', async () => {
    await ecs.send(
      new UpdateExpressGatewayServiceCommand({
        serviceArn: created.serviceArn!,
        scalingTarget: GATEWAY_DEFAULT_SCALING,
        healthCheckPath: GATEWAY_HEALTH_CHECK_PATH,
      }),
    );

    const response = await ecs.send(
      new DescribeExpressGatewayServiceCommand({
        serviceArn: created.serviceArn,
      }),
    );
    const configuration = response.service?.activeConfigurations?.[0];

    expect(configuration?.healthCheckPath).toBe(GATEWAY_HEALTH_CHECK_PATH);
    expect(configuration?.scalingTarget).toMatchObject(
      GATEWAY_DEFAULT_SCALING,
    );
  });
});
