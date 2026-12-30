/**
 * Emulator-backed test for PLAN 0.8.
 *
 * This exercises the same Network Firewall control-plane operations the
 * optional EgressFirewallStack relies on, without deploying the full
 * gateway. It is skipped during the normal offline `npm test` run; run it
 * with:
 *
 *   AWS_EMULATOR=1 NODE_EXTRA_CA_CERTS=$HOME/.aws/emulator/9297/ca.pem \
 *     bash -c 'set -a; . ~/.aws/emulator/9297.env; set +a; \
 *     npx jest test/emulator-egress-firewall.test.ts --runInBand'
 *
 * The emulator does not enforce IAM, so this verifies resource shape,
 * lifecycle, and route/endpoint wiring, not the `curl` data-plane behavior.
 * Live AWS verification remains in docs/03-verify.md.
 */
import {
  CloudWatchLogsClient,
  CreateLogGroupCommand,
  DeleteLogGroupCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  AssociateRouteTableCommand,
  CreateRouteCommand,
  CreateRouteTableCommand,
  CreateSubnetCommand,
  CreateVpcCommand,
  DeleteRouteCommand,
  DeleteRouteTableCommand,
  DeleteSubnetCommand,
  DeleteVpcCommand,
  DeleteVpcEndpointsCommand,
  DescribeRouteTablesCommand,
  DescribeVpcEndpointsCommand,
  DisassociateRouteTableCommand,
  EC2Client,
} from '@aws-sdk/client-ec2';
import {
  CreateFirewallCommand,
  CreateFirewallPolicyCommand,
  CreateRuleGroupCommand,
  DeleteFirewallCommand,
  DeleteFirewallPolicyCommand,
  DeleteRuleGroupCommand,
  DescribeFirewallCommand,
  DescribeLoggingConfigurationCommand,
  DescribeRuleGroupCommand,
  NetworkFirewallClient,
  UpdateLoggingConfigurationCommand,
} from '@aws-sdk/client-network-firewall';
import {
  BUILD_EGRESS_DOMAINS,
  ENTRA_IDP_DOMAINS,
} from '../lib/egress-firewall-stack';

const runAgainstEmulator = process.env.AWS_EMULATOR === '1';
const describeEmulator = runAgainstEmulator ? describe : describe.skip;

const region = process.env.AWS_REGION ?? 'us-east-1';
const ec2 = new EC2Client({ region });
const firewall = new NetworkFirewallClient({ region });
const logs = new CloudWatchLogsClient({ region });

const suffix = `emulator-${Date.now()}`;
const vpcCidr = '10.99.0.0/16';
const firewallCidrs = ['10.99.0.0/24', '10.99.1.0/24'];
const gatewayCidrs = ['10.99.2.0/24', '10.99.3.0/24'];
const buildCidrs = ['10.99.4.0/24', '10.99.5.0/24'];
const availabilityZones = ['us-east-1a', 'us-east-1b'];

const created = {
  vpcId: undefined as string | undefined,
  subnetIds: [] as string[],
  routeTableAssociations: [] as string[],
  routeTableIds: [] as string[],
  firewalls: [] as Array<{ arn: string; az: string }>,
  firewallPolicyArn: undefined as string | undefined,
  ruleGroupArns: [] as string[],
  logGroupName: `/aws/vendedlogs/claude-gateway/network-firewall-${suffix}`,
};

async function ignore<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch {
    return undefined;
  }
}

