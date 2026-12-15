import {
  COMPANY_PROPERTIES,
  CONTACT_PROPERTIES,
  loadSinkCatalogue,
} from '@ocmgr/connector-catalogue';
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
        label: 'Authorized redirect URIs',
        value: 'https://cell.test/connect/piece%3Agoogle-sheets/callback',
        copy: true,
      }),
      expect.objectContaining({ label: 'Authorized JavaScript origins', kind: 'empty' }),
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
  expect(result?.inputs.some((input) => ['clientId', 'clientSecret'].includes(input.name))).toBe(
    false,
  );
  expect(result?.ownApp?.inputs?.map((input) => [input.name, input.required])).toEqual([
    ['clientId', true],
    ['clientSecret', true],
  ]);
  expect(result?.humanSteps[0]?.what_to_say).toContain('Press Connect and approve Datum in Google');
  expect(result?.humanSteps[0]?.human_url).toBe(
    'https://cell.test/settings/destinations/connect/piece%3Agoogle-sheets',
  );
  expect(result?.ownApp?.instance?.values.some((row) => row.label === 'Permission')).toBe(true);
  expect(JSON.stringify(result)).not.toContain('login.ocmgr.com');
  expect(result?.ownApp?.steps[2]?.values[1]?.value).toBe(
    'https://cell.test/connect/piece%3Agoogle-sheets/callback',
  );
  expect(JSON.stringify(result)).not.toContain('fixture-secret');
});

