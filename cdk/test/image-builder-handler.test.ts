import {
  BuilderDeps,
  BuilderEvent,
  BuilderProperties,
  RESERVE_MS,
  buildCommands,
  createHandler,
  isInstanceProfilePropagationError,
} from '../lib/lambda/image-builder';

// Unit tests for the image-builder custom resource handler. The SDK
// clients are replaced by fakes that dispatch on the command class name,
// and time is simulated, so the race-condition paths run in milliseconds.

const PROPS: BuilderProperties = {
  stackName: 'ClaudeGatewayBuildMachineStack',
  amiId: 'ami-0123456789abcdef0',
  subnetId: 'subnet-build',
  securityGroupId: 'sg-build',
  instanceProfileArn: 'arn:aws:iam::123456789012:instance-profile/build',
  region: 'eu-central-1',
  accountId: '123456789012',
  gatewaySourceBucket: 'assets',
  gatewaySourceKey: 'gateway.zip',
  adminConsoleSourceBucket: 'assets',
  adminConsoleSourceKey: 'console.zip',
  gatewayRepoUri: '123456789012.dkr.ecr.eu-central-1.amazonaws.com/gateway',
  adminConsoleRepoUri: '123456789012.dkr.ecr.eu-central-1.amazonaws.com/console',
  gatewayRepoName: 'gateway',
  adminConsoleRepoName: 'console',
  gatewayImageTag: `gateway-${'a'.repeat(64)}`,
  adminConsoleImageTag: `console-${'b'.repeat(64)}`,
};

const GATEWAY_DIGEST = `sha256:${'1'.repeat(64)}`;
const CONSOLE_DIGEST = `sha256:${'2'.repeat(64)}`;
const SUCCESS_OUTPUT = `GATEWAY_DIGEST=${GATEWAY_DIGEST}\nADMIN_CONSOLE_DIGEST=${CONSOLE_DIGEST}\n`;

type Handler = (command: { input: any }) => any;

interface Harness {
  deps: BuilderDeps;
  calls: Array<{ name: string; input: any }>;
  clock: { now: number };
  terminationWaits: string[][];
}

function harness(handlers: Record<string, Handler>): Harness {
  const calls: Harness['calls'] = [];
  const clock = { now: 0 };
  const terminationWaits: string[][] = [];
  const send = async (command: unknown) => {
    const name = (command as object).constructor.name;
    const input = (command as { input: unknown }).input;
    calls.push({ name, input });
    const handler = handlers[name];
    if (!handler) {
      throw new Error(`Unexpected SDK call ${name}`);
    }
    return handler({ input });
  };
  return {
    calls,
    clock,
    terminationWaits,
    deps: {
      ec2: { send },
      ssm: { send },
      sleep: async (ms) => {
        clock.now += ms;
      },
      now: () => clock.now,
      waitForTermination: async (ids) => {
        terminationWaits.push(ids);
      },
    },
  };
}

const context = (remainingMs = 15 * 60_000) => ({
  getRemainingTimeInMillis: () => remainingMs,
});

const createEvent: BuilderEvent = { RequestType: 'Create', ResourceProperties: PROPS };

const happyHandlers = (overrides: Record<string, Handler> = {}): Record<string, Handler> => ({
  RunInstancesCommand: () => ({ Instances: [{ InstanceId: 'i-build' }] }),
  DescribeInstanceInformationCommand: () => ({
    InstanceInformationList: [{ PingStatus: 'Online' }],
  }),
  SendCommandCommand: () => ({ Command: { CommandId: 'cmd-1' } }),
  GetCommandInvocationCommand: () => ({ Status: 'Success', StandardOutputContent: SUCCESS_OUTPUT }),
  TerminateInstancesCommand: () => ({}),
  ...overrides,
});

