import { loadSinkCatalogue } from '@ocmgr/connector-catalogue';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectorDescription, describeConnector, lookupConnector } from '../src/index.js';

afterEach(() => vi.unstubAllEnvs());

it('serves the four Google steps from the sink descriptor with its exact scope and callback', () => {
  vi.stubEnv('OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID', '');
  vi.stubEnv('OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET', '');
  const result = describeConnector('piece:google-sheets', 'https://cell.test/');
  expect(ConnectorDescription.safeParse(result).success).toBe(true);
  expect(result?.ownApp?.steps).toHaveLength(4);
  expect(result?.ownApp?.steps[1]?.values[0]?.value).toBe(
    'https://www.googleapis.com/auth/drive.file',
  );
  expect(result?.ownApp?.steps[1]?.warning).toContain('7 days');
  expect(result?.ownApp?.steps[2]?.values).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: 'Application type', value: 'Web application' }),
      expect.objectContaining({
        label: 'Redirect URI',
        value: 'https://cell.test/connect/piece%3Agoogle-sheets/callback',
        copy: true,
      }),
      expect.objectContaining({ label: 'JavaScript origins', kind: 'empty' }),
    ]),
  );
  expect(result?.ownApp?.steps[3]?.inputs).toEqual(['clientId', 'clientSecret']);
  expect(result?.humanSteps).toHaveLength(4);
  expect(result?.instanceApp).toBe(false);
});

it('keeps the cell callback in the own-app disclosure when the Google instance app is configured', () => {
  vi.stubEnv('OCMGR_AUTH_SECRET', 'a'.repeat(32));
  vi.stubEnv('OCMGR_PUBLIC_URL', 'https://cell.test');
  vi.stubEnv('OCMGR_OAUTH_RELAY_URL', 'https://login.ocmgr.com');
  vi.stubEnv('OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID', 'fixture-client');
  vi.stubEnv('OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET', 'fixture-secret');
  const result = describeConnector('piece:google-sheets', 'https://cell.test');
  expect(result?.instanceApp).toBe(true);
  expect(result?.ownApp?.instance?.values.some((row) => row.label === 'Permission')).toBe(true);
  expect(JSON.stringify(result)).not.toContain('login.ocmgr.com');
  expect(result?.ownApp?.steps[2]?.values[1]?.value).toBe(
    'https://cell.test/connect/piece%3Agoogle-sheets/callback',
  );
  expect(JSON.stringify(result)).not.toContain('fixture-secret');
});

it('uses HubSpot source scopes and the reviewed destination scopes, deferring its secret webhook URL', () => {
  vi.stubEnv('OCMGR_HUBSPOT_APP_CLIENT_ID', '');
  vi.stubEnv('OCMGR_HUBSPOT_APP_CLIENT_SECRET', '');
  const result = describeConnector('piece:hubspot', 'https://cell.test');
  const steps = result?.ownApp?.steps;
  expect(steps).toHaveLength(5);
  const auth = lookupConnector('piece:hubspot')?.setup.auth;
  if (auth?.kind !== 'oauth2') throw new Error('Expected OAuth');
  expect(steps?.[2]?.values[0]?.value).toBe(auth.scopes.join(' '));
  const sinks = loadSinkCatalogue().byId;
  expect(steps?.[2]?.values[1]?.value).toBe(
    [
      ...(sinks.get('hubspot')?.sink.scopes ?? []),
      ...(sinks.get('hubspot-companies')?.sink.scopes ?? []),
    ].join(' '),
  );
  expect(steps?.[4]).toMatchObject({
    afterConnect: true,
    values: [
      {
        label: 'Target URL',
        kind: 'after_connect',
        note: 'Shown after you connect. It carries a secret, so Datum makes it for you.',
      },
      {
        label: 'Subscriptions',
        value: [
          'contact.creation',
          'contact.propertyChange',
          'contact.associationChange',
          'company.creation',
          'company.propertyChange',
        ],
      },
    ],
  });
  expect(JSON.stringify(result?.ownApp)).not.toContain('<CALLBACK_URL>');
});

const guidedKinds = [
  'piece:google-sheets',
  'piece:hubspot',
  'slack',
  'piece:typeform',
  'piece:calendly',
  'discord',
  'github',
  'piece:youtube',
  'piece:zoom',
  'piece:salesforce',
  'meetup',
  'piece:reddit',
  'bettermode',
];
it.each(guidedKinds)(
  '%s has a guide whose required scopes and input names match its descriptor',
  (kind) => {
    const connector = lookupConnector(kind);
    if (!connector?.setup.ownApp) throw new Error(`Missing guide for ${kind}`);
    const result = describeConnector(kind, 'https://cell.test');
    const guide = result?.ownApp;
    expect(guide).toBeDefined();
    const values = guide?.steps.flatMap((step) => step.values) ?? [];
    if (connector.setup.auth?.kind === 'oauth2') {
      const scopes = values
        .filter(
          (row) =>
            ['scope', 'scopes'].includes(row.kind ?? '') &&
            (!row.group || row.group === 'Required'),
        )
        .flatMap((row) => (Array.isArray(row.value) ? row.value : (row.value ?? '').split(/\s+/)));
      expect(scopes).toEqual(connector.setup.auth.scopes);
    }
    for (const name of guide?.steps.flatMap((step) => step.inputs ?? []) ?? [])
      expect(result?.inputs.some((input) => input.name === name)).toBe(true);
    const prose = result?.humanSteps.map((step) => step.what_to_say).join(' ');
    for (const row of values.filter((row) => row.copy))
      for (const value of Array.isArray(row.value) ? row.value : [row.value])
        expect(prose).toContain(value);
    expect(JSON.stringify(guide)).not.toMatch(
      /<(?:PUBLIC_URL|REDIRECT_URI|CALLBACK_URL|SCOPES|OPTIONAL_SCOPES)>/,
    );
  },
);

it.each([
  [
    'slack',
    {
      OCMGR_SLACK_APP_ID: 'ATEST',
      OCMGR_SLACK_APP_CLIENT_ID: 'client',
      OCMGR_SLACK_APP_CLIENT_SECRET: 'secret',
      OCMGR_SLACK_APP_SIGNING_SECRET: 'signing',
    },
  ],
  [
    'github',
    {
      OCMGR_GITHUB_APP_ID: '123',
      OCMGR_GITHUB_APP_SLUG: 'fixture-app',
      OCMGR_GITHUB_APP_CLIENT_ID: 'client',
      OCMGR_GITHUB_APP_CLIENT_SECRET: 'secret',
      OCMGR_GITHUB_APP_PRIVATE_KEY: 'fixture-pem',
      OCMGR_GITHUB_APP_WEBHOOK_SECRET: 'signing',
    },
  ],
  [
    'discord',
    {
      OCMGR_DISCORD_APP_ID: '123',
      OCMGR_DISCORD_APP_CLIENT_SECRET: 'secret',
      OCMGR_DISCORD_APP_BOT_TOKEN: 'bot',
    },
  ],
] as const)('offers the supported customer path beside the %s instance app', (kind, env) => {
  vi.stubEnv('OCMGR_AUTH_SECRET', 'a'.repeat(32));
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const result = describeConnector(kind, 'https://cell.test');
  expect(result?.instanceApp).toBe(true);
  expect(result?.ownApp?.customerApp).toBe(true);
  expect(result?.ownApp?.instance?.values.some((row) => row.label === 'Permission')).toBe(true);
  expect(JSON.stringify(result)).not.toContain('fixture-pem');
});