it('uses HubSpot project auth with descriptor scopes and defers its secret webhook URL', () => {
  vi.stubEnv('OCMGR_HUBSPOT_APP_CLIENT_ID', '');
  vi.stubEnv('OCMGR_HUBSPOT_APP_CLIENT_SECRET', '');
  const result = describeConnector('piece:hubspot', 'https://cell.test');
  const steps = result?.ownApp?.steps;
  expect(steps).toHaveLength(4);
  expect(result?.humanSteps).toHaveLength(4);
  const auth = lookupConnector('piece:hubspot')?.setup.auth;
  if (auth?.kind !== 'oauth2') throw new Error('Expected OAuth');
  const configuration = JSON.parse(String(steps?.[1]?.values[0]?.value));
  expect(configuration).toEqual({
    auth: {
      type: 'oauth',
      redirectUrls: ['https://cell.test/connect/piece%3Ahubspot/callback'],
      requiredScopes: auth.scopes,
      optionalScopes: auth.extraAuthorizeParams?.optional_scope?.split(/\s+/),
      conditionallyRequiredScopes: [],
    },
  });
  const sinks = loadSinkCatalogue().byId;
  expect(configuration.auth.optionalScopes).toEqual([
    ...(sinks.get('hubspot')?.sink.scopes ?? []),
    ...(sinks.get('hubspot-companies')?.sink.scopes ?? []),
  ]);
  expect(steps?.[0]?.values.map((row) => row.value)).toEqual([
    'npm install -g @hubspot/cli',
    'hs account auth',
    'hs project create --project-base=app --auth=oauth --distribution=private',
  ]);
  expect(steps?.[0]?.instruction).toContain('Node 20');
  expect(steps?.[1]?.values[1]).toMatchObject({ label: 'distribution', value: 'private' });
  expect(steps?.[1]?.values[1]?.note).toContain('marketplace');
  expect(steps?.[2]?.inputs).toEqual(['clientId', 'clientSecret']);
  expect(steps?.[2]?.instruction).toContain('Project Components');
  expect(steps?.[3]).toMatchObject({
    afterConnect: true,
    optional: true,
    values: expect.arrayContaining([
      {
        label: 'Target URL',
        kind: 'after_connect',
        copy: false,
        note: 'Shown after you connect. It carries a secret, so Datum makes it for you.',
      },
    ]),
  });
  const webhook = JSON.parse(String(steps?.[3]?.values[1]?.value));
  expect(webhook).toMatchObject({
    uid: 'webhooks',
    type: 'webhooks',
    config: {
      settings: { targetUrl: '<the URL shown after you connect>', maxConcurrentRequests: 10 },
    },
  });
  const subscriptions = webhook.config.subscriptions.legacyCrmObjects as {
    subscriptionType: string;
    propertyName?: string;
    active: boolean;
  }[];
  expect([...new Set(subscriptions.map((row) => row.subscriptionType))]).toEqual([
    'contact.creation',
    'contact.propertyChange',
    'contact.associationChange',
    'company.creation',
    'company.propertyChange',
  ]);
  expect(subscriptions.every((row) => row.active)).toBe(true);
  for (const [object, properties] of Object.entries({
    contact: CONTACT_PROPERTIES,
    company: COMPANY_PROPERTIES,
  }))
    expect(
      subscriptions
        .filter((row) => row.subscriptionType === `${object}.propertyChange`)
        .map((row) => row.propertyName),
    ).toEqual(Object.values(properties));
  expect(steps?.[3]?.values[1]?.note).toContain('legacyCrmObjects');
  expect(steps?.[3]?.values[1]?.note).toContain('crmObjects');
  expect(steps?.[3]?.values[1]?.note).toContain('hubspotProperties');
  expect(JSON.stringify(result?.ownApp)).not.toContain('<CALLBACK_URL>');
  expect(JSON.stringify(result?.humanSteps)).not.toMatch(/legacy app creation|Webhooks tab/);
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
      if (kind === 'piece:hubspot') {
        const authRow = values.find((row) => row.label === 'Auth configuration');
        scopes.push(...JSON.parse(String(authRow?.value)).auth.requiredScopes);
      }
      expect(scopes).toEqual(connector.setup.auth.scopes);
    }
    for (const name of guide?.steps.flatMap((step) => step.inputs ?? []) ?? [])
      expect(
        [...(result?.inputs ?? []), ...(guide?.inputs ?? [])].some((input) => input.name === name),
      ).toBe(true);
    expect(result?.humanSteps.some((step) => step.human_url.endsWith('/callback'))).toBe(false);
    const prose = result?.humanSteps.map((step) => step.what_to_say).join(' ');
    for (const row of values.filter((row) => row.copy))
      for (const value of Array.isArray(row.value) ? row.value : [row.value])
        expect(prose).toContain(value);
    expect(JSON.stringify(guide)).not.toMatch(
      /<(?:PUBLIC_URL|REDIRECT_URI|CALLBACK_URL|SCOPES|OPTIONAL_SCOPES|HUBSPOT_AUTH_JSON)>/,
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
  expect(result?.humanSteps[0]?.human_url).toBe(`https://cell.test/sources/connect/${kind}`);
  expect(result?.humanSteps[0]?.what_to_say).not.toMatch(/^Or use your own|^1\./);
  expect(result?.humanSteps[2]?.what_to_say).toMatch(/^Or use your own/);
  if (kind === 'discord') {
    expect(result?.inputs.some((input) => ['guildId', 'token'].includes(input.name))).toBe(false);
    expect(result?.ownApp?.inputs?.map((input) => [input.name, input.required])).toEqual([
      ['guildId', true],
      ['token', true],
    ]);
  }
  expect(result?.ownApp?.instance?.values.some((row) => row.label === 'Permission')).toBe(true);
  expect(JSON.stringify(result)).not.toContain('fixture-pem');
});

it('requires Reddit approval before app registration and keeps permanent read access', () => {
  const result = describeConnector('piece:reddit', 'https://cell.test');
  expect(result?.ownApp?.steps[0]).toMatchObject({
    title: 'Request API access',
    warning:
      'Commercial use requires written approval from Reddit. An existing OAuth client alone does not establish approval.',
    link: {
      url: 'https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy',
    },
  });
  expect(result?.ownApp?.steps[1]?.values).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: 'App type', value: 'web app' }),
      expect.objectContaining({
        label: 'Redirect URI',
        value: 'https://cell.test/connect/piece%3Areddit/callback',
      }),
    ]),
  );
  expect(result?.ownApp?.steps[2]?.values).toContainEqual(
    expect.objectContaining({ label: 'Duration', value: 'permanent' }),
  );
  expect(result?.humanSteps[0]?.what_to_say).toContain('Request API access');
});

