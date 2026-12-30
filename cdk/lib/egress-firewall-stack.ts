import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as networkfirewall from 'aws-cdk-lib/aws-networkfirewall';
import { Construct } from 'constructs';
import { NETWORK_FIREWALL_LOG_GROUP_NAME } from './log-group-names';

/**
 * Entra ID hosts the gateway needs for OIDC discovery, token exchange,
 * JWKS and userinfo. Okta's host is derived from `oidcIssuer` at synth time.
 */
export const ENTRA_IDP_DOMAINS = [
  'login.microsoftonline.com',
  'login.microsoft.com',
  'login.windows.net',
  'sts.windows.net',
];

/**
 * Hosts the temporary image builder needs to produce the two images.
 *
 * The gateway Dockerfile downloads and verifies the `claude` binary from
 * `downloads.claude.ai`; both Dockerfiles pull their base images from
 * `public.ecr.aws`, which redirects image-layer downloads to its
 * CloudFront distribution `d2glxqk2uabbnd.cloudfront.net` (found in the
 * firewall ALERT log on the first live run); the Debian build installs
 * packages from the Debian mirrors; the admin console installs its Python
 * dependencies from PyPI (`pypi.org` for the index, `files.pythonhosted.org`
 * for the packages); and the Amazon Linux build instance installs Docker
 * with `dnf`. These are allowed only from the build subnet, so the
 * long-lived gateway and admin-console tasks cannot use them.
 */
export const BUILD_EGRESS_DOMAINS = [
  'downloads.claude.ai',
  'public.ecr.aws',
  'd2glxqk2uabbnd.cloudfront.net',
  'deb.debian.org',
  'security.debian.org',
  'pypi.org',
  'files.pythonhosted.org',
  'cdn.amazonlinux.com',
];

export interface EgressFirewallStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  /** Gateway private subnets. */
  readonly privateSubnets: ec2.ISubnet[];
  /** Admin-console private subnets. */
  readonly adminConsoleSubnets: ec2.ISubnet[];
  /** Temporary image-builder subnets. */
  readonly buildSubnets: ec2.ISubnet[];
  /** Dedicated Network Firewall endpoint subnets, one per AZ. */
  readonly firewallSubnets: ec2.ISubnet[];
  /** Public subnets holding the NAT gateway, for return-route insertion. */
  readonly publicSubnets: ec2.ISubnet[];
  /** Encrypts the firewall alert/flow log group. */
  readonly auditKey: kms.IKey;
  /** OIDC issuer URL; its host is added to the IdP allowlist. */
  readonly oidcIssuer: string;
  /** Extra domains for a customer's IdP or proxy, if needed. */
  readonly additionalAllowedDomains?: string[];
}

function issuerHostname(issuer: string): string {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new Error(`oidcIssuer must be a valid HTTPS URL, got "${issuer}".`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`oidcIssuer must use HTTPS, got "${issuer}".`);
  }
  return url.hostname;
}