describe('image-builder handler', () => {
  test('builds, returns digest URIs, and terminates the instance', async () => {
    const h = harness(happyHandlers());
    const result = await createHandler(h.deps)(createEvent, context());
    expect(result).toEqual({
      PhysicalResourceId: 'image-builder-ClaudeGatewayBuildMachineStack',
      Data: {
        GatewayImageUri: `${PROPS.gatewayRepoUri}@${GATEWAY_DIGEST}`,
        AdminConsoleImageUri: `${PROPS.adminConsoleRepoUri}@${CONSOLE_DIGEST}`,
      },
    });
    const run = h.calls.find((c) => c.name === 'RunInstancesCommand')!.input;
    expect(run.NetworkInterfaces[0].AssociatePublicIpAddress).toBe(false);
    expect(run.MetadataOptions.HttpTokens).toBe('required');
    expect(run.InstanceInitiatedShutdownBehavior).toBe('terminate');
    expect(h.calls.at(-1)).toEqual({
      name: 'TerminateInstancesCommand',
      input: { InstanceIds: ['i-build'] },
    });
  });

  test('retries RunInstances while the new instance profile propagates', async () => {
    let attempts = 0;
    const h = harness(happyHandlers({
      RunInstancesCommand: () => {
        attempts += 1;
        if (attempts < 3) {
          const error = new Error(
            "Value (arn:aws:iam::123456789012:instance-profile/build) for parameter iamInstanceProfile.arn is invalid. Invalid IAM Instance Profile ARN",
          );
          error.name = 'InvalidParameterValue';
          throw error;
        }
        return { Instances: [{ InstanceId: 'i-build' }] };
      },
    }));
    await createHandler(h.deps)(createEvent, context());
    expect(attempts).toBe(3);
  });

  test('does not retry unrelated RunInstances errors', async () => {
    let attempts = 0;
    const h = harness(happyHandlers({
      RunInstancesCommand: () => {
        attempts += 1;
        const error = new Error('We currently do not have sufficient t3.small capacity');
        error.name = 'InsufficientInstanceCapacity';
        throw error;
      },
    }));
    await expect(createHandler(h.deps)(createEvent, context())).rejects.toThrow('capacity');
    expect(attempts).toBe(1);
  });

  test('passes an execution timeout that ends before the Lambda budget', async () => {
    const h = harness(happyHandlers());
    await createHandler(h.deps)(createEvent, context(15 * 60_000));
    const send = h.calls.find((c) => c.name === 'SendCommandCommand')!.input;
    const executionSeconds = Number(send.Parameters.executionTimeout[0]);
    expect(executionSeconds).toBeGreaterThan(0);
    expect(executionSeconds * 1000).toBeLessThanOrEqual(15 * 60_000 - RESERVE_MS);
    expect(send.Parameters.commands).toEqual(buildCommands(PROPS));
  });

  test('fails with the build-log tail, and still terminates, when the build overruns', async () => {
    let commandCount = 0;
    const h = harness(happyHandlers({
      SendCommandCommand: () => {
        commandCount += 1;
        return { Command: { CommandId: `cmd-${commandCount}` } };
      },
      GetCommandInvocationCommand: ({ input }) =>
        input.CommandId === 'cmd-1'
          ? { Status: 'InProgress' }
          : { Status: 'Success', StandardOutputContent: '== /tmp/gateway-build.log\nERROR: failed to resolve public.ecr.aws' },
    }));
    await expect(createHandler(h.deps)(createEvent, context())).rejects.toThrow(
      /did not finish within the Lambda time budget[\s\S]*public\.ecr\.aws/,
    );
    // The fake clock never passed the Lambda budget minus the reserve.
    expect(h.clock.now).toBeLessThan(15 * 60_000);
    expect(h.calls.at(-1)!.name).toBe('TerminateInstancesCommand');
  });

  test('reports a failed command with the end of its output', async () => {
    const h = harness(happyHandlers({
      GetCommandInvocationCommand: () => ({
        Status: 'Failed',
        StandardOutputContent: 'ERROR: failed to fetch layer from d2glxqk2uabbnd.cloudfront.net',
        StandardErrorContent: 'x'.repeat(5000) + 'curl: (28) Operation timed out',
      }),
    }));
    const rejection = createHandler(h.deps)(createEvent, context());
    await expect(rejection).rejects.toThrow(/Command failed \(Failed\)[\s\S]*cloudfront\.net[\s\S]*Operation timed out$/);
    await expect(rejection).rejects.toThrow(/truncated/);
    expect(h.calls.at(-1)!.name).toBe('TerminateInstancesCommand');
  });

  test('fails if the instance never registers with SSM', async () => {
    const h = harness(happyHandlers({
      DescribeInstanceInformationCommand: () => ({ InstanceInformationList: [] }),
    }));
    await expect(createHandler(h.deps)(createEvent, context())).rejects.toThrow(
      'did not register with SSM',
    );
    expect(h.calls.at(-1)!.name).toBe('TerminateInstancesCommand');
  });

  test('on Delete, terminates leftover build instances and waits for them', async () => {
    const h = harness({
      DescribeInstancesCommand: () => ({
        Reservations: [{ Instances: [{ InstanceId: 'i-left' }] }],
      }),
      TerminateInstancesCommand: () => ({}),
    });
    const result = await createHandler(h.deps)(
      { RequestType: 'Delete', PhysicalResourceId: 'image-builder-x', ResourceProperties: PROPS },
      context(),
    );
    expect(result).toEqual({ PhysicalResourceId: 'image-builder-x' });
    const describe = h.calls.find((c) => c.name === 'DescribeInstancesCommand')!.input;
    expect(describe.Filters[0]).toEqual({
      Name: 'tag:claude-gateway-build-machine',
      Values: [PROPS.stackName],
    });
    expect(h.terminationWaits).toEqual([['i-left']]);
  });

  test('recognizes instance-profile propagation errors only', () => {
    expect(isInstanceProfilePropagationError(
      new Error('Value (x) for parameter iamInstanceProfile.name is invalid. Invalid IAM Instance Profile name'),
    )).toBe(true);
    expect(isInstanceProfilePropagationError(new Error('InsufficientInstanceCapacity'))).toBe(false);
  });
});

describe('image-builder commands', () => {
  const commands = buildCommands(PROPS).join('\n');

  test('keeps the shutdown backstop and digest markers', () => {
    expect(commands).toContain('sudo shutdown -h +20');
    expect(commands).toContain('aws ecr describe-images');
    expect(commands).toContain('echo "GATEWAY_DIGEST=$gateway_digest"');
    expect(commands).toContain('echo "ADMIN_CONSOLE_DIGEST=$console_digest"');
  });

  test('builds each image only when its immutable tag does not exist yet', () => {
    expect(commands).toContain(`--image-ids imageTag=${PROPS.gatewayImageTag}`);
    expect(commands).toContain(`--image-ids imageTag=${PROPS.adminConsoleImageTag}`);
    expect(commands).toContain('if [ -z "$gateway_digest" ] || [ "$gateway_digest" = "None" ]; then');
    expect(commands).toContain(`sudo docker push ${PROPS.gatewayRepoUri}:${PROPS.gatewayImageTag}`);
  });
});
