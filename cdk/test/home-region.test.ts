import * as cdk from 'aws-cdk-lib';
import {
  DEFAULT_HOME_REGION,
  resolveHomeRegion,
} from '../lib/home-region';

describe('home region', () => {
  test('defaults to an EU region', () => {
    const app = new cdk.App();
    expect(resolveHomeRegion(app)).toBe(DEFAULT_HOME_REGION);
    expect(DEFAULT_HOME_REGION).toMatch(/^eu-/);
  });

  test('accepts another EU region from context', () => {
    const app = new cdk.App();
    app.node.setContext('region', 'eu-west-1');
    expect(resolveHomeRegion(app)).toBe('eu-west-1');
  });

  test.each(['us-east-1', 'us-east-2', 'ap-southeast-2', 'global'])(
    'rejects non-EU region %s',
    (region) => {
      const app = new cdk.App();
      app.node.setContext('region', region);
      expect(() => resolveHomeRegion(app)).toThrow(/must be an EU region/);
    },
  );
});
