import * as fs from 'fs';
import * as path from 'path';

// PLAN 0.14: the gateway's built-in catalog defaults to US cross-region
// profiles and does not infer the eu. prefix from the upstream region.
// Non-US Bedrock regions require an explicit models: block, so this test
// guards the config against a silent return to US routing.
describe('gateway.yaml EU model routing', () => {
  const config = fs.readFileSync(
    path.join(__dirname, '..', '..', 'gateway', 'gateway.yaml'),
    'utf8',
  );

  test('disables the US-default built-in catalog', () => {
    expect(config).toContain('auto_include_builtin_models: false');
  });

  test('maps every default model to its EU inference profile', () => {
    expect(config).toContain('bedrock: eu.anthropic.claude-opus-4-8');
    expect(config).toContain('bedrock: eu.anthropic.claude-sonnet-4-6');
    expect(config).toContain(
      'bedrock: eu.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
  });

  test('contains no US or global profile mapping', () => {
    expect(config).not.toMatch(/bedrock:\s+us\./);
    expect(config).not.toMatch(/bedrock:\s+global\./);
    expect(config).not.toMatch(/bedrock:\s+apac\./);
  });
});
