import {
  latestConfiguration,
  patchServiceEnvironment,
} from '../lib/lambda/express-service-env';

// Unit tests for the URL fixers' shared ECS Express read-modify-write.

const SERVICE_ARN = 'arn:aws:ecs:eu-central-1:123456789012:service/default/gw';
const REAL_URL = 'https://gw-abc.ecs.eu-central-1.on.aws';

function container(publicUrl: string, image = 'repo@sha256:new') {
  return {
    image,
    containerPort: 8080,
    awsLogsConfiguration: { logGroup: '/claude-gateway/gateway', logStreamPrefix: 'ecs' },
    environment: [
      { name: 'GATEWAY_PUBLIC_URL', value: publicUrl },
      { name: 'AVAILABLE_MODELS_RAW', value: '[claude-sonnet-4-6]' },
    ],
    secrets: [{ name: 'GATEWAY_JWT_SECRET', valueFrom: 'arn:secret' }],
  };
}

function fakeClient(describe: () => unknown, update: (input: any) => unknown = () => ({})) {
  const updates: any[] = [];
  return {
    updates,
    send: async (command: unknown) => {
      const name = (command as object).constructor.name;
      const input = (command as { input: any }).input;
      if (name === 'DescribeExpressGatewayServiceCommand') {
        return describe();
      }
      if (name === 'UpdateExpressGatewayServiceCommand') {
        updates.push(input);
        return update(input);
      }
      throw new Error(`Unexpected ${name}`);
    },
  };
}

const noSleep = { sleep: async () => undefined, retryDelayMs: 0 };

describe('patchServiceEnvironment', () => {
  test('sends the whole container back with only the variable changed', async () => {
    const client = fakeClient(() => ({
      service: { activeConfigurations: [{ createdAt: new Date(1), primaryContainer: container('https://placeholder.invalid') }] },
    }));
    const result = await patchServiceEnvironment(client, SERVICE_ARN, 'GATEWAY_PUBLIC_URL', REAL_URL, noSleep);
    expect(result).toBe('updated');
    expect(client.updates).toHaveLength(1);
    const sent = client.updates[0].primaryContainer;
    // Preserving awsLogsConfiguration keeps the logs on the audit-key group.
    expect(sent.awsLogsConfiguration).toEqual({ logGroup: '/claude-gateway/gateway', logStreamPrefix: 'ecs' });
    expect(sent.secrets).toEqual([{ name: 'GATEWAY_JWT_SECRET', valueFrom: 'arn:secret' }]);
    expect(sent.environment).toEqual([
      { name: 'GATEWAY_PUBLIC_URL', value: REAL_URL },
      { name: 'AVAILABLE_MODELS_RAW', value: '[claude-sonnet-4-6]' },
    ]);
  });

  test('makes no update when the value is already correct', async () => {
    const client = fakeClient(() => ({
      service: { activeConfigurations: [{ createdAt: new Date(1), primaryContainer: container(REAL_URL) }] },
    }));
    const result = await patchServiceEnvironment(client, SERVICE_ARN, 'GATEWAY_PUBLIC_URL', REAL_URL, noSleep);
    expect(result).toBe('unchanged');
    expect(client.updates).toHaveLength(0);
  });

  test('patches the newest configuration during a rolling deployment', async () => {
    const client = fakeClient(() => ({
      service: {
        activeConfigurations: [
          { createdAt: new Date(1000), primaryContainer: container(REAL_URL, 'repo@sha256:old') },
          { createdAt: new Date(2000), primaryContainer: container('https://placeholder.invalid', 'repo@sha256:new') },
        ],
      },
    }));
    await patchServiceEnvironment(client, SERVICE_ARN, 'GATEWAY_PUBLIC_URL', REAL_URL, noSleep);
    expect(client.updates[0].primaryContainer.image).toBe('repo@sha256:new');
  });

  test('retries a rejected update, then succeeds', async () => {
    let calls = 0;
    const client = fakeClient(
      () => ({ service: { activeConfigurations: [{ primaryContainer: container('https://placeholder.invalid') }] } }),
      () => {
        calls += 1;
        if (calls === 1) {
          const error = new Error('Service is updating');
          error.name = 'ClientException';
          throw error;
        }
        return {};
      },
    );
    await expect(
      patchServiceEnvironment(client, SERVICE_ARN, 'GATEWAY_PUBLIC_URL', REAL_URL, noSleep),
    ).resolves.toBe('updated');
    expect(calls).toBe(2);
  });

  test('does not retry an access-denied error', async () => {
    let calls = 0;
    const client = fakeClient(
      () => ({ service: { activeConfigurations: [{ primaryContainer: container('https://placeholder.invalid') }] } }),
      () => {
        calls += 1;
        const error = new Error('not authorized');
        error.name = 'AccessDeniedException';
        throw error;
      },
    );
    await expect(
      patchServiceEnvironment(client, SERVICE_ARN, 'GATEWAY_PUBLIC_URL', REAL_URL, noSleep),
    ).rejects.toThrow('not authorized');
    expect(calls).toBe(1);
  });

  test('fails when the service has no active configuration', async () => {
    const client = fakeClient(() => ({ service: { activeConfigurations: [] } }));
    await expect(
      patchServiceEnvironment(client, SERVICE_ARN, 'PUBLIC_URL', REAL_URL, { ...noSleep, attempts: 1 }),
    ).rejects.toThrow('no active configuration');
  });
});

describe('latestConfiguration', () => {
  test('returns undefined for no configurations', () => {
    expect(latestConfiguration(undefined)).toBeUndefined();
    expect(latestConfiguration([])).toBeUndefined();
  });
});