function normalizeDomain(domain: string): string {
  const value = domain.trim().toLowerCase();
  if (
    !value ||
    value.includes('://') ||
    value.includes('/') ||
    value.includes(' ') ||
    !/^\.?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(value)
  ) {
    throw new Error(
      `Invalid egress domain "${domain}". Use a hostname such as login.example.com or .example.com.`,
    );
  }
  return value;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function createDomainAllowlistRuleGroup(
  scope: Construct,
  id: string,
  props: {
    readonly name: string;
    readonly description: string;
    readonly sourceCidrs: string[];
    readonly targetTypes: string[];
    readonly targets: string[];
  },
): networkfirewall.CfnRuleGroup {
  return new networkfirewall.CfnRuleGroup(scope, id, {
    ruleGroupName: props.name,
    description: props.description,
    type: 'STATEFUL',
    capacity: Math.max(100, props.targets.length),
    ruleGroup: {
      // Domain list rule groups generate Suricata `pass` rules whose source
      // is HOME_NET. Setting HOME_NET to the workload subnets is what keeps
      // the build-only allowlist from also applying to the gateway and
      // admin console.
      ruleVariables: {
        ipSets: {
          HOME_NET: { definition: props.sourceCidrs },
        },
      },
      rulesSource: {
        rulesSourceList: {
          generatedRulesType: 'ALLOWLIST',
          targetTypes: props.targetTypes,
          targets: props.targets,
        },
      },
      statefulRuleOptions: { ruleOrder: 'STRICT_ORDER' },
    },
  });
}

/**
 * Optional egress filtering with AWS Network Firewall (PLAN 0.8, Q9).
 *
 * This stack is created only when `egressFirewall=true`. It is deliberately
 * not part of the default deployment: Network Firewall has a high hourly
 * per-endpoint charge, and some customers already have an egress firewall
 * in their landing zone and only need the private workload subnets.
 *
 * Architecture:
 *   - One Network Firewall resource per AZ, each with one endpoint in that
 *     AZ's dedicated firewall subnet. One endpoint per firewall keeps the
 *     route target unambiguous: `EndpointIds` is an unordered list of
 *     `az:vpce-id` strings, and CloudFormation conditions cannot parse it.
 *   - The gateway, admin-console and build subnets route 0.0.0.0/0 to the
 *     endpoint in their own AZ.
 *   - The firewall subnets route 0.0.0.0/0 to the NAT gateway.
 *   - The public subnets route each private subnet CIDR to the firewall
 *     endpoint in that private subnet's AZ, so return traffic traverses the
 *     same stateful endpoint as the outbound flow.
 *
 * `CfnFirewall.attrEndpointIds` returns entries of the form
 * `availability-zone:vpce-id`, in no guaranteed order. With one endpoint
 * per firewall the route code can take the only entry and strip the AZ
 * prefix, so no CloudFormation condition is needed. This also keeps every
 * flow on the endpoint in its own AZ.
 *
 * Egress is default-deny. The IdP allowlist applies to the gateway and
 * admin-console subnets; the build allowlist applies only to the build
 * subnets. Alert and flow logs go to an audit-key-encrypted log group.
 */
export class EgressFirewallStack extends cdk.Stack {
  public readonly firewallArns: string[];
  public readonly firewallLogGroup: logs.ILogGroup;

  constructor(scope: Construct, id: string, props: EgressFirewallStackProps) {
    super(scope, id, props);

    const idpDomains = unique([
      ...ENTRA_IDP_DOMAINS,
      issuerHostname(props.oidcIssuer),
      ...(props.additionalAllowedDomains ?? []).map(normalizeDomain),
    ]);
    const buildDomains = unique(BUILD_EGRESS_DOMAINS.map(normalizeDomain));

    const workloadCidrs = (subnets: ec2.ISubnet[]): string[] =>
      subnets.map((subnet) => subnet.ipv4CidrBlock);

    const idpRuleGroup = createDomainAllowlistRuleGroup(this, 'IdpAllowlist', {
      name: 'claude-gateway-egress-idp',
      description:
        'Allow OIDC IdP endpoints from the gateway and admin-console subnets only.',
      sourceCidrs: [
        ...workloadCidrs(props.privateSubnets),
        ...workloadCidrs(props.adminConsoleSubnets),
      ],
      // OIDC is HTTPS only. Do not allow plaintext HTTP to the IdP.
      targetTypes: ['TLS_SNI'],
      targets: idpDomains,
    });

    const buildRuleGroup = createDomainAllowlistRuleGroup(
      this,
      'BuildAllowlist',
      {
        name: 'claude-gateway-egress-build',
        description:
          'Allow image-build dependencies from the temporary build subnets only.',
        sourceCidrs: workloadCidrs(props.buildSubnets),
        // Debian's apt mirrors are HTTP; the release site and ECR are HTTPS.
        targetTypes: ['HTTP_HOST', 'TLS_SNI'],
        targets: buildDomains,
      },
    );

    const firewallPolicy = new networkfirewall.CfnFirewallPolicy(
      this,
      'FirewallPolicy',
      {
        firewallPolicyName: 'claude-gateway-egress',
        description:
          'Default-deny egress for the Claude gateway, with IdP and build-only allowlists.',
        firewallPolicy: {
          statelessDefaultActions: ['aws:forward_to_sfe'],
          statelessFragmentDefaultActions: ['aws:forward_to_sfe'],
          statefulEngineOptions: { ruleOrder: 'STRICT_ORDER' },
          // Strict order does not inherit the allowlist rule groups' implicit
          // drop behavior, so the policy needs a default drop action. It must
          // be drop_established, not drop_strict: the domain-list rules match
          // the TLS SNI or HTTP Host, which only exist after the TCP
          // handshake. drop_strict drops the SYN itself, so no allowlisted
          // domain is ever reachable (the first live firewall run timed out
          // on every host, including allowed ones). AWS documents
          // drop_established as the required choice for strict-order domain
          // lists. alert_established logs what the default action drops, so
          // a missing allowlist entry shows up in the ALERT log by SNI/Host.
          // Connectionless traffic (UDP, ICMP) is dropped; DNS and NTP use
          // the VPC resolver and the link-local time service, which do not
          // traverse the firewall.
          statefulDefaultActions: ['aws:drop_established', 'aws:alert_established'],
          statefulRuleGroupReferences: [
            { resourceArn: idpRuleGroup.attrRuleGroupArn, priority: 100 },
            { resourceArn: buildRuleGroup.attrRuleGroupArn, priority: 200 },
          ],
        },
      },
    );

    // One firewall resource per AZ keeps endpoint IDs unambiguous. AWS
    // Network Firewall returns `EndpointIds` as an unordered list of
    // `az:vpce-id` strings, and CloudFormation conditions cannot use
    // Fn::GetAtt/Fn::Split, so a single multi-AZ firewall cannot be mapped
    // to AZ-local route tables without a custom resource. Two one-endpoint
    // firewalls cost the same (billing is per endpoint-hour) and keep every
    // flow on the endpoint in its own AZ.
    const firewalls = props.firewallSubnets.map((subnet, index) => {
      const suffix = index === 0 ? '' : `-${index + 1}`;
      return new networkfirewall.CfnFirewall(this, `Firewall${index}`, {
        firewallName: `claude-gateway-egress${suffix}`,
        description:
          'Optional egress filtering for the Claude gateway private subnets (PLAN 0.8).',
        vpcId: props.vpc.vpcId,
        subnetMappings: [{ subnetId: subnet.subnetId }],
        firewallPolicyArn: firewallPolicy.attrFirewallPolicyArn,
        // This is a reference/PoC deployment with easy teardown. Production
        // deployments should turn these protections on.
        deleteProtection: false,
        subnetChangeProtection: false,
        firewallPolicyChangeProtection: false,
      });
    });

    // Each firewall has exactly one endpoint, so its only EndpointIds entry
    // is the endpoint this stack needs. Strip the `availability-zone:`
    // prefix that CloudFormation includes in the value.
    const endpointIdFor = (firewall: networkfirewall.CfnFirewall): string =>
      cdk.Fn.select(
        1,
        cdk.Fn.split(':', cdk.Fn.select(0, firewall.attrEndpointIds)),
      );

    // The firewall subnet order and every workload subnet group's order
    // follow the VPC's AZ order, so index N is the same AZ in each group.
    const firewallIndexFor = (subnetIndex: number): number =>
      subnetIndex % firewalls.length;

    const routedSubnets = [
      ...props.privateSubnets.map((subnet, index) => ({
        id: `Gateway${index}`,
        subnet,
        firewallIndex: firewallIndexFor(index),
      })),
      ...props.adminConsoleSubnets.map((subnet, index) => ({
        id: `AdminConsole${index}`,
        subnet,
        firewallIndex: firewallIndexFor(index),
      })),
      ...props.buildSubnets.map((subnet, index) => ({
        id: `Build${index}`,
        subnet,
        firewallIndex: firewallIndexFor(index),
      })),
    ];

    for (const { id: routeId, subnet, firewallIndex } of routedSubnets) {
      new ec2.CfnRoute(this, `${routeId}DefaultRoute`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: '0.0.0.0/0',
        vpcEndpointId: endpointIdFor(firewalls[firewallIndex]),
      });
    }

    // NAT gateways translate the private source address, so the return
    // packet arrives on the public subnet's route table. Without these
    // more-specific routes it would go straight back to the workload ENI
    // through the VPC local route and bypass the stateful firewall. Route
    // each private subnet CIDR to the endpoint in that subnet's AZ.
    props.publicSubnets.forEach((publicSubnet, publicIndex) => {
      for (const { id: routeId, subnet, firewallIndex } of routedSubnets) {
        new ec2.CfnRoute(this, `Public${publicIndex}${routeId}ReturnRoute`, {
          routeTableId: publicSubnet.routeTable.routeTableId,
          destinationCidrBlock: subnet.ipv4CidrBlock,
          vpcEndpointId: endpointIdFor(firewalls[firewallIndex]),
        });
      }
    });

    const firewallLogGroup = new logs.LogGroup(this, 'FirewallLogGroup', {
      logGroupName: NETWORK_FIREWALL_LOG_GROUP_NAME,
      encryptionKey: props.auditKey,
      retention: logs.RetentionDays.THIRTEEN_MONTHS, // 400 days
      // Retain the audit log on normal stack deletion or replacement, but
      // delete it if the initial stack creation rolls back so a retry does
      // not collide with this stable name.
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    // Network Firewall delivers logs through CloudWatch Logs' delivery
    // service. Scope the grant to this log group and account, as for the
    // Site-to-Site VPN tunnel logs in ConnectivityStack.
    const logDeliveryPolicy = new logs.ResourcePolicy(
      this,
      'FirewallLogDeliveryPolicy',
      {
        resourcePolicyName: 'claude-gateway-network-firewall-log-delivery',
        policyStatements: [
          new iam.PolicyStatement({
            sid: 'AllowNetworkFirewallLogDelivery',
            effect: iam.Effect.ALLOW,
            principals: [new iam.ServicePrincipal('delivery.logs.amazonaws.com')],
            actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            resources: [`${firewallLogGroup.logGroupArn}:log-stream:*`],
            conditions: {
              StringEquals: { 'aws:SourceAccount': this.account },
            },
          }),
        ],
      },
    );

    firewalls.forEach((firewall, index) => {
      const logging = new networkfirewall.CfnLoggingConfiguration(
        this,
        `FirewallLogging${index}`,
        {
          firewallArn: firewall.attrFirewallArn,
          loggingConfiguration: {
            logDestinationConfigs: [
              {
                logType: 'ALERT',
                logDestinationType: 'CloudWatchLogs',
                logDestination: { logGroup: firewallLogGroup.logGroupName },
              },
              {
                logType: 'FLOW',
                logDestinationType: 'CloudWatchLogs',
                logDestination: { logGroup: firewallLogGroup.logGroupName },
              },
            ],
          },
        },
      );
      logging.node.addDependency(firewallLogGroup);
      logging.node.addDependency(logDeliveryPolicy);
    });

    this.firewallArns = firewalls.map((firewall) => firewall.attrFirewallArn);
    this.firewallLogGroup = firewallLogGroup;

    new cdk.CfnOutput(this, 'FirewallArns', {
      value: cdk.Fn.join(
        ',',
        firewalls.map((firewall) => firewall.attrFirewallArn),
      ),
      description:
        'Optional AWS Network Firewall resources, one per AZ, protecting private egress.',
    });
    new cdk.CfnOutput(this, 'FirewallEndpointIds', {
      value: cdk.Fn.join(
        ',',
        firewalls.map((firewall) =>
          cdk.Fn.select(0, firewall.attrEndpointIds),
        ),
      ),
      description:
        'AZ-prefixed Network Firewall endpoint IDs, used by the private and public route tables.',
    });
    new cdk.CfnOutput(this, 'FirewallLogGroupName', {
      value: firewallLogGroup.logGroupName,
      description:
        'Network Firewall alert and flow logs, encrypted with the audit CMK and retained 400 days.',
    });
    new cdk.CfnOutput(this, 'IdpAllowlistDomains', {
      value: cdk.Fn.join(',', idpDomains),
      description: 'Domains the gateway and admin console may reach over HTTPS.',
    });
    new cdk.CfnOutput(this, 'BuildAllowlistDomains', {
      value: cdk.Fn.join(',', buildDomains),
      description: 'Domains only the temporary build machine may reach.',
    });
  }
}