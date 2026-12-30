import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as customResources from 'aws-cdk-lib/custom-resources';
import * as route53resolver from 'aws-cdk-lib/aws-route53resolver';
import { Construct } from 'constructs';
import { isIP } from 'node:net';
import {
  LAMBDA_LOG_GROUP_NAMES,
  S2S_VPN_TUNNEL_LOG_GROUP_NAME,
} from './log-group-names';

export type ConnectivityMode = 's2s-vpn' | 'tgw' | 'none';

export interface ConnectivityStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  /** Gateway private subnets. Also used for the TGW attachment, one per AZ. */
  readonly privateSubnets: ec2.ISubnet[];
  /** Admin-console private subnets. These receive return routes as well. */
  readonly adminConsoleSubnets: ec2.ISubnet[];
  readonly platformKey: kms.IKey;
  readonly auditKey: kms.IKey;
  readonly mode: ConnectivityMode;
  /** On-premises IPv4 CIDRs reachable through this connection. */
  readonly onPremCidrs?: string[];
  /** Public IPv4 address of the customer gateway device, for s2s-vpn. */
  readonly customerGatewayIp?: string;
  /** Customer-side BGP ASN. Required for BGP; defaults to 65000 for static routing. */
  readonly customerGatewayAsn?: number;
  /** Use static routes instead of BGP for s2s-vpn. */
  readonly staticRoutes?: boolean;
  /** Existing Transit Gateway ID for tgw mode. */
  readonly transitGatewayId?: string;
  /** Create an inbound Route 53 Resolver endpoint for on-premises DNS. */
  readonly resolverInbound?: boolean;
}

function validateIpv4Cidr(cidr: string): void {
  const [address, prefix, extra] = cidr.split('/');
  const prefixNumber = Number(prefix);
  if (
    extra !== undefined ||
    isIP(address) !== 4 ||
    !Number.isInteger(prefixNumber) ||
    prefixNumber < 0 ||
    prefixNumber > 32 ||
    String(prefixNumber) !== prefix
  ) {
    throw new Error(`Invalid IPv4 CIDR "${cidr}". Expected a value such as 10.20.0.0/16.`);
  }
}

function validateOnPremCidrs(cidrs: string[] | undefined, mode: ConnectivityMode): string[] {
  if (mode === 'none') {
    return [];
  }
  if (!cidrs || cidrs.length === 0) {
    throw new Error(`onPremCidrs is required when connectivity=${mode}.`);
  }

  const unique = [...new Set(cidrs.map((cidr) => cidr.trim()).filter(Boolean))];
  if (unique.length === 0) {
    throw new Error(`onPremCidrs is required when connectivity=${mode}.`);
  }
  if (unique.length > 20) {
    throw new Error('onPremCidrs supports at most 20 CIDRs to keep NACL rule numbers unambiguous.');
  }
  for (const cidr of unique) {
    validateIpv4Cidr(cidr);
  }
  return unique;
}

/**
 * Pluggable private connectivity for the gateway and admin console.
 *
 * `s2s-vpn` creates a two-tunnel AWS Site-to-Site VPN through a virtual
 * private gateway. `tgw` attaches the VPC to an existing Transit Gateway;
 * the customer's DX gateway and TGW route tables remain their own landing-
 * zone concern. `none` creates no connectivity resources.
 *
 * The on-premises CIDRs drive VPN/TGW routes, an additional Express Mode
 * ingress security group, and the private-subnet NACLs. For s2s-vpn they
 * also become static VPN routes when BGP is not available.
 *
 * Site-to-Site VPN hardening follows PLAN 0.6c: IKEv2 only, AES-256-GCM,
 * SHA-384 or stronger, DH groups 20-24, generated PSKs in KMS-encrypted
 * Secrets Manager secrets, KMS-encrypted tunnel logs retained 400 days, and
 * one CloudWatch alarm per tunnel.
 */
export class ConnectivityStack extends cdk.Stack {
  public readonly onPremCidrs: string[];
  public readonly onPremIngressSecurityGroup?: ec2.ISecurityGroup;
  public readonly vpnConnectionId?: string;
  public readonly tunnelLogGroup?: logs.ILogGroup;

