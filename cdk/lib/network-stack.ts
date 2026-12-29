import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";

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
 *     internal ALB and AWS APIs through the VPC endpoints below. Their
 *     routing has no internet-gateway route, so Express Mode provisions
 *     an internal ALB for the console too (PLAN 0.4).
 *   - 2 dedicated private subnets for the temporary image builder, so the
 *     optional egress firewall can allow the Claude release site for the
 *     build machine only (PLAN 0.8).
 *   - 2 public subnets that exist only for the NAT Gateway. No application
 *     resource is placed in them.
 *   - When `egressFirewall` is true, 2 dedicated firewall subnets hold the
 *     Network Firewall endpoints. The three workload subnet pairs become
 *     PRIVATE_ISOLATED and the optional EgressFirewallStack routes their
 *     default traffic through those endpoints; when false, no firewall
 *     subnet exists and the workload subnets use NAT directly.
 *   - A managed NAT Gateway (one, in the first public subnet) for the
 *     private subnets' egress. The original manual deployment this repo is
 *     based on used a self-managed NAT EC2 instance to cut cost; this public
 *     version uses a standard NAT Gateway instead, trading a few dollars a
 *     month for one less moving part to operate. See docs/02-deploy.md for
 *     the cost note.
 *   - VPC endpoints for the AWS APIs the services use, so that traffic stays
 *     on the AWS network instead of paying NAT data-processing charges:
 *     interface endpoints for STS, CloudWatch Logs, ECR API/Docker, KMS,
 *     SSM (including SSM Messages and EC2 Messages for agent control
 *     traffic), CloudWatch monitoring, ECS, Bedrock (runtime and control
 *     plane) and Secrets Manager, plus an S3 gateway endpoint for ECR layer
 *     downloads and build assets. Private DNS is enabled, so existing
 *     service hostnames resolve to the endpoint ENIs without application
 *     changes (PLAN 0.7).
 */
export interface NetworkStackProps extends cdk.StackProps {
  /**
   * Route private subnet egress through the optional AWS Network Firewall
   * instead of directly through NAT (PLAN 0.8).
   *
   * When true, the gateway, admin-console and build subnets are created
   * without a default NAT route, and a dedicated firewall subnet pair with
   * NAT egress is created for the Network Firewall endpoints. The optional
   * `EgressFirewallStack` owns the routes from the private subnets to those
   * endpoints, so the network stack must not create a competing 0.0.0.0/0
   * route for the same route tables.
   *
   * When false (the default), every private subnet keeps its normal NAT
   * egress and no firewall subnet is created.
   */
  readonly egressFirewall?: boolean;
}

