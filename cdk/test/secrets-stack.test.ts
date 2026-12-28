import { Template } from 'aws-cdk-lib/assertions';
import { SecretsStack } from '../lib/secrets-stack';
import { FixtureStack, TEST_ENV, createTestApp } from './helpers';

describe('SecretsStack', () => {
  const oidcClientSecretArn =
    'arn:aws:secretsmanager:eu-central-1:123456789012:secret:okta-client-secret-AbCdEf';
  const app = createTestApp();
  const fixture = new FixtureStack(app, 'Fixture');
  const stack = new SecretsStack(app, 'Secrets', {
    env: TEST_ENV,
    postgresUrl: fixture.secrets.postgresUrl,
    oidcClientSecretArn,
  });
  const template = Template.fromStack(stack);

  test('creates only the three internally-generated secrets', () => {
    // PLAN 0.11: the OIDC client secret is created out of band and
    // imported by ARN, so this stack has no Secrets Manager resource for
    // it and `cdk destroy` cannot delete it.
    template.resourceCountIs('AWS::SecretsManager::Secret', 3);
  });

  test('generates values for the three internally-owned secrets', () => {
    const resources = template.findResources('AWS::SecretsManager::Secret');
    const generated = Object.values(resources).filter(
      (resource) => resource.Properties.GenerateSecretString,
    );
    expect(generated).toHaveLength(3);
    for (const resource of generated) {
      expect(resource.Properties.GenerateSecretString).toMatchObject({
        PasswordLength: 44,
        ExcludePunctuation: true,
      });
    }
  });

  test('never synthesizes an external secret value into the template', () => {
    const resources = template.findResources('AWS::SecretsManager::Secret');
    for (const resource of Object.values(resources)) {
      expect(resource.Properties.SecretString).toBeUndefined();
    }
    // The imported secret contributes only its ARN (as an output here),
    // never a SecretString or a stack-created secret resource.
    expect(JSON.stringify(template.toJSON())).toContain(oidcClientSecretArn);
  });

  test('exports the imported OIDC client secret ARN for operators', () => {
    template.hasOutput('OidcClientSecretArn', { Value: oidcClientSecretArn });
  });
});