  constructor(scope: Construct, id: string, props: ConnectivityStackProps) {
    super(scope, id, props);

    const mode = props.mode;
    if (!['s2s-vpn', 'tgw', 'none'].includes(mode)) {
      throw new Error(`Unknown connectivity mode "${mode}". Use s2s-vpn, tgw, or none.`);
    }

    this.onPremCidrs = validateOnPremCidrs(props.onPremCidrs, mode);

    new cdk.CfnOutput(this, 'ConnectivityMode', {
      value: mode,
      description: 'Private connectivity mode: s2s-vpn, tgw, or none.',
    });

    if (mode === 'none') {
      return;
    }

    const routedSubnets = [...props.privateSubnets, ...props.adminConsoleSubnets];
    const routeTableIds = [...new Set(routedSubnets.map((subnet) => subnet.routeTable.routeTableId))];

    // Express Mode uses supplied security groups as additional ingress
    // paths. Keeping the on-premises HTTPS source in a dedicated security
    // group makes the intended source explicit without opening the task
    // security groups to direct application traffic.
    const ingressSecurityGroup = new ec2.SecurityGroup(this, 'OnPremIngressSecurityGroup', {
      vpc: props.vpc,
      description: 'Additional Express Mode HTTPS ingress from on-premises CIDRs',
      allowAllOutbound: false,
    });
    this.onPremIngressSecurityGroup = ingressSecurityGroup;
    this.onPremCidrs.forEach((cidr) => {
      ingressSecurityGroup.addIngressRule(
        ec2.Peer.ipv4(cidr),
        ec2.Port.tcp(443),
        `Allow HTTPS from on-premises CIDR ${cidr}`,
      );
    });

    this.createNetworkAcls(props);
    if (props.resolverInbound) {
      this.createInboundResolver(props);
    }

    if (mode === 'tgw') {
      this.createTransitGatewayConnectivity(props, routeTableIds);
      return;
    }

    const vpn = this.createSiteToSiteVpn(props, routeTableIds);
    this.vpnConnectionId = vpn.vpnConnectionId;
    this.tunnelLogGroup = vpn.tunnelLogGroup;
  }

  private createInboundResolver(props: ConnectivityStackProps): void {
    const resolverSecurityGroup = new ec2.SecurityGroup(this, 'DnsResolverSecurityGroup', {
      vpc: props.vpc,
      description: 'Route 53 Resolver inbound endpoint DNS from on-premises CIDRs',
      allowAllOutbound: true,
    });
    this.onPremCidrs.forEach((cidr) => {
      resolverSecurityGroup.addIngressRule(
        ec2.Peer.ipv4(cidr),
        ec2.Port.udp(53),
        `Allow DNS/UDP from on-premises CIDR ${cidr}`,
      );
      resolverSecurityGroup.addIngressRule(
        ec2.Peer.ipv4(cidr),
        ec2.Port.tcp(53),
        `Allow DNS/TCP from on-premises CIDR ${cidr}`,
      );
    });

    // The Express Mode hostname is in AWS's public `ecs.<region>.on.aws`
    // zone but resolves to the internal ALB's private addresses. On-prem
    // resolvers often cannot reach the VPC's resolver directly; forward
    // this zone (or the relevant private hosted zone) to these inbound
    // endpoint addresses from the corporate DNS infrastructure.
    const endpoint = new route53resolver.CfnResolverEndpoint(this, 'InboundResolverEndpoint', {
      direction: 'INBOUND',
      securityGroupIds: [resolverSecurityGroup.securityGroupId],
      ipAddresses: props.privateSubnets.map((subnet) => ({
        subnetId: subnet.subnetId,
      })),
      name: 'claude-gateway-onprem-inbound',
    });

    new cdk.CfnOutput(this, 'ResolverEndpointId', {
      value: endpoint.ref,
      description:
        'Inbound Route 53 Resolver endpoint. Read its IP addresses with aws route53resolver get-resolver-endpoint and configure on-premises conditional forwarding.',
    });
  }

