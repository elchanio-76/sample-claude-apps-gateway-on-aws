import * as cdk from 'aws-cdk-lib';

// EU data residency is a deployment invariant for this reference
// architecture, not a tunable. Bedrock inference is restricted to
// eu.anthropic.* inference profiles (PLAN 0.14), so deploying the stacks
// into a non-EU region would either fail at inference time or, worse,
// invite a later edit that widens IAM back to US/global profiles.
export const DEFAULT_HOME_REGION = 'eu-central-1';

/**
 * Resolve the single home region for every stack.
 *
 * The region context defaults to an EU region and must start with `eu-`.
 * CDK_DEFAULT_REGION is deliberately not used: an operator with a US
 * profile configured must not be able to deploy this architecture outside
 * the EU by accident. Pass `-c region=eu-west-1` (or another EU region)
 * to choose a different home region.
 */
export function resolveHomeRegion(app: cdk.App): string {
  const configured = app.node.tryGetContext('region');
  const region = configured === undefined
    ? DEFAULT_HOME_REGION
    : String(configured);

  if (!/^eu-[a-z0-9-]+$/.test(region)) {
    throw new Error(
      `The home region must be an EU region (eu-*) so Bedrock inference and all logs stay in the EU (PLAN 0.14). ` +
      `Got region=${region}. Pass -c region=eu-central-1 (or another eu-* region), and remove any non-EU region from cdk.context.json.`,
    );
  }
  return region;
}
