import {
  DescribeExpressGatewayServiceCommand,
  ExpressGatewayContainer,
  ExpressGatewayServiceConfiguration,
  UpdateExpressGatewayServiceCommand,
} from '@aws-sdk/client-ecs';

/**
 * Shared read-modify-write of one environment variable on an ECS Express
 * Mode service, used by the gateway and admin-console URL fixers.
 *
 * Three details matter on a live deployment:
 *   - The full primary container is sent back with only `environment`
 *     changed. Sending a hand-picked subset (image, port, environment,
 *     secrets) risks resetting `awsLogsConfiguration`, which would move
 *     the service's logs off the audit-key-encrypted, 400-day
 *     `/claude-gateway/*` group (PLAN 0.12), and drops `command` and
 *     `repositoryCredentials`.
 *   - During a rolling deployment there can be more than one active
 *     configuration, in no documented order. The newest one (latest
 *     `createdAt`) is the deployment target; patching an older one would
 *     redeploy the previous image or environment.
 *   - The fixer runs on every `cdk deploy`. When the value is already
 *     correct it makes no update, so a no-op deploy does not start a
 *     second rolling deployment.
 */

interface EcsSender {
  send(command: unknown): Promise<any>;
}

export interface PatchOptions {
  readonly attempts?: number;
  readonly retryDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type PatchResult = 'updated' | 'unchanged';

export function latestConfiguration(
  configurations: ExpressGatewayServiceConfiguration[] | undefined,
): ExpressGatewayServiceConfiguration | undefined {
  if (!configurations || configurations.length === 0) {
    return undefined;
  }
  return [...configurations].sort((a, b) => {
    const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return bTime - aTime;
  })[0];
}

function isNonRetryable(error: unknown): boolean {
  const name = (error as { name?: string })?.name ?? '';
  return ['AccessDeniedException', 'InvalidParameterException', 'ServiceNotFoundException'].includes(name);
}

export async function patchServiceEnvironment(
  client: EcsSender,
  serviceArn: string,
  name: string,
  value: string,
  options: PatchOptions = {},
): Promise<PatchResult> {
  const attempts = options.attempts ?? 4;
  const retryDelayMs = options.retryDelayMs ?? 15_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; ; attempt++) {
    try {
      const described = await client.send(new DescribeExpressGatewayServiceCommand({ serviceArn }));
      const current: ExpressGatewayContainer | undefined =
        latestConfiguration(described.service?.activeConfigurations)?.primaryContainer;
      if (!current) {
        throw new Error(`Service ${serviceArn} has no active configuration to patch.`);
      }

      const environment = [...(current.environment ?? [])];
      const existing = environment.find((entry) => entry.name === name);
      if (existing?.value === value) {
        return 'unchanged';
      }
      if (existing) {
        existing.value = value;
      } else {
        environment.push({ name, value });
      }

      await client.send(new UpdateExpressGatewayServiceCommand({
        serviceArn,
        primaryContainer: { ...current, environment },
      }));
      return 'updated';
    } catch (error) {
      // An update can be rejected while Express is still settling the
      // service's first deployment; retry a few times before failing the
      // stack.
      if (attempt >= attempts || isNonRetryable(error)) {
        throw error;
      }
      console.log(`Attempt ${attempt} to set ${name} failed; retrying: ${String(error)}`);
      await sleep(retryDelayMs);
    }
  }
}