  private createNetworkAcls(props: ConnectivityStackProps): void {
    // These private subnets hold the shared internal ALB, the ECS tasks,
    // Aurora and the temporary build machine. The default VPC NACL allows
    // every source; once a private route exists to the corporate network,
    // replace it with explicit ingress for the expected paths while keeping
    // egress open. The ephemeral range is required because NACLs are
    // stateless and tasks receive replies from NAT, AWS endpoints and the
    // on-premises network on ephemeral ports.
    const gatewayNacl = new ec2.NetworkAcl(this, 'GatewayPrivateNetworkAcl', {
      vpc: props.vpc,
      networkAclName: 'claude-gateway-private-onprem',
      subnetSelection: { subnets: props.privateSubnets },
    });
    this.addCommonNaclRules(gatewayNacl, 'Gateway', props.vpc.vpcCidrBlock);
    this.onPremCidrs.forEach((cidr, index) => {
      gatewayNacl.addEntry(`GatewayOnPremHttps${index}`, {
        cidr: ec2.AclCidr.ipv4(cidr),
        ruleNumber: 100 + index,
        traffic: ec2.AclTraffic.tcpPort(443),
        direction: ec2.TrafficDirection.INGRESS,
        ruleAction: ec2.Action.ALLOW,
      });
      if (props.resolverInbound) {
        gatewayNacl.addEntry(`GatewayOnPremDnsUdp${index}`, {
          cidr: ec2.AclCidr.ipv4(cidr),
          ruleNumber: 150 + index * 2,
          traffic: ec2.AclTraffic.udpPort(53),
          direction: ec2.TrafficDirection.INGRESS,
          ruleAction: ec2.Action.ALLOW,
        });
        gatewayNacl.addEntry(`GatewayOnPremDnsTcp${index}`, {
          cidr: ec2.AclCidr.ipv4(cidr),
          ruleNumber: 151 + index * 2,
          traffic: ec2.AclTraffic.tcpPort(53),
          direction: ec2.TrafficDirection.INGRESS,
          ruleAction: ec2.Action.ALLOW,
        });
      }
    });

    const adminNacl = new ec2.NetworkAcl(this, 'AdminConsolePrivateNetworkAcl', {
      vpc: props.vpc,
      networkAclName: 'claude-gateway-admin-onprem',
      subnetSelection: { subnets: props.adminConsoleSubnets },
    });
    this.addCommonNaclRules(adminNacl, 'Admin', props.vpc.vpcCidrBlock);
    this.onPremCidrs.forEach((cidr, index) => {
      adminNacl.addEntry(`AdminOnPremHttps${index}`, {
        cidr: ec2.AclCidr.ipv4(cidr),
        ruleNumber: 100 + index,
        traffic: ec2.AclTraffic.tcpPort(443),
        direction: ec2.TrafficDirection.INGRESS,
        ruleAction: ec2.Action.ALLOW,
      });
    });
  }

  private addCommonNaclRules(networkAcl: ec2.NetworkAcl, idPrefix: string, vpcCidr: string): void {
    networkAcl.addEntry(`${idPrefix}VpcHttps`, {
      cidr: ec2.AclCidr.ipv4(vpcCidr),
      ruleNumber: 200,
      traffic: ec2.AclTraffic.tcpPort(443),
      direction: ec2.TrafficDirection.INGRESS,
      ruleAction: ec2.Action.ALLOW,
    });
    networkAcl.addEntry(`${idPrefix}VpcApp`, {
      cidr: ec2.AclCidr.ipv4(vpcCidr),
      ruleNumber: 210,
      traffic: ec2.AclTraffic.tcpPort(8080),
      direction: ec2.TrafficDirection.INGRESS,
      ruleAction: ec2.Action.ALLOW,
    });
    networkAcl.addEntry(`${idPrefix}VpcPostgres`, {
      cidr: ec2.AclCidr.ipv4(vpcCidr),
      ruleNumber: 220,
      traffic: ec2.AclTraffic.tcpPort(5432),
      direction: ec2.TrafficDirection.INGRESS,
      ruleAction: ec2.Action.ALLOW,
    });
    networkAcl.addEntry(`${idPrefix}ReturnTraffic`, {
      cidr: ec2.AclCidr.anyIpv4(),
      ruleNumber: 230,
      traffic: ec2.AclTraffic.tcpPortRange(1024, 65535),
      direction: ec2.TrafficDirection.INGRESS,
      ruleAction: ec2.Action.ALLOW,
    });
    networkAcl.addEntry(`${idPrefix}Icmp`, {
      cidr: ec2.AclCidr.anyIpv4(),
      ruleNumber: 240,
      traffic: ec2.AclTraffic.icmp({ type: -1, code: -1 }),
      direction: ec2.TrafficDirection.INGRESS,
      ruleAction: ec2.Action.ALLOW,
    });
    networkAcl.addEntry(`${idPrefix}EgressAll`, {
      cidr: ec2.AclCidr.anyIpv4(),
      ruleNumber: 100,
      traffic: ec2.AclTraffic.allTraffic(),
      direction: ec2.TrafficDirection.EGRESS,
      ruleAction: ec2.Action.ALLOW,
    });
  }

