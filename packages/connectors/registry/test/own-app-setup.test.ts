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
      expect.objectContaining({ label: 'JavaScript origins', value: 'Leave empty' }),
    ]),
  );
  expect(result?.ownApp?.steps[3]?.inputs).toEqual(['clientId', 'clientSecret']);
  expect(result?.humanSteps).toHaveLength(4);
  expect(result?.instanceApp).toBe(false);
});

it('keeps the cell callback in the own-app disclosure when the Google instance app is configured', () => {
  vi.stubEnv('OCMGR_AUTH_SECRET', 'a'.repeat(32));
  vi.stubEnv('OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID', 'fixture-client');
  vi.stubEnv('OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET', 'fixture-secret');
  const result = describeConnector('piece:google-sheets', 'https://cell.test');
  expect(result?.instanceApp).toBe(true);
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
        value: 'Shown after you connect. It carries a secret, so Datum makes it for you.',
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
