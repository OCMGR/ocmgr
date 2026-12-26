import { expect, it } from 'vitest';
import { createRoutine, DestinationConfigError, providerSettings } from '../src/index.js';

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

const url = 'https://api.anthropic.com/v1/claude_code/routines/trig_test/fire';
const token = 'test-only-token';
it.each([
  [{ url }, { token, other: token }, 'credentials.other', 'credentials.token'],
  [
    { fire_url: token },
    { token, other: token },
    'config.fire_url, credentials.other',
    'Paste the Fire URL',
  ],
  [{ url: token, extra: token }, { token }, 'config.extra', 'Paste the Fire URL'],
  [
    { url, instructions: 'x'.repeat(4001), extra: token },
    { token },
    'config.extra',
    '4,000 characters',
  ],
  [{ url }, { token: '', other: token }, 'credentials.other', 'Paste the API trigger token'],
] as const)(
  'names unknown routine fields beside specific hints (%#)',
  async (config, credentials, fields, hint) => {
    const refused = createRoutine(
      {} as never,
      { type: 'claude_routine', topics: '*', config, credentials },
      { type: 'user' },
    );
    await expect(refused).rejects.toMatchObject({
      message: expect.stringContaining(fields),
      hint: expect.stringContaining(hint),
    });
    await expect(refused).rejects.toMatchObject({
      message: expect.not.stringContaining(token),
      hint: expect.not.stringContaining(token),
    });
  },
);