  private createTransitGatewayConnectivity(props: ConnectivityStackProps, routeTableIds: string[]): void {
    if (!props.transitGatewayId) {
      throw new Error('transitGatewayId is required when connectivity=tgw.');
    }

    // A TGW attachment permits one subnet per AZ. The gateway pair already
    // spans both AZs and can reach the admin-console subnets through the
    // VPC's local route; the admin route tables still receive on-prem
    // routes below.
    const attachment = new ec2.CfnTransitGatewayVpcAttachment(this, 'TransitGatewayAttachment', {
      transitGatewayId: props.transitGatewayId,
      vpcId: props.vpc.vpcId,
      subnetIds: props.privateSubnets.map((subnet) => subnet.subnetId),
    });

    routeTableIds.forEach((routeTableId, routeTableIndex) => {
      this.onPremCidrs.forEach((cidr, cidrIndex) => {
        const route = new ec2.CfnRoute(this, `TransitGatewayOnPremRoute${routeTableIndex}x${cidrIndex}`, {
          routeTableId,
          destinationCidrBlock: cidr,
          transitGatewayId: props.transitGatewayId,
        });
        route.addResourceDependency(attachment);
      });
    });

    new cdk.CfnOutput(this, 'TransitGatewayAttachmentId', {
      value: attachment.ref,
      description: 'VPC attachment to the customer-managed Transit Gateway.',
    });
  }

