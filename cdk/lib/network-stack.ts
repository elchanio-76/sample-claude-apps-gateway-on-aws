import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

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
 *   - 2 public subnets that exist only for the NAT Gateway. No application
 *     resource is placed in them.
 *   - A managed NAT Gateway (one, in the first public subnet) for the
 *     private subnets' egress. The original manual deployment this repo is
 *     based on used a self-managed NAT EC2 instance to cut cost; this public
 *     version uses a standard NAT Gateway instead, trading a few dollars a
 *     month for one less moving part to operate. See docs/02-deploy.md for
 *     the cost note.
 *   - VPC endpoints for the AWS APIs the services use, so that traffic stays
 *     on the AWS network instead of paying NAT data-processing charges:
 *     interface endpoints for STS, CloudWatch Logs, ECR API/Docker, KMS,
 *     SSM, CloudWatch monitoring, ECS, Bedrock (runtime and control plane)
 *     and Secrets Manager, plus an S3 gateway endpoint for ECR layer
 *     downloads and build assets. Private DNS is enabled, so existing
 *     service hostnames resolve to the endpoint ENIs without application
 *     changes (PLAN 0.7).
 */
export class NetworkStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly privateSubnets: ec2.ISubnet[];
  public readonly adminConsoleSubnets: ec2.ISubnet[];
  public readonly gatewayTaskSecurityGroup: ec2.SecurityGroup;
  public readonly adminConsoleSecurityGroup: ec2.SecurityGroup;
  public readonly databaseSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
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
    // gateway, database, and private-connectivity routing stay on their own subnets.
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

    // --- VPC endpoints (PLAN 0.7) ---
    // Interface endpoints live in every private subnet (gateway and admin
    // console pairs), so each service has a local endpoint ENI in its own
    // AZ and no AWS API call needs the NAT gateway. Private DNS is enabled
    // on all of them: existing SDK/CLI hostnames such as
    // `sts.<region>.amazonaws.com` and `<account>.dkr.ecr.<region>.amazonaws.com`
    // resolve to the endpoint ENIs without application changes. The
    // endpoint security group is shared; its only ingress is HTTPS from
    // the VPC CIDR.

    const vpcEndpointSecurityGroup = new ec2.SecurityGroup(this, 'VpcEndpointSecurityGroup', {
      vpc: this.vpc,
      description: 'SG for VPC interface endpoints (HTTPS from within the VPC only)',
      allowAllOutbound: true,
    });
    vpcEndpointSecurityGroup.addIngressRule(
      ec2.Peer.ipv4(this.vpc.vpcCidrBlock),
      ec2.Port.tcp(443),
      'Allow HTTPS from within the VPC',
    );

    const endpointSubnets = {
      subnets: [...this.privateSubnets, ...this.adminConsoleSubnets],
    };

    const interfaceEndpoints: Array<[string, ec2.IInterfaceVpcEndpointService]> = [
      ['BedrockRuntimeEndpoint', ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME],
      ['SecretsManagerEndpoint', ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER],
      ['StsEndpoint', ec2.InterfaceVpcEndpointAwsService.STS],
      ['CloudWatchLogsEndpoint', ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS],
      ['EcrApiEndpoint', ec2.InterfaceVpcEndpointAwsService.ECR],
      ['EcrDockerEndpoint', ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER],
      ['KmsEndpoint', ec2.InterfaceVpcEndpointAwsService.KMS],
      ['SsmEndpoint', ec2.InterfaceVpcEndpointAwsService.SSM],
      ['CloudWatchMonitoringEndpoint', ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_MONITORING],
      ['EcsEndpoint', ec2.InterfaceVpcEndpointAwsService.ECS],
      ['BedrockEndpoint', ec2.InterfaceVpcEndpointAwsService.BEDROCK],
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
    // machine's source-asset copies, so it is routed from both private
    // subnet pairs. The NAT gateway still handles the Claude release
    // site, the IdP, and any AWS API without an endpoint here.
    this.vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [
        { subnets: this.privateSubnets },
        { subnets: this.adminConsoleSubnets },
      ],
    });
  }
}