export class NetworkStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly publicSubnets: ec2.ISubnet[];
  public readonly privateSubnets: ec2.ISubnet[];
  public readonly adminConsoleSubnets: ec2.ISubnet[];
  public readonly buildSubnets: ec2.ISubnet[];
  /** Empty unless `egressFirewall` is true. */
  public readonly firewallSubnets: ec2.ISubnet[];
  public readonly gatewayTaskSecurityGroup: ec2.SecurityGroup;
  public readonly adminConsoleSecurityGroup: ec2.SecurityGroup;
  public readonly databaseSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps = {}) {
    super(scope, id, props);

    const egressFirewall = props.egressFirewall ?? false;
    const privateSubnetType = egressFirewall
      ? ec2.SubnetType.PRIVATE_ISOLATED
      : ec2.SubnetType.PRIVATE_WITH_EGRESS;

    this.vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        {
          name: "public",
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          name: "private",
          subnetType: privateSubnetType,
          cidrMask: 24,
        },
        {
          name: "admin-console",
          subnetType: privateSubnetType,
          cidrMask: 24,
        },
        {
          // The temporary image builder has its own subnet pair so the
          // optional egress firewall can allow the Claude release site for
          // the build machine only, without also allowing it for the
          // long-lived gateway and admin-console tasks (PLAN 0.8).
          name: "build",
          subnetType: privateSubnetType,
          cidrMask: 24,
        },
        ...(egressFirewall
          ? [
              {
                // Network Firewall endpoints must live in dedicated
                // subnets, one per AZ. These subnets route to NAT; the
                // private subnets route to the firewall endpoints.
                name: "firewall",
                subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
                cidrMask: 28,
              },
            ]
          : []),
      ],
    });

    // Select by subnet-group name, not `vpc.privateSubnets`: the latter
    // returns every PRIVATE_WITH_EGRESS subnet, which now includes the
    // admin console, build and (when enabled) firewall pairs. Keeping the
    // lists separate is what lets each workload's routing stay independent.
    this.publicSubnets = this.vpc.publicSubnets;
    this.privateSubnets = this.vpc.selectSubnets({
      subnetGroupName: "private",
    }).subnets;
    this.adminConsoleSubnets = this.vpc.selectSubnets({
      subnetGroupName: "admin-console",
    }).subnets;
    this.buildSubnets = this.vpc.selectSubnets({
      subnetGroupName: "build",
    }).subnets;
    this.firewallSubnets = egressFirewall
      ? this.vpc.selectSubnets({ subnetGroupName: "firewall" }).subnets
      : [];

    // --- Security groups ---

    this.gatewayTaskSecurityGroup = new ec2.SecurityGroup(
      this,
      "GatewayTaskSecurityGroup",
      {
        vpc: this.vpc,
        description:
          "SG for the Claude gateway ECS Express Mode Fargate task (outbound to Aurora, Bedrock, Secrets Manager)",
        allowAllOutbound: true,
      },
    );

    this.adminConsoleSecurityGroup = new ec2.SecurityGroup(
      this,
      "AdminConsoleSecurityGroup",
      {
        vpc: this.vpc,
        description:
          "SG for the admin console ECS Express Mode Fargate task (outbound to the gateway and AWS APIs)",
        allowAllOutbound: true,
      },
    );

    this.databaseSecurityGroup = new ec2.SecurityGroup(
      this,
      "DatabaseSecurityGroup",
      {
        vpc: this.vpc,
        description:
          "SG for the Aurora Serverless v2 cluster backing the gateway",
        allowAllOutbound: true,
      },
    );
    this.databaseSecurityGroup.addIngressRule(
      this.gatewayTaskSecurityGroup,
      ec2.Port.tcp(5432),
      "Allow the gateway task to reach Postgres",
    );

    // --- VPC endpoints (PLAN 0.7) ---
    // Interface endpoints live in every private subnet (gateway and admin
    // console pairs), so each service has a local endpoint ENI in its own
    // AZ and no AWS API call needs the NAT gateway. Private DNS is enabled
    // on all of them: existing SDK/CLI hostnames such as
    // `sts.<region>.amazonaws.com` and `<account>.dkr.ecr.<region>.amazonaws.com`
    // resolve to the endpoint ENIs without application changes. The
    // endpoint security group is shared; its only ingress is HTTPS from
    // the VPC CIDR.

    const vpcEndpointSecurityGroup = new ec2.SecurityGroup(
      this,
      "VpcEndpointSecurityGroup",
      {
        vpc: this.vpc,
        description:
          "SG for VPC interface endpoints (HTTPS from within the VPC only)",
        allowAllOutbound: true,
      },
    );
    vpcEndpointSecurityGroup.addIngressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.tcp(443),
      "Allow HTTPS from within the VPC",
    );

    const endpointSubnets = {
      // An interface endpoint accepts one subnet per AZ, not one per
      // workload pair. Place one ENI in each gateway subnet and let the
      // admin-console/build subnets reach them over the VPC-local route.
      // The endpoint security group allows HTTPS from the whole VPC CIDR.
      subnets: this.privateSubnets,
    };

    const interfaceEndpoints: Array<
      [string, ec2.IInterfaceVpcEndpointService]
    > = [
      [
        "BedrockRuntimeEndpoint",
        ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME,
      ],
      [
        "SecretsManagerEndpoint",
        ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
      ],
      ["StsEndpoint", ec2.InterfaceVpcEndpointAwsService.STS],
      [
        "CloudWatchLogsEndpoint",
        ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
      ],
      ["EcrApiEndpoint", ec2.InterfaceVpcEndpointAwsService.ECR],
      ["EcrDockerEndpoint", ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER],
      ["KmsEndpoint", ec2.InterfaceVpcEndpointAwsService.KMS],
      ["SsmEndpoint", ec2.InterfaceVpcEndpointAwsService.SSM],
      // Run Command and Session Manager use these service endpoints. Without
      // them the optional default-deny firewall blocks the SSM agent's
      // control channel even though the base `ssm` endpoint is present.
      ["SsmMessagesEndpoint", ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES],
      ["Ec2MessagesEndpoint", ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES],
      [
        "CloudWatchMonitoringEndpoint",
        ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_MONITORING,
      ],
      ["EcsEndpoint", ec2.InterfaceVpcEndpointAwsService.ECS],
      ["BedrockEndpoint", ec2.InterfaceVpcEndpointAwsService.BEDROCK],
    ];

    for (const [id, service] of interfaceEndpoints) {
      this.vpc.addInterfaceEndpoint(id, {
        service,
        subnets: endpointSubnets,
        securityGroups: [vpcEndpointSecurityGroup],
        privateDnsEnabled: true,
      });
    }

    // S3 uses a gateway endpoint (no hourly charge), not an interface
    // endpoint. It carries ECR image-layer downloads and the build
    // machine's source-asset copies, so it is routed from all three
    // private subnet pairs. The NAT gateway still handles the Claude
    // release site, the IdP, and any AWS API without an endpoint here.
    this.vpc.addGatewayEndpoint("S3Endpoint", {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [
        { subnets: this.privateSubnets },
        { subnets: this.adminConsoleSubnets },
        { subnets: this.buildSubnets },
      ],
    });
  }
}