  private createSiteToSiteVpn(
    props: ConnectivityStackProps,
    routeTableIds: string[],
  ): { vpnConnectionId: string; tunnelLogGroup: logs.ILogGroup } {
    if (!props.customerGatewayIp || isIP(props.customerGatewayIp) !== 4) {
      throw new Error('customerGatewayIp must be a public IPv4 address when connectivity=s2s-vpn.');
    }
    const staticRoutes = props.staticRoutes ?? false;
    const customerGatewayAsn = props.customerGatewayAsn ?? 65000;
    if (!staticRoutes && props.customerGatewayAsn === undefined) {
      throw new Error(
        'customerGatewayAsn is required for BGP when connectivity=s2s-vpn. ' +
          'Set staticRoutes=true if the customer gateway device does not support BGP.',
      );
    }
    if (!Number.isInteger(customerGatewayAsn) || customerGatewayAsn < 1 || customerGatewayAsn > 2147483647) {
      throw new Error('customerGatewayAsn must be an integer between 1 and 2147483647.');
    }

    const vpnGateway = new ec2.CfnVPNGateway(this, 'VirtualPrivateGateway', {
      type: 'ipsec.1',
      amazonSideAsn: 64512,
    });
    const attachment = new ec2.CfnVPCGatewayAttachment(this, 'VpcGatewayAttachment', {
      vpcId: props.vpc.vpcId,
      vpnGatewayId: vpnGateway.ref,
    });
    const customerGateway = new ec2.CfnCustomerGateway(this, 'CustomerGateway', {
      type: 'ipsec.1',
      ipAddress: props.customerGatewayIp,
      bgpAsn: customerGatewayAsn,
    });

    const tunnelLogGroup = new logs.LogGroup(this, 'TunnelLogGroup', {
      logGroupName: S2S_VPN_TUNNEL_LOG_GROUP_NAME,
      encryptionKey: props.auditKey,
      retention: logs.RetentionDays.THIRTEEN_MONTHS, // 400 days
      // Retain the audit log on normal stack deletion or replacement, but
      // delete it if the initial stack creation rolls back so a retry does
      // not collide with this stable name.
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    // Site-to-Site VPN log delivery uses CloudWatch Logs' delivery service
    // principal. Scoping the policy to this log group and account keeps the
    // grant narrower than the account-wide policy some examples use.
    const tunnelLogDeliveryPolicy = new logs.ResourcePolicy(this, 'TunnelLogDeliveryPolicy', {
      resourcePolicyName: 'claude-gateway-s2s-vpn-log-delivery',
      policyStatements: [
        new iam.PolicyStatement({
          sid: 'AllowSiteToSiteVpnLogDelivery',
          effect: iam.Effect.ALLOW,
          principals: [new iam.ServicePrincipal('delivery.logs.amazonaws.com')],
          actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          resources: [`${tunnelLogGroup.logGroupArn}:log-stream:*`],
          conditions: {
            StringEquals: { 'aws:SourceAccount': this.account },
          },
        }),
      ],
    });

    // Generating the secret in Secrets Manager keeps the PSK out of the
    // synthesized template and CloudFormation outputs. `secretValueFromJson`
    // produces a CloudFormation dynamic reference; the VPN connection sees
    // the generated value only at deploy time.
    //
    // We do not use the VPN API's native `PreSharedKeyStorage=SecretsManager`
    // mode: that creates a service-owned secret without letting us select the
    // platform CMK. The operator copy here is encrypted with that key. The
    // VPN service necessarily keeps its own authentication copy as well.
    const preSharedKeys = [0, 1].map((tunnelIndex) => {
      const secret = new secretsmanager.Secret(this, `Tunnel${tunnelIndex + 1}PreSharedKey`, {
        description: `Site-to-Site VPN tunnel ${tunnelIndex + 1} pre-shared key (PLAN 0.6c)`,
        encryptionKey: props.platformKey,
        generateSecretString: {
          secretStringTemplate: JSON.stringify({}),
          generateStringKey: 'preSharedKey',
          passwordLength: 64,
          // Letters only guarantees the PSK never starts with 0 while
          // remaining within the alphanumeric set the VPN API accepts.
          excludeNumbers: true,
          excludePunctuation: true,
          includeSpace: false,
        },
      });
      return secret;
    });

    const commonTunnelOptions = {
      ikeVersions: [{ value: 'ikev2' }],
      phase1DhGroupNumbers: [20, 21, 22, 23, 24].map((value) => ({ value })),
      phase2DhGroupNumbers: [20, 21, 22, 23, 24].map((value) => ({ value })),
      phase1EncryptionAlgorithms: [{ value: 'AES256-GCM-16' }],
      phase2EncryptionAlgorithms: [{ value: 'AES256-GCM-16' }],
      phase1IntegrityAlgorithms: [{ value: 'SHA2-384' }, { value: 'SHA2-512' }],
      phase2IntegrityAlgorithms: [{ value: 'SHA2-384' }, { value: 'SHA2-512' }],
      dpdTimeoutAction: 'restart',
      dpdTimeoutSeconds: 30,
      startupAction: 'start',
      logOptions: {
        cloudwatchLogOptions: {
          logEnabled: true,
          logGroupArn: tunnelLogGroup.logGroupArn,
          logOutputFormat: 'json',
          bgpLogEnabled: !staticRoutes,
          bgpLogGroupArn: tunnelLogGroup.logGroupArn,
          bgpLogOutputFormat: 'json',
        },
      },
    };

    const vpnConnection = new ec2.CfnVPNConnection(this, 'VpnConnection', {
      type: 'ipsec.1',
      customerGatewayId: customerGateway.ref,
      vpnGatewayId: vpnGateway.ref,
      staticRoutesOnly: staticRoutes,
      vpnTunnelOptionsSpecifications: [
        {
          ...commonTunnelOptions,
          preSharedKey: preSharedKeys[0].secretValueFromJson('preSharedKey').unsafeUnwrap(),
        },
        {
          ...commonTunnelOptions,
          preSharedKey: preSharedKeys[1].secretValueFromJson('preSharedKey').unsafeUnwrap(),
        },
      ],
    });
    vpnConnection.addResourceDependency(attachment);
    // Tunnel logging needs the scoped delivery policy to exist first.
    // Otherwise the VPN service may add its own broader resource policy,
    // and the account allows only 10 CloudWatch Logs resource policies.
    vpnConnection.node.addDependency(tunnelLogGroup, tunnelLogDeliveryPolicy);

    if (staticRoutes) {
      // Static VPN routes do not propagate through the virtual private
      // gateway, so add both the VPN static route and the VPC route-table
      // route towards the gateway.
      this.onPremCidrs.forEach((cidr, cidrIndex) => {
        const vpnRoute = new ec2.CfnVPNConnectionRoute(this, `StaticVpnRoute${cidrIndex}`, {
          destinationCidrBlock: cidr,
          vpnConnectionId: vpnConnection.ref,
        });
        vpnRoute.node.addDependency(vpnConnection);
      });
      routeTableIds.forEach((routeTableId, routeTableIndex) => {
        this.onPremCidrs.forEach((cidr, cidrIndex) => {
          const route = new ec2.CfnRoute(this, `StaticOnPremRoute${routeTableIndex}x${cidrIndex}`, {
            routeTableId,
            destinationCidrBlock: cidr,
            gatewayId: vpnGateway.ref,
          });
          route.addResourceDependency(attachment);
        });
      });
    } else {
      // Dynamic routes are learned over BGP. The route tables still need
      // propagation enabled before the learned prefixes become usable.
      routeTableIds.forEach((routeTableId, index) => {
        const propagation = new ec2.CfnVPNGatewayRoutePropagation(this, `VpnRoutePropagation${index}`, {
          routeTableIds: [routeTableId],
          vpnGatewayId: vpnGateway.ref,
        });
        propagation.addResourceDependency(attachment);
      });
    }

    // Lambda's auto-created log group has infinite retention and no KMS
    // key. Give the tunnel-telemetry singleton an explicit group with
    // 90-day retention and the audit key (PLAN 0.12).
    const telemetryLogGroup = new logs.LogGroup(
      this,
      'TunnelTelemetryLogGroup',
      {
        logGroupName: LAMBDA_LOG_GROUP_NAMES.vpnTunnelTelemetry,
        encryptionKey: props.auditKey,
        retention: logs.RetentionDays.THREE_MONTHS,
        removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      },
    );

    // CloudFormation exposes only the VPN connection ID, not the two tunnel
    // outside addresses. Read them back so each CloudWatch alarm is scoped
    // to one tunnel rather than averaging both tunnels together.
    const telemetry = new customResources.AwsCustomResource(this, 'TunnelTelemetry', {
      resourceType: 'Custom::VpnTunnelTelemetry',
      onCreate: {
        service: 'EC2',
        action: 'describeVpnConnections',
        parameters: { VpnConnectionIds: [vpnConnection.ref] },
        physicalResourceId: customResources.PhysicalResourceId.of(`${vpnConnection.ref}-tunnel-telemetry`),
        // The full response includes the customer gateway's XML
        // configuration and exceeds CloudFormation's 4 KB custom-resource
        // response limit. Return only the two tunnel addresses.
        outputPaths: [
          'VpnConnections.0.VgwTelemetry.0.OutsideIpAddress',
          'VpnConnections.0.VgwTelemetry.1.OutsideIpAddress',
        ],
      },
      onUpdate: {
        service: 'EC2',
        action: 'describeVpnConnections',
        parameters: { VpnConnectionIds: [vpnConnection.ref] },
        outputPaths: [
          'VpnConnections.0.VgwTelemetry.0.OutsideIpAddress',
          'VpnConnections.0.VgwTelemetry.1.OutsideIpAddress',
        ],
      },
      policy: customResources.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['ec2:DescribeVpnConnections'],
          resources: ['*'],
        }),
      ]),
      // EC2 DescribeVpnConnections is long-standing and available in the
      // Lambda runtime's built-in SDK; avoid an unnecessary npm install at
      // deploy time.
      installLatestAwsSdk: false,
      logGroup: telemetryLogGroup,
    });
    telemetry.node.addDependency(vpnConnection);

    [0, 1].forEach((tunnelIndex) => {
      const tunnelIpAddress = telemetry.getResponseField(
        `VpnConnections.0.VgwTelemetry.${tunnelIndex}.OutsideIpAddress`,
      );
      new cloudwatch.Alarm(this, `Tunnel${tunnelIndex + 1}StateAlarm`, {
        alarmDescription: `Site-to-Site VPN tunnel ${tunnelIndex + 1} is DOWN. Traffic should continue over the other tunnel.`,
        metric: new cloudwatch.Metric({
          namespace: 'AWS/VPN',
          metricName: 'TunnelState',
          dimensionsMap: {
            VpnId: vpnConnection.ref,
            TunnelIpAddress: tunnelIpAddress,
          },
          statistic: 'Maximum',
          period: cdk.Duration.minutes(5),
        }),
        threshold: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      });
    });

    new cdk.CfnOutput(this, 'VpnConnectionId', {
      value: vpnConnection.ref,
      description: 'Site-to-Site VPN connection with two tunnels.',
    });
    new cdk.CfnOutput(this, 'CustomerGatewayId', {
      value: customerGateway.ref,
    });
    new cdk.CfnOutput(this, 'VirtualPrivateGatewayId', {
      value: vpnGateway.ref,
    });
    new cdk.CfnOutput(this, 'TunnelLogGroupName', {
      value: tunnelLogGroup.logGroupName,
      description: 'KMS-encrypted Site-to-Site VPN tunnel logs, retained 400 days.',
    });
    preSharedKeys.forEach((secret, index) => {
      new cdk.CfnOutput(this, `Tunnel${index + 1}PreSharedKeySecretArn`, {
        value: secret.secretArn,
        description: `ARN of tunnel ${index + 1}'s PSK secret. Retrieve the value only when configuring the customer gateway; it is not a stack output.`,
      });
    });

    return { vpnConnectionId: vpnConnection.ref, tunnelLogGroup };
  }
}
