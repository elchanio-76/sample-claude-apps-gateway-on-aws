import { ECSClient } from '@aws-sdk/client-ecs';
import { patchServiceEnvironment } from './express-service-env';

const client = new ECSClient({});

interface ResourceProperties {
  serviceArn: string;
  realPublicUrl: string;
}

interface CloudFormationCustomResourceEvent {
  RequestType: 'Create' | 'Update' | 'Delete';
  PhysicalResourceId?: string;
  ResourceProperties: ResourceProperties;
}

/**
 * Patches the admin console's PUBLIC_URL environment variable to its
 * real, now-known ECS Express Mode endpoint. Same pattern and same fix
 * as lib/lambda/gateway-url-fixer.ts -- see that file's comment for why
 * this is bundled via NodejsFunction rather than lambda.Code.fromInline,
 * and express-service-env.ts for the update semantics.
 */
export const handler = async (event: CloudFormationCustomResourceEvent) => {
  if (event.RequestType === 'Delete') {
    return { PhysicalResourceId: event.PhysicalResourceId };
  }

  const { serviceArn, realPublicUrl } = event.ResourceProperties;
  const result = await patchServiceEnvironment(client, serviceArn, 'PUBLIC_URL', realPublicUrl);
  console.log(`PUBLIC_URL ${result} for ${serviceArn}`);

  return { PhysicalResourceId: `admin-console-url-fixer-${serviceArn}` };
};
