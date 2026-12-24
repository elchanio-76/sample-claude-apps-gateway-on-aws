import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

export interface NetworkStackProps extends cdk.StackProps {
  /**
   * On-premises CIDR ranges allowed to reach the admin console's private
   * subnets over HTTPS, for example an admin jump network.
   *
   * When set, a network ACL on the console subnets allows ingress on 443
   * only from these ranges. When omitted, no NACL is created and the
   * console subnets keep the VPC's default (allow-all) NACL, which is the
   * right choice while connectivity still comes from the bundled Client
   * VPN: Client VPN source-NATs clients to VPC addresses, so an on-premises
   * CIDR would not match. Set this only with connectivity that preserves
   * the on-premises source IP (Site-to-Site VPN or Transit Gateway).
   */
  readonly adminSourceCidrs?: string[];
}

/**
 * Networking for the Claude apps gateway reference architecture.
 *
 * Creates a dedicated VPC (not the account's default VPC -- more portable
 * for a public sample, since not every account has one) with:
 *   - 2 private subnets (with egress via NAT Gateway) for the gateway itself.
 *     Placing the gateway here, with no direct route to an internet gateway,
 *     is what makes ECS Express Mode provision an INTERNAL Application Load
 *     Balancer for it -- confirmed empirically: Express Mode derives public
 *     vs. private ingress from the subnets' own routing, not an explicit
 *     flag. This matches the deployment guide's "deploy on your private
 *     network" requirement for the gateway.
 *   - 2 dedicated private subnets for the admin console, separate from the
 *     gateway's so network rules can treat the two services differently.
 *     They are also PRIVATE_WITH_EGRESS: the console calls the gateway's
 *     internal ALB and AWS APIs, and until the interface endpoints in PLAN
 *     0.7 exist it reaches the AWS APIs through NAT. Their routing has no
 *     internet-gateway route, so Express Mode provisions an internal ALB
 *     for the console too (PLAN 0.4).
 *   - 2 public subnets that exist only for the NAT Gateway. No application
 *     resource is placed in them.
 *   - A managed NAT Gateway (one, in the first public subnet) for the
 *     private subnets' egress. The original manual deployment this repo is
 *     based on used a self-managed NAT EC2 instance to cut cost; this public
 *     version uses a standard NAT Gateway instead, trading a few dollars a
 *     month for one less moving part to operate. See docs/02-deploy.md for
 *     the cost note.
 *   - VPC interface endpoints for bedrock-runtime and secretsmanager, so
 *     the gateway's calls to Bedrock and Secrets Manager stay on the AWS
 *     network without needing the NAT Gateway for those two services.
 */
