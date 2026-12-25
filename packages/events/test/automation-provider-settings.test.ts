import { expect, it } from 'vitest';
import { DestinationConfigError, providerSettings } from '../src/index.js';

const settings = (endpoint: string) =>
  providerSettings(
    'n8n',
    {
      workflow: 'Welcome',
      workflow_id: 'wf1',
      reporter_key: '00000000-0000-4000-8000-000000000001',
    },
    { token: 'token-token-token', endpoint },
  );

// A refinement runs on text `z.url()` has refused, so it must not parse it unguarded.
it.each(['n8n.example.com/webhook/x', 'not a url', '', 'http://n8n.example.com/webhook/x'])(
  'refuses the webhook address %j as settings to fix',
  (endpoint) => {
    expect(() => settings(endpoint)).toThrow(DestinationConfigError);
  },
);

it('accepts a published n8n webhook address', () => {
  const endpoint = 'https://n8n.example.com/webhook/x';
  expect(settings(endpoint).secrets).toMatchObject({ endpoint });
});

it('names the refused fields, and never their values', () => {
  const secret = 'not-a-url-but-a-secret';
  const refused = (config: Record<string, string>, credentials: Record<string, string>) => {
    try {
      providerSettings('n8n', config, credentials);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('the settings were accepted');
  };
  const message = refused(
    { workflow: 'Welcome', workflow_id: 'wf1', colour: 'red' },
    { token: 'token-token-token', endpoint: secret },
  );
  expect(message).toContain('config.colour (unknown)');
  expect(message).toContain('credentials.endpoint');
  expect(message).not.toContain('credentials.token');
  expect(message).not.toContain(secret);
});