async function waitForFirewallArn(
  arn: string,
  status: string,
  timeoutMs = 120000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await firewall.send(
        new DescribeFirewallCommand({ FirewallArn: arn }),
      );
      if (response.FirewallStatus?.Status === status) {
        return;
      }
    } catch (error) {
      if (status === 'DELETED') {
        return;
      }
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Timed out waiting for firewall status ${status}`);
}

describeEmulator('EgressFirewallStack against AWS Emulator', () => {
  beforeAll(async () => {
    const vpc = await ec2.send(
      new CreateVpcCommand({ CidrBlock: vpcCidr }),
    );
    created.vpcId = vpc.Vpc?.VpcId;
    expect(created.vpcId).toBeDefined();

    for (const [index, cidr] of [
      ...firewallCidrs,
      ...gatewayCidrs,
      ...buildCidrs,
    ].entries()) {
      const subnet = await ec2.send(
        new CreateSubnetCommand({
          VpcId: created.vpcId,
          CidrBlock: cidr,
          AvailabilityZone: availabilityZones[index % 2],
        }),
      );
      const subnetId = subnet.Subnet?.SubnetId;
      expect(subnetId).toBeDefined();
      created.subnetIds.push(subnetId!);

      const routeTable = await ec2.send(
        new CreateRouteTableCommand({ VpcId: created.vpcId }),
      );
      const routeTableId = routeTable.RouteTable?.RouteTableId;
      expect(routeTableId).toBeDefined();
      created.routeTableIds.push(routeTableId!);

      const association = await ec2.send(
        new AssociateRouteTableCommand({
          RouteTableId: routeTableId,
          SubnetId: subnetId,
        }),
      );
      if (association.AssociationId) {
        created.routeTableAssociations.push(association.AssociationId);
      }
    }

    const idpRuleGroup = await firewall.send(
      new CreateRuleGroupCommand({
        RuleGroupName: `claude-gateway-egress-idp-${suffix}`,
        Description: 'Emulator test IdP allowlist',
        Type: 'STATEFUL',
        Capacity: 100,
        RuleGroup: {
          RuleVariables: {
            IPSets: {
              HOME_NET: { Definition: gatewayCidrs },
            },
          },
          RulesSource: {
            RulesSourceList: {
              GeneratedRulesType: 'ALLOWLIST',
              TargetTypes: ['TLS_SNI'],
              Targets: [...ENTRA_IDP_DOMAINS, 'example.okta.com'],
            },
          },
          StatefulRuleOptions: { RuleOrder: 'STRICT_ORDER' },
        },
      }),
    );
    const idpArn = idpRuleGroup.RuleGroupResponse?.RuleGroupArn;
    expect(idpArn).toBeDefined();
    created.ruleGroupArns.push(idpArn!);

    const buildRuleGroup = await firewall.send(
      new CreateRuleGroupCommand({
        RuleGroupName: `claude-gateway-egress-build-${suffix}`,
        Description: 'Emulator test build allowlist',
        Type: 'STATEFUL',
        Capacity: 100,
        RuleGroup: {
          RuleVariables: {
            IPSets: {
              HOME_NET: { Definition: buildCidrs },
            },
          },
          RulesSource: {
            RulesSourceList: {
              GeneratedRulesType: 'ALLOWLIST',
              TargetTypes: ['HTTP_HOST', 'TLS_SNI'],
              Targets: BUILD_EGRESS_DOMAINS,
            },
          },
          StatefulRuleOptions: { RuleOrder: 'STRICT_ORDER' },
        },
      }),
    );
    const buildArn = buildRuleGroup.RuleGroupResponse?.RuleGroupArn;
    expect(buildArn).toBeDefined();
    created.ruleGroupArns.push(buildArn!);

    const policy = await firewall.send(
      new CreateFirewallPolicyCommand({
        FirewallPolicyName: `claude-gateway-egress-${suffix}`,
        FirewallPolicy: {
          StatelessDefaultActions: ['aws:forward_to_sfe'],
          StatelessFragmentDefaultActions: ['aws:forward_to_sfe'],
          StatefulEngineOptions: { RuleOrder: 'STRICT_ORDER' },
          StatefulDefaultActions: [
            'aws:drop_established',
            'aws:alert_established',
          ],
          StatefulRuleGroupReferences: [
            { ResourceArn: idpArn, Priority: 100 },
            { ResourceArn: buildArn, Priority: 200 },
          ],
        },
      }),
    );
    created.firewallPolicyArn =
      policy.FirewallPolicyResponse?.FirewallPolicyArn;
    expect(created.firewallPolicyArn).toBeDefined();

    for (const [index, az] of availabilityZones.entries()) {
      const firewallResponse = await firewall.send(
        new CreateFirewallCommand({
          FirewallName: `claude-gateway-egress-${index}-${suffix}`,
          VpcId: created.vpcId,
          SubnetMappings: [{ SubnetId: created.subnetIds[index] }],
          FirewallPolicyArn: created.firewallPolicyArn,
          DeleteProtection: false,
          SubnetChangeProtection: false,
          FirewallPolicyChangeProtection: false,
        }),
      );
      const arn = firewallResponse.Firewall?.FirewallArn;
      expect(arn).toBeDefined();
      created.firewalls.push({ arn: arn!, az });
    }
    for (const { arn } of created.firewalls) {
      await waitForFirewallArn(arn, 'READY');
    }

    await logs.send(
      new CreateLogGroupCommand({ logGroupName: created.logGroupName }),
    );
  }, 180000);

  afterAll(async () => {
    // Network Firewall refuses deletion while a route table still targets
    // its endpoints. Remove the test's default routes first.
    for (const routeTableId of created.routeTableIds.slice(2, 4)) {
      await ignore(
        ec2.send(
          new DeleteRouteCommand({
            RouteTableId: routeTableId,
            DestinationCidrBlock: '0.0.0.0/0',
          }),
        ),
      );
    }
    for (const { arn } of created.firewalls) {
      await ignore(
        firewall.send(new DeleteFirewallCommand({ FirewallArn: arn })),
      );
    }
    for (const { arn } of created.firewalls) {
      await ignore(waitForFirewallArn(arn, 'DELETED', 30000));
    }
    // The emulator leaves the firewall's Gateway Load Balancer endpoints
    // behind after DeleteFirewall. Real AWS removes them with the firewall;
    // delete them explicitly so the test can remove its subnets and VPC.
    if (created.vpcId) {
      const endpoints = await ignore(
        ec2.send(
          new DescribeVpcEndpointsCommand({
            Filters: [{ Name: 'vpc-id', Values: [created.vpcId] }],
          }),
        ),
      );
      const endpointIds = (endpoints?.VpcEndpoints ?? [])
        .map((endpoint) => endpoint.VpcEndpointId)
        .filter((id): id is string => Boolean(id));
      if (endpointIds.length > 0) {
        await ignore(
          ec2.send(
            new DeleteVpcEndpointsCommand({ VpcEndpointIds: endpointIds }),
          ),
        );
      }
    }
    if (created.firewallPolicyArn) {
      await ignore(
        firewall.send(
          new DeleteFirewallPolicyCommand({
            FirewallPolicyArn: created.firewallPolicyArn,
          }),
        ),
      );
    }
    for (const arn of created.ruleGroupArns) {
      await ignore(
        firewall.send(new DeleteRuleGroupCommand({ RuleGroupArn: arn })),
      );
    }
    await ignore(
      logs.send(
        new DeleteLogGroupCommand({ logGroupName: created.logGroupName }),
      ),
    );
    for (const associationId of created.routeTableAssociations) {
      await ignore(
        ec2.send(
          new DisassociateRouteTableCommand({
            AssociationId: associationId,
          }),
        ),
      );
    }
    for (const routeTableId of created.routeTableIds) {
      await ignore(
        ec2.send(new DeleteRouteCommand({
          RouteTableId: routeTableId,
          DestinationCidrBlock: '0.0.0.0/0',
        })),
      );
      await ignore(
        ec2.send(new DeleteRouteTableCommand({ RouteTableId: routeTableId })),
      );
    }
    for (const subnetId of created.subnetIds) {
      await ignore(ec2.send(new DeleteSubnetCommand({ SubnetId: subnetId })));
    }
    if (created.vpcId) {
      await ignore(ec2.send(new DeleteVpcCommand({ VpcId: created.vpcId })));
    }
  }, 180000);

  test('creates both domain allowlists with the expected HOME_NET scopes', async () => {
    const idp = await firewall.send(
      new DescribeRuleGroupCommand({
        RuleGroupArn: created.ruleGroupArns[0],
        Type: 'STATEFUL',
      }),
    );
    expect(
      idp.RuleGroup?.RuleVariables?.IPSets?.HOME_NET?.Definition,
    ).toEqual(gatewayCidrs);
    expect(
      idp.RuleGroup?.RulesSource?.RulesSourceList?.Targets,
    ).toEqual(expect.arrayContaining([...ENTRA_IDP_DOMAINS, 'example.okta.com']));

    const build = await firewall.send(
      new DescribeRuleGroupCommand({
        RuleGroupArn: created.ruleGroupArns[1],
        Type: 'STATEFUL',
      }),
    );
    expect(
      build.RuleGroup?.RuleVariables?.IPSets?.HOME_NET?.Definition,
    ).toEqual(buildCidrs);
    expect(
      build.RuleGroup?.RulesSource?.RulesSourceList?.Targets,
    ).toEqual(expect.arrayContaining(BUILD_EGRESS_DOMAINS));
  });

  test('provisions a ready firewall with one endpoint per AZ', async () => {
    for (const { arn, az } of created.firewalls) {
      const response = await firewall.send(
        new DescribeFirewallCommand({ FirewallArn: arn }),
      );
      expect(response.Firewall?.FirewallPolicyArn).toBe(
        created.firewallPolicyArn,
      );
      expect(response.FirewallStatus?.Status).toBe('READY');

      const syncStates = response.FirewallStatus?.SyncStates ?? {};
      expect(Object.keys(syncStates)).toEqual([az]);
      expect(syncStates[az].Attachment?.EndpointId).toMatch(/^vpce-/);
    }
  });

  test('accepts routes to the firewall endpoints', async () => {
    for (const [index, cidr] of gatewayCidrs.entries()) {
      const routeTableId = created.routeTableIds[index + 2];
      const { arn, az } = created.firewalls[index];
      const response = await firewall.send(
        new DescribeFirewallCommand({ FirewallArn: arn }),
      );
      const endpointId =
        response.FirewallStatus?.SyncStates?.[az].Attachment?.EndpointId;
      expect(endpointId).toBeDefined();

      await ec2.send(
        new CreateRouteCommand({
          RouteTableId: routeTableId,
          DestinationCidrBlock: '0.0.0.0/0',
          VpcEndpointId: endpointId,
        }),
      );
    }

    const routeTables = await ec2.send(
      new DescribeRouteTablesCommand({
        RouteTableIds: created.routeTableIds.slice(2, 4),
      }),
    );
    for (const routeTable of routeTables.RouteTables ?? []) {
      const defaultRoute = routeTable.Routes?.find(
        (route) => route.DestinationCidrBlock === '0.0.0.0/0',
      );
      // EC2 returns a VPC-endpoint target in GatewayId in the Route
      // shape; CreateRoute's VpcEndpointId parameter has no matching
      // response field in the SDK model.
      const target =
        defaultRoute?.GatewayId ??
        (defaultRoute as { VpcEndpointId?: string } | undefined)
          ?.VpcEndpointId;
      expect(target).toMatch(/^vpce-/);
    }
  });

  test('configures alert and flow logs in CloudWatch Logs', async () => {
    for (const { arn } of created.firewalls) {
      await firewall.send(
        new UpdateLoggingConfigurationCommand({
          FirewallArn: arn,
          LoggingConfiguration: {
            LogDestinationConfigs: [
              {
                LogType: 'ALERT',
                LogDestinationType: 'CloudWatchLogs',
                LogDestination: { logGroup: created.logGroupName },
              },
              {
                LogType: 'FLOW',
                LogDestinationType: 'CloudWatchLogs',
                LogDestination: { logGroup: created.logGroupName },
              },
            ],
          },
        }),
      );

      const response = await firewall.send(
        new DescribeLoggingConfigurationCommand({ FirewallArn: arn }),
      );
      expect(
        response.LoggingConfiguration?.LogDestinationConfigs,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ LogType: 'ALERT' }),
          expect.objectContaining({ LogType: 'FLOW' }),
        ]),
      );
    }
  });
});