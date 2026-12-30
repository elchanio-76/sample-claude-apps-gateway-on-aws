import {
  DescribeInstancesCommand,
  EC2Client,
  RunInstancesCommand,
  TerminateInstancesCommand,
  waitUntilInstanceTerminated,
} from '@aws-sdk/client-ec2';
import {
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  SendCommandCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';

/**
 * Image-builder custom resource handler (BuildMachineStack).
 *
 * Launches a temporary Amazon Linux 2023 x86_64 instance, waits for it to
 * register with SSM, runs the docker build/push through
 * `ssm:SendCommand`, and terminates the instance in a `finally` block. The
 * Delete handler terminates any instance an interrupted build left behind
 * and waits until it is gone, so CloudFormation can delete the build
 * security group without a DependencyViolation.
 *
 * Moved out of `Code.fromInline` so the race-condition handling below is
 * unit-tested (cdk/test/image-builder-handler.test.ts):
 *   - `RunInstances` is retried while the instance profile created moments
 *     earlier in the same stack is still propagating through IAM.
 *   - Every wait is bounded by the Lambda's remaining time, with a reserve
 *     for diagnostics and termination. A slow or blocked build fails with
 *     the tail of the docker build log instead of an opaque
 *     "Task timed out", and the `finally` block always gets to run.
 *
 * This stays a synchronous handler rather than a Provider `isComplete`
 * waiter on purpose: the waiter adds a Step Functions state machine whose
 * log group would sit outside the stable, audit-key-encrypted log-group
 * set (PLAN 0.12) and outside the ephemeral teardown list. A normal build
 * takes well under the 15-minute budget.
 */

export const BUILD_MACHINE_TAG = 'claude-gateway-build-machine';
export const BUILD_INSTANCE_TYPE = 't3.small';

const ACTIVE_STATES = ['pending', 'running', 'stopping', 'stopped', 'shutting-down'];
// Time kept back from the Lambda budget for the diagnostic tail command,
// TerminateInstances, and the CloudFormation response.
export const RESERVE_MS = 75_000;
const POLL_MS = 10_000;
const PROFILE_RETRY_ATTEMPTS = 8;
const SSM_REGISTRATION_LIMIT_MS = 8 * 60_000;
const DIAGNOSTIC_LIMIT_MS = 40_000;
const OUTPUT_TAIL_CHARS = 1000;

export interface BuilderProperties {
  readonly stackName: string;
  readonly amiId: string;
  readonly subnetId: string;
  readonly securityGroupId: string;
  readonly instanceProfileArn: string;
  readonly region: string;
  readonly accountId: string;
  readonly gatewaySourceBucket: string;
  readonly gatewaySourceKey: string;
  readonly adminConsoleSourceBucket: string;
  readonly adminConsoleSourceKey: string;
  readonly gatewayRepoUri: string;
  readonly adminConsoleRepoUri: string;
  readonly gatewayRepoName: string;
  readonly adminConsoleRepoName: string;
  readonly gatewayImageTag: string;
  readonly adminConsoleImageTag: string;
}

export interface BuilderEvent {
  readonly RequestType: 'Create' | 'Update' | 'Delete';
  readonly PhysicalResourceId?: string;
  readonly ResourceProperties: BuilderProperties;
}

export interface BuilderContext {
  getRemainingTimeInMillis(): number;
}

interface Sender {
  // The SDK clients' send() is overloaded per command; tests replace it.
  send(command: unknown): Promise<any>;
}

export interface BuilderDeps {
  readonly ec2: Sender;
  readonly ssm: Sender;
  sleep(ms: number): Promise<void>;
  now(): number;
  waitForTermination(instanceIds: string[], maxWaitSeconds: number): Promise<void>;
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS
    ? '...(truncated)...\n' + text.slice(-OUTPUT_TAIL_CHARS)
    : text;
}

/**
 * IAM instance profiles are eventually consistent. A profile created in
 * the same CloudFormation deployment is often rejected by RunInstances for
 * a few seconds with an InvalidParameterValue about `iamInstanceProfile`.
 */
export function isInstanceProfilePropagationError(error: unknown): boolean {
  const text = errorText(error).toLowerCase();
  return (
    text.includes('iaminstanceprofile') ||
    text.includes('instance profile') ||
    text.includes('invalid iam instance profile')
  );
}

function digestCommand(region: string, repositoryName: string, imageTag: string): string {
  return (
    'aws ecr describe-images --region ' + region +
    ' --repository-name ' + repositoryName +
    ' --image-ids imageTag=' + imageTag +
    " --query 'imageDetails[0].imageDigest' --output text 2>/dev/null || true"
  );
}

/**
 * The shell commands run on the build instance. ECR tags are immutable
 * (PLAN 0.13): an existing source-addressed tag is resolved and reused
 * instead of being rebuilt and re-pushed.
 */
export function buildCommands(p: BuilderProperties): string[] {
  const ecrHost = `${p.accountId}.dkr.ecr.${p.region}.amazonaws.com`;
  const gatewayTag = `${p.gatewayRepoUri}:${p.gatewayImageTag}`;
  const consoleTag = `${p.adminConsoleRepoUri}:${p.adminConsoleImageTag}`;
  const gatewayDigest = digestCommand(p.region, p.gatewayRepoName, p.gatewayImageTag);
  const consoleDigest = digestCommand(p.region, p.adminConsoleRepoName, p.adminConsoleImageTag);

  const buildAndPush = (name: string, tag: string, dir: string, digestVar: string, digest: string) => [
    `${digestVar}=$(${digest})`,
    `if [ -z "$${digestVar}" ] || [ "$${digestVar}" = "None" ]; then`,
    `  if ! sudo docker build -t ${tag} ${dir} > /tmp/${name}-build.log 2>&1; then`,
    `    tail -n 50 /tmp/${name}-build.log`,
    '    exit 1',
    '  fi',
    `  if ! sudo docker push ${tag} > /tmp/${name}-push.log 2>&1; then`,
    `    tail -n 50 /tmp/${name}-push.log`,
    '    exit 1',
    '  fi',
    `  ${digestVar}=$(${digest})`,
    'fi',
    `if [ -z "$${digestVar}" ] || [ "$${digestVar}" = "None" ]; then`,
    `  echo "Failed to resolve ${name} image digest" >&2`,
    '  exit 1',
    'fi',
  ];

  return [
    'set -euxo pipefail',
    // Backstop for a Lambda that dies before its finally block runs: the
    // instance shuts itself down and, with
    // InstanceInitiatedShutdownBehavior=terminate, is terminated. 20
    // minutes is longer than the 15-minute Lambda budget, so a normal
    // build always ends first.
    'sudo shutdown -h +20',
    // Install Docker inside the command rather than in UserData: the SSM
    // agent registers before cloud-init finishes, so a UserData install
    // raced the build ("docker: command not found"). dnf is idempotent.
    'sudo dnf install -y docker unzip',
    'sudo systemctl enable --now docker',
    'sudo usermod -aG docker ec2-user',
    'mkdir -p /home/ec2-user/build/gateway /home/ec2-user/build/admin-console',
    `aws s3 cp s3://${p.gatewaySourceBucket}/${p.gatewaySourceKey} /home/ec2-user/build/gateway.zip`,
    `aws s3 cp s3://${p.adminConsoleSourceBucket}/${p.adminConsoleSourceKey} /home/ec2-user/build/admin-console.zip`,
    'cd /home/ec2-user/build/gateway && unzip -o ../gateway.zip',
    'cd /home/ec2-user/build/admin-console && unzip -o ../admin-console.zip',
    `aws ecr get-login-password --region ${p.region} | sudo docker login --username AWS --password-stdin ${ecrHost}`,
    // Build/push output goes to files: SSM returns only the first 24,000
    // characters of stdout, which would truncate the digest markers.
    ...buildAndPush('gateway', gatewayTag, '/home/ec2-user/build/gateway', 'gateway_digest', gatewayDigest),
    ...buildAndPush('console', consoleTag, '/home/ec2-user/build/admin-console', 'console_digest', consoleDigest),
    'set +x',
    'echo "GATEWAY_DIGEST=$gateway_digest"',
    'echo "ADMIN_CONSOLE_DIGEST=$console_digest"',
  ];
}

export function createHandler(deps: BuilderDeps) {
  const { ec2, ssm, sleep, now } = deps;

  async function launchInstance(p: BuilderProperties, deadline: number): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      try {
        const resp = await ec2.send(new RunInstancesCommand({
          ImageId: p.amiId,
          InstanceType: BUILD_INSTANCE_TYPE,
          MinCount: 1,
          MaxCount: 1,
          NetworkInterfaces: [{
            DeviceIndex: 0,
            SubnetId: p.subnetId,
            Groups: [p.securityGroupId],
            AssociatePublicIpAddress: false,
          }],
          IamInstanceProfile: { Arn: p.instanceProfileArn },
          MetadataOptions: { HttpTokens: 'required', HttpEndpoint: 'enabled' },
          // The shutdown backstop in the build command terminates rather
          // than stops the instance.
          InstanceInitiatedShutdownBehavior: 'terminate',
          TagSpecifications: [{
            ResourceType: 'instance',
            Tags: [
              { Key: BUILD_MACHINE_TAG, Value: p.stackName },
              { Key: 'Name', Value: `${p.stackName}-image-builder` },
            ],
          }],
        }));
        const instanceId = resp.Instances?.[0]?.InstanceId;
        if (!instanceId) {
          throw new Error('RunInstances returned no instance ID');
        }
        return instanceId;
      } catch (error) {
        if (
          !isInstanceProfilePropagationError(error) ||
          attempt >= PROFILE_RETRY_ATTEMPTS ||
          now() + POLL_MS > deadline
        ) {
          throw error;
        }
        console.log(`RunInstances attempt ${attempt} hit instance-profile propagation; retrying: ${errorText(error)}`);
        await sleep(POLL_MS);
      }
    }
  }

  async function waitForSsm(instanceId: string, deadline: number): Promise<void> {
    const limit = Math.min(deadline, now() + SSM_REGISTRATION_LIMIT_MS);
    while (now() < limit) {
      const resp = await ssm.send(new DescribeInstanceInformationCommand({
        Filters: [{ Key: 'InstanceIds', Values: [instanceId] }],
      }));
      if (resp.InstanceInformationList?.[0]?.PingStatus === 'Online') {
        return;
      }
      await sleep(POLL_MS);
    }
    throw new Error(`Build instance ${instanceId} did not register with SSM in time`);
  }

  async function sendCommand(instanceId: string, commands: string[], executionSeconds: number): Promise<string> {
    const resp = await ssm.send(new SendCommandCommand({
      InstanceIds: [instanceId],
      DocumentName: 'AWS-RunShellScript',
      Comment: 'claude-gateway image build',
      // TimeoutSeconds is the delivery timeout (time to start), not the
      // execution timeout; executionTimeout bounds the run itself.
      TimeoutSeconds: 300,
      Parameters: {
        commands,
        executionTimeout: [String(Math.max(60, Math.floor(executionSeconds)))],
      },
    }));
    const commandId = resp.Command?.CommandId;
    if (!commandId) {
      throw new Error('SendCommand returned no command ID');
    }
    return commandId;
  }

  type Invocation = { status: string; stdout: string; stderr: string };

  async function pollCommand(commandId: string, instanceId: string, deadline: number): Promise<Invocation | undefined> {
    while (now() < deadline) {
      await sleep(POLL_MS);
      let invocation;
      try {
        invocation = await ssm.send(new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: instanceId }));
      } catch (error) {
        // InvocationDoesNotExist until the agent picks the command up.
        continue;
      }
      const status = invocation.Status ?? '';
      if (['Success', 'Failed', 'Cancelled', 'TimedOut'].includes(status)) {
        return {
          status,
          stdout: invocation.StandardOutputContent ?? '',
          stderr: invocation.StandardErrorContent ?? '',
        };
      }
    }
    return undefined;
  }

  async function diagnosticTail(instanceId: string): Promise<string> {
    try {
      const commandId = await sendCommand(instanceId, [
        'for f in /tmp/gateway-build.log /tmp/gateway-push.log /tmp/console-build.log /tmp/console-push.log; do',
        '  [ -f "$f" ] && { echo "== $f"; tail -n 15 "$f"; }',
        'done',
        'true',
      ], 30);
      const result = await pollCommand(commandId, instanceId, now() + DIAGNOSTIC_LIMIT_MS);
      return result ? result.stdout : '(diagnostic command did not finish)';
    } catch (error) {
      return `(diagnostic command failed: ${errorText(error)})`;
    }
  }

  async function terminateTaggedInstances(stackName: string, maxWaitSeconds: number): Promise<string[]> {
    const resp = await ec2.send(new DescribeInstancesCommand({
      Filters: [
        { Name: `tag:${BUILD_MACHINE_TAG}`, Values: [stackName] },
        { Name: 'instance-state-name', Values: ACTIVE_STATES },
      ],
    }));
    const instanceIds: string[] = [];
    for (const reservation of resp.Reservations ?? []) {
      for (const instance of reservation.Instances ?? []) {
        if (instance.InstanceId) {
          instanceIds.push(instance.InstanceId);
        }
      }
    }
    if (instanceIds.length > 0) {
      await ec2.send(new TerminateInstancesCommand({ InstanceIds: instanceIds }));
      // Wait for the ENIs to go away: CloudFormation deletes the build
      // security group right after this resource, and an ENI that still
      // exists makes that delete fail with DependencyViolation.
      try {
        await deps.waitForTermination(instanceIds, maxWaitSeconds);
      } catch (error) {
        // Do not fail the stack delete over a slow waiter; the security
        // group delete reports its own error if an ENI is still attached.
        console.log(`Termination wait did not complete for ${instanceIds.join(',')}: ${errorText(error)}`);
      }
    }
    return instanceIds;
  }

  return async (event: BuilderEvent, context: BuilderContext) => {
    const p = event.ResourceProperties;
    const deadline = now() + context.getRemainingTimeInMillis() - RESERVE_MS;

    // The instance is not a CloudFormation resource, so stack deletion
    // cannot remove it. Clean up anything a failed or interrupted build
    // left behind before returning.
    if (event.RequestType === 'Delete') {
      const waitSeconds = Math.max(30, Math.floor((deadline - now()) / 1000));
      await terminateTaggedInstances(p.stackName, Math.min(600, waitSeconds));
      return { PhysicalResourceId: event.PhysicalResourceId };
    }

    const instanceId = await launchInstance(p, deadline);
    try {
      await waitForSsm(instanceId, deadline);

      const executionSeconds = (deadline - now()) / 1000;
      const commandId = await sendCommand(instanceId, buildCommands(p), executionSeconds);
      const result = await pollCommand(commandId, instanceId, deadline);

      if (!result) {
        const diagnostics = await diagnosticTail(instanceId);
        throw new Error(
          'Image build did not finish within the Lambda time budget. If egressFirewall=true, check the ' +
          'Network Firewall ALERT log for blocked hosts. Build log tail:\n' + tail(diagnostics),
        );
      }
      if (result.status !== 'Success') {
        // CloudFormation custom-resource responses have a hard size
        // limit, so return only the end of the output, where the failing
        // command's error normally is.
        // The docker build-log tail is printed to stdout, while stderr
        // carries the shell trace; include the end of both.
        throw new Error(
          `Command failed (${result.status}). Output tail:\n${tail(result.stdout)}\n` +
          `Error tail:\n${tail(result.stderr)}`,
        );
      }

      const gatewayDigest = result.stdout.match(/GATEWAY_DIGEST=(sha256:[a-f0-9]{64})/)?.[1];
      const consoleDigest = result.stdout.match(/ADMIN_CONSOLE_DIGEST=(sha256:[a-f0-9]{64})/)?.[1];
      if (!gatewayDigest || !consoleDigest) {
        throw new Error('Could not resolve both image digests from the build output. Tail: ' + tail(result.stdout));
      }

      return {
        PhysicalResourceId: `image-builder-${p.stackName}`,
        Data: {
          GatewayImageUri: `${p.gatewayRepoUri}@${gatewayDigest}`,
          AdminConsoleImageUri: `${p.adminConsoleRepoUri}@${consoleDigest}`,
        },
      };
    } finally {
      // A termination failure must not turn a successful push into a
      // failed deployment. The shutdown backstop and the Delete handler
      // still remove the instance.
      try {
        await ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }));
      } catch (error) {
        console.log(`TerminateInstances failed for ${instanceId}: ${errorText(error)}`);
      }
    }
  };
}

const ec2Client = new EC2Client({});
const ssmClient = new SSMClient({});

export const handler = createHandler({
  ec2: ec2Client,
  ssm: ssmClient,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  waitForTermination: async (instanceIds, maxWaitSeconds) => {
    await waitUntilInstanceTerminated(
      { client: ec2Client, maxWaitTime: maxWaitSeconds },
      { InstanceIds: instanceIds },
    );
  },
});