it('fills both Zoom OAuth Information fields with the literal-colon callback', () => {
  const result = describeConnector('piece:zoom', 'https://cell.test');
  expect(result?.ownApp?.steps[1]?.values).toEqual([
    expect.objectContaining({
      label: 'OAuth Redirect URL',
      value: 'https://cell.test/connect/piece:zoom/callback',
    }),
    expect.objectContaining({
      label: 'OAuth Allow Lists',
      value: 'https://cell.test/connect/piece:zoom/callback',
    }),
  ]);
  expect(JSON.stringify(result)).not.toMatch(/public client OAuth/i);
});

it('uses Salesforce console labels while copying only descriptor scope names', () => {
  const step = describeConnector('piece:salesforce', 'https://cell.test')?.ownApp?.steps[0];
  expect(step?.instruction).toContain('Setup > App Manager > New External Client App');
  expect(step?.values).toEqual([
    expect.objectContaining({ label: 'Distribution State', value: 'Local' }),
    expect.objectContaining({ label: 'Enable OAuth', value: 'On' }),
    expect.objectContaining({
      label: 'Callback URL',
      value: 'https://cell.test/connect/piece%3Asalesforce/callback',
    }),
    expect.objectContaining({
      label: 'Scopes',
      value: 'refresh_token api',
      note: 'Select Manage user data via APIs (api) and Perform requests at any time (refresh_token, offline_access).',
    }),
    ...[
      'Require Proof Key for Code Exchange (PKCE) Extension for Supported Authorization Flows',
      'Require Secret for Web Server Flow',
      'Require Secret for Refresh Token Flow',
    ].map((label) => expect.objectContaining({ label, value: 'On' })),
  ]);
});

it.each(['piece:google-sheets', 'piece:youtube'])('%s uses Google console field names', (kind) => {
  const rows = describeConnector(kind, 'https://cell.test')?.ownApp?.steps[2]?.values;
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: 'Authorized redirect URIs', kind: 'url' }),
      expect.objectContaining({ label: 'Authorized JavaScript origins', kind: 'empty' }),
    ]),
  );
});

it('keeps Bettermode’s eight subscriptions separate from its TEST challenge', () => {
  const step = describeConnector('bettermode', 'https://cell.test')?.ownApp?.steps[2];
  expect(step?.values[1]?.value).toEqual([
    'member.created',
    'member.verified',
    'member.updated',
    'post.published',
    'reaction.added',
    'reaction.removed',
    'space_membership.created',
    'space_membership.deleted',
  ]);
  expect(step?.instruction).toContain('signed TEST challenge');
});

it('keeps GitHub manifest documentation as the first step without an instance app', () => {
  vi.stubEnv('OCMGR_GITHUB_APP_ID', '');
  const result = describeConnector('github', 'https://cell.test');
  expect(result?.instanceApp).toBe(false);
  expect(result?.humanSteps[0]?.human_url).toBe(
    'https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest',
  );
});

it('distinguishes alternative tokens from the required client pair in the prose fallback', () => {
  vi.stubEnv('OCMGR_CALENDLY_APP_CLIENT_ID', '');
  const pat = describeConnector('piece:calendly', 'https://cell.test')?.humanSteps.at(-1);
  expect(pat?.what_to_say).toContain('Enter Calendly personal access token.');
  expect(pat?.what_to_say).not.toContain('OAuth client pair');
  const meetup = describeConnector('meetup', 'https://cell.test')?.humanSteps;
  expect(
    meetup?.some((step) =>
      step.what_to_say.includes('Instead of the OAuth client pair, you can supply Access token.'),
    ),
  ).toBe(true);
});

it.each([
  ['piece:youtube', 'uploads_playlist'],
  ['piece:reddit', 'subreddit'],
] as const)(
  'puts the required %s source identifier beside the keys before submission',
  (kind, field) => {
    const guide = describeConnector(kind, 'https://cell.test')?.ownApp;
    expect(guide?.steps.at(-1)?.inputs).toEqual([field, 'clientId', 'clientSecret']);
  },
);
