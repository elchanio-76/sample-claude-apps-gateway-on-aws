import * as cdk from 'aws-cdk-lib';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';

export interface SecretsStackProps extends cdk.StackProps {
  readonly postgresUrl: secretsmanager.Secret;
  // ARN of the pre-created Secrets Manager secret holding the Okta OIDC
  // client secret (docs/01-prerequisites.md). PLAN 0.11: only this ARN
  // passes through CDK context and the synthesized template, never the
  // secret value. The secret must exist before the gateway ECS service
  // starts, because the gateway requires client_secret at boot.
  readonly oidcClientSecretArn: string;
}

export interface GatewaySecrets {
  readonly jwtSecret: secretsmanager.Secret;
  // Imported by ARN, so this is an ISecret rather than a stack-owned
  // Secret. Its value is never read or synthesized by CDK.
  readonly oidcClientSecret: secretsmanager.ISecret;
  readonly postgresUrl: secretsmanager.Secret;
  readonly adminWriteKey: secretsmanager.Secret;
}

/**
 * Every generated secret the gateway and admin console need, except the
 * database connection URL (created in database-stack.ts, since it's
 * derived from the Aurora cluster).
 *
 * The OIDC client secret is the one secret here that ISN'T generated --
 * it's external configuration from your Okta app registration. PLAN 0.11
 * imports it by ARN from a secret created out of band, so its value never
 * passes through CDK context or the synthesized template. The secret must
 * exist BEFORE the gateway's ECS service is ever created: the gateway
 * validates its config schema at boot and treats client_secret as
 * required, so an empty placeholder caused an earlier draft to
 * crash-loop and roll back the whole stack before a human could patch it.
 */
export class SecretsStack extends cdk.Stack {
  public readonly gatewaySecrets: GatewaySecrets;
  public readonly consoleSessionSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: SecretsStackProps) {
    super(scope, id, props);

    // No explicit secretName: CloudFormation generates a unique physical
    // name per stack (e.g. ClaudeGatewaySecretsStack-GatewayJwtSecret-xxxxx).
    // An earlier draft hardcoded plain names like "gateway-jwt-secret" --
    // that collides if this stack is ever deployed more than once in the
    // same account/region (confirmed the hard way: colliding with an
    // existing manually-created secret of the same name caused a real
    // CREATE_FAILED/rollback during this repo's own fresh-deploy test).
    // The gateway/console only ever reference these secrets by ARN (passed
    // through as CDK props), so the generated name doesn't need to be
    // predictable.
    const jwtSecret = new secretsmanager.Secret(this, 'GatewayJwtSecret', {
      description: 'JWT signing secret for Claude apps gateway sessions',
      generateSecretString: {
        passwordLength: 44, // ~32 bytes of entropy base64-encoded, matching `openssl rand -base64 32`
        excludePunctuation: true,
      },
    });

    // Imported by ARN, not created here. Whoever owns the Okta app
    // registration creates and rotates the secret out of band; this stack
    // only references it, so `cdk destroy` never deletes it and its value
    // never appears in cdk.out or cdk.context.json.
    const oidcClientSecret = secretsmanager.Secret.fromSecretCompleteArn(
      this,
      'GatewayOidcClientSecret',
      props.oidcClientSecretArn,
    );

    const adminWriteKey = new secretsmanager.Secret(this, 'GatewayAdminWriteKey', {
      description: 'Admin API write key for the Claude apps gateway spend-limits API (out-of-band CLI/automation verification only; the admin console never uses this -- it authenticates as the signed-in admin instead)',
      generateSecretString: {
        passwordLength: 44,
        excludePunctuation: true,
      },
    });

    this.gatewaySecrets = {
      jwtSecret,
      oidcClientSecret,
      postgresUrl: props.postgresUrl,
      adminWriteKey,
    };

    this.consoleSessionSecret = new secretsmanager.Secret(this, 'AdminConsoleSessionSecret', {
      description: 'Session signing key for the Claude gateway admin console',
      generateSecretString: {
        passwordLength: 44,
        excludePunctuation: true,
      },
    });

    // The secret is created out of band (docs/01-prerequisites.md), so this
    // output is a convenience for operators who want to confirm which ARN
    // the deployment references. Deploy no longer depends on populating
    // the secret manually after the fact.
    new cdk.CfnOutput(this, 'OidcClientSecretArn', {
      value: oidcClientSecret.secretArn,
      description: 'ARN of the pre-created Okta OIDC client secret referenced by the gateway.',
    });
  }
}