export class NetworkStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly privateSubnets: ec2.ISubnet[];
  public readonly adminConsoleSubnets: ec2.ISubnet[];
  public readonly gatewayTaskSecurityGroup: ec2.SecurityGroup;
  public readonly adminConsoleSecurityGroup: ec2.SecurityGroup;
  public readonly databaseSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        {
          name: 'public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          name: 'private',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: 24,
        },
        {
          name: 'admin-console',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: 24,
        },
      ],
    });

    // Select by subnet-group name, not `vpc.privateSubnets`: the latter
    // returns every PRIVATE_WITH_EGRESS subnet, which now includes the
    // admin console pair. Keeping these two lists separate is what lets the
    // gateway, database, and VPN stay on their own subnets.
    this.privateSubnets = this.vpc.selectSubnets({
      subnetGroupName: 'private',
    }).subnets;
    this.adminConsoleSubnets = this.vpc.selectSubnets({
      subnetGroupName: 'admin-console',
    }).subnets;

    // --- Security groups ---

    this.gatewayTaskSecurityGroup = new ec2.SecurityGroup(this, 'GatewayTaskSecurityGroup', {
      vpc: this.vpc,
      description: 'SG for the Claude gateway ECS Express Mode Fargate task (outbound to Aurora, Bedrock, Secrets Manager)',
      allowAllOutbound: true,
    });

    this.adminConsoleSecurityGroup = new ec2.SecurityGroup(this, 'AdminConsoleSecurityGroup', {
      vpc: this.vpc,
      description: 'SG for the admin console ECS Express Mode Fargate task (outbound to the gateway and AWS APIs)',
      allowAllOutbound: true,
    });

    this.databaseSecurityGroup = new ec2.SecurityGroup(this, 'DatabaseSecurityGroup', {
      vpc: this.vpc,
      description: 'SG for the Aurora Serverless v2 cluster backing the gateway',
      allowAllOutbound: true,
    });
    this.databaseSecurityGroup.addIngressRule(
      this.gatewayTaskSecurityGroup,
      ec2.Port.tcp(5432),
      'Allow the gateway task to reach Postgres',
    );

    // --- Admin console network ACL (optional) ---
    //
    // A NACL is stateless, so allowing admin HTTPS in requires a matching
    // egress rule for the ALB's responses, and the console's own outbound
    // calls need return traffic allowed back in. The return-traffic rule
    // uses ephemeral destination ports from 0.0.0.0/0 because responses
    // from AWS APIs arrive via the NAT Gateway with the remote public IP as
    // their source; it does not expose the console's HTTPS listener, which
    // is only reachable through the 443 rules below. The tasks have no
    // public IP and the NAT Gateway does not forward unsolicited inbound
    // connections.
    const adminSourceCidrs = props.adminSourceCidrs ?? [];
    if (adminSourceCidrs.length > 0) {
      const adminConsoleNacl = new ec2.NetworkAcl(this, 'AdminConsoleNetworkAcl', {
        vpc: this.vpc,
        subnetSelection: { subnets: this.adminConsoleSubnets },
      });

      // The ALB and its tasks share these two subnets, but ALB nodes can
      // forward to a task in the other AZ's subnet (cross-zone load
      // balancing). That traffic crosses the subnet boundary and therefore
      // the NACL, so allow it explicitly before the admin-source rules.
      this.adminConsoleSubnets.forEach((subnet, index) => {
        adminConsoleNacl.addEntry(`ConsoleInternalIngress${index}`, {
          cidr: ec2.AclCidr.ipv4(subnet.ipv4CidrBlock),
          ruleNumber: 50 + index,
          traffic: ec2.AclTraffic.allTraffic(),
          direction: ec2.TrafficDirection.INGRESS,
          ruleAction: ec2.Action.ALLOW,
        });
        adminConsoleNacl.addEntry(`ConsoleInternalEgress${index}`, {
          cidr: ec2.AclCidr.ipv4(subnet.ipv4CidrBlock),
          ruleNumber: 50 + index,
          traffic: ec2.AclTraffic.allTraffic(),
          direction: ec2.TrafficDirection.EGRESS,
          ruleAction: ec2.Action.ALLOW,
        });
      });

      adminSourceCidrs.forEach((cidr, index) => {
        adminConsoleNacl.addEntry(`AdminHttpsIngress${index}`, {
          cidr: ec2.AclCidr.ipv4(cidr),
          ruleNumber: 100 + index,
          traffic: ec2.AclTraffic.tcpPort(443),
          direction: ec2.TrafficDirection.INGRESS,
          ruleAction: ec2.Action.ALLOW,
        });
        adminConsoleNacl.addEntry(`AdminResponseEgress${index}`, {
          cidr: ec2.AclCidr.ipv4(cidr),
          ruleNumber: 100 + index,
          traffic: ec2.AclTraffic.tcpPortRange(1024, 65535),
          direction: ec2.TrafficDirection.EGRESS,
          ruleAction: ec2.Action.ALLOW,
        });
      });

      adminConsoleNacl.addEntry('ReturnTrafficIngress', {
        cidr: ec2.AclCidr.anyIpv4(),
        ruleNumber: 1000,
        traffic: ec2.AclTraffic.tcpPortRange(1024, 65535),
        direction: ec2.TrafficDirection.INGRESS,
        ruleAction: ec2.Action.ALLOW,
      });
      adminConsoleNacl.addEntry('DnsResponseIngress', {
        cidr: ec2.AclCidr.ipv4(this.vpc.vpcCidrBlock),
        ruleNumber: 1010,
        traffic: ec2.AclTraffic.udpPortRange(1024, 65535),
        direction: ec2.TrafficDirection.INGRESS,
        ruleAction: ec2.Action.ALLOW,
      });
      adminConsoleNacl.addEntry('HttpsEgress', {
        cidr: ec2.AclCidr.anyIpv4(),
        ruleNumber: 1000,
        traffic: ec2.AclTraffic.tcpPort(443),
        direction: ec2.TrafficDirection.EGRESS,
        ruleAction: ec2.Action.ALLOW,
      });
      adminConsoleNacl.addEntry('DnsUdpEgress', {
        cidr: ec2.AclCidr.ipv4(this.vpc.vpcCidrBlock),
        ruleNumber: 1010,
        traffic: ec2.AclTraffic.udpPort(53),
        direction: ec2.TrafficDirection.EGRESS,
        ruleAction: ec2.Action.ALLOW,
      });
      adminConsoleNacl.addEntry('DnsTcpEgress', {
        cidr: ec2.AclCidr.ipv4(this.vpc.vpcCidrBlock),
        ruleNumber: 1020,
        traffic: ec2.AclTraffic.tcpPort(53),
        direction: ec2.TrafficDirection.EGRESS,
        ruleAction: ec2.Action.ALLOW,
      });
    }

    // --- VPC interface endpoints ---
    // Both live in the private subnets, reachable only from inside the VPC.

    const vpcEndpointSecurityGroup = new ec2.SecurityGroup(this, 'VpcEndpointSecurityGroup', {
      vpc: this.vpc,
      description: 'SG for VPC interface endpoints (bedrock-runtime, secretsmanager)',
      allowAllOutbound: true,
    });
    vpcEndpointSecurityGroup.addIngressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.tcp(443),
      'Allow HTTPS from within the VPC',
    );

    this.vpc.addInterfaceEndpoint('BedrockRuntimeEndpoint', {
      service: new ec2.InterfaceVpcEndpointService(`com.amazonaws.${cdk.Stack.of(this).region}.bedrock-runtime`),
      subnets: { subnets: this.privateSubnets },
      securityGroups: [vpcEndpointSecurityGroup],
      privateDnsEnabled: true,
    });

    this.vpc.addInterfaceEndpoint('SecretsManagerEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
      subnets: { subnets: this.privateSubnets },
      securityGroups: [vpcEndpointSecurityGroup],
      privateDnsEnabled: true,
    });
  }
}
