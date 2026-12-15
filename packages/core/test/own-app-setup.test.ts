import { describe, expect, it } from 'vitest';
import { ConnectorSetup, OwnAppGuide, renderSetup } from '../src/connector.js';

const setup = ConnectorSetup.parse({
  auth: {
    kind: 'oauth2',
    authorizeUrl: 'https://vendor.test/authorize',
    tokenUrl: 'https://vendor.test/token',
    scopes: ['read', 'profile'],
    pkce: 'S256',
    tokenAuth: 'body',
    refresh: 'standard',
    extraAuthorizeParams: { optional_scope: 'write' },
  },
  inputs: [],
  humanSteps: [{ human_url: 'https://old.test', what_to_say: 'Old prose' }],
  ownApp: {
    vendor: 'Example',
    customerApp: true,
    steps: [
      {
        title: 'Create the app',
        instruction: 'Use <PUBLIC_URL>.',
        values: [
          {
            label: 'Redirect URI',
            value: '<CALLBACK_URL>',
            copy: true,
            mono: true,
            note: 'For <PUBLIC_URL>',
          },
          { label: 'Scopes', value: '<SCOPES>' },
          { label: 'Optional scopes', value: '<OPTIONAL_SCOPES>' },
          { label: 'Events', value: ['created', 'updated'] },
        ],
        link: { label: 'Open <PUBLIC_URL>', url: '<ocmgr>/apps' },
        warning: 'Use <CALLBACK_URL> exactly.',
        inputs: ['clientId', 'clientSecret'],
        afterConnect: true,
      },
    ],
  },
  verify: { description: 'Check access' },
});

describe('structured own-app setup', () => {
  it.each([
    ['piece:google-sheets', 'piece%3Agoogle-sheets'],
    ['piece:hubspot', 'piece%3Ahubspot'],
    ['piece:zoom', 'piece:zoom'],
  ])('resolves %s using its registered callback spelling', (kind, path) => {
    const result = renderSetup(setup, 'https://cell.test/', kind);
    const step = result.ownApp?.steps[0];
    expect(step?.values.map((row) => row.value)).toEqual([
      `https://cell.test/connect/${path}/callback`,
      'read profile',
      'write',
      ['created', 'updated'],
    ]);
    expect(step?.instruction).toBe('Use https://cell.test.');
    expect(step?.link).toEqual({ label: 'Open https://cell.test', url: 'https://cell.test/apps' });
    expect(step?.warning).toBe(`Use https://cell.test/connect/${path}/callback exactly.`);
    expect(step?.values[0]?.note).toBe('For https://cell.test');
    expect(JSON.stringify(result)).not.toMatch(
      /<(?:PUBLIC_URL|CALLBACK_URL|SCOPES|OPTIONAL_SCOPES|ocmgr)>/,
    );
    expect(setup.ownApp?.steps[0]?.values[0]?.value).toBe('<CALLBACK_URL>');
  });

  it('derives the complete prose fallback without an extra duplicate registration step', () => {
    const result = renderSetup(setup, 'https://cell.test', 'piece:hubspot');
    expect(result.humanSteps).toHaveLength(1);
    expect(result.humanSteps[0]?.what_to_say).toContain('1. Create the app (after you connect)');
    expect(result.humanSteps[0]?.what_to_say).toContain('Events: created, updated');
    expect(result.humanSteps[0]?.what_to_say).toContain('OAuth client ID and OAuth client secret');
    expect(result.humanSteps[0]?.what_to_say).not.toContain('Old prose');
    expect(result.inputs.filter((input) => input.required).map((input) => input.name)).toEqual([
      'clientId',
      'clientSecret',
    ]);
    expect(result.instanceApp).toBe(false);
  });

  it('keeps customer credentials in the own-app guide, outside instance approval inputs', () => {
    const result = renderSetup(setup, 'https://cell.test', 'piece:google-sheets', {
      instanceApp: true,
    });
    expect(result.instanceApp).toBe(true);
    expect(result.humanSteps).toHaveLength(2);
    // Datum's app first; the customer's own app follows as an alternative.
    expect(result.humanSteps[0]).toEqual({
      human_url: 'https://cell.test/settings/destinations/connect/piece%3Agoogle-sheets',
      what_to_say: expect.stringContaining('Press Connect and approve Datum in Google.'),
    });
    expect(result.humanSteps[1]?.what_to_say).toMatch(/^Or use your own Example app instead\. 1\./);
    expect(result.ownApp?.steps[0]?.values[0]?.value).toBe(
      'https://cell.test/connect/piece%3Agoogle-sheets/callback',
    );
    expect(result.inputs).toEqual([]);
    expect(result.ownApp?.inputs).toEqual(
      renderSetup(setup, 'https://cell.test', 'piece:google-sheets').inputs,
    );
    expect(result.ownApp?.inputs?.every((input) => input.required)).toBe(true);
  });

  it('puts consent before the facts and the own-app alternative without changing its wording', () => {
    const facts = {
      description: 'Approve the Example app.',
      values: [
        { label: 'Permission', value: 'Read profile' },
        { label: 'Creates', value: 'Webhook' },
      ],
      note: 'No app registration needed.',
    };
    if (!setup.ownApp) throw new Error('Expected guide');
    const withFacts = { ...setup, ownApp: { ...setup.ownApp, instance: facts } };
    const result = renderSetup(withFacts, 'https://cell.test', 'piece:typeform', {
      instanceApp: true,
    });
    const { ownApp: _, ...legacy } = setup;
    expect(result.humanSteps[0]).toEqual(
      renderSetup(legacy, 'https://cell.test', 'piece:typeform', { instanceApp: true })
        .humanSteps[0],
    );
    expect(result.humanSteps[1]?.what_to_say).toContain('Permission: Read profile');
    expect(result.humanSteps[1]?.what_to_say).toContain('Creates: Webhook');
    expect(result.humanSteps[2]?.what_to_say).toMatch(/^Or use your own Example app instead/);
    expect(withFacts).not.toHaveProperty('ownApp.inputs');
  });

  it('preserves the legacy instance and customer behavior when no guide is supplied', () => {
    const { ownApp: _, ...legacy } = setup;
    expect(renderSetup(legacy, 'https://cell.test', 'piece:typeform').humanSteps).toHaveLength(2);
    expect(
      renderSetup(legacy, 'https://cell.test', 'piece:typeform', { instanceApp: true }).inputs,
    ).toEqual([]);
  });

  it('accepts multiline manifests and plain choices, and rejects unknown nested properties', () => {
    expect(
      OwnAppGuide.safeParse({
        vendor: 'Future',
        steps: [
          {
            title: 'Create',
            instruction: 'Paste manifest',
            values: [
              { label: 'Manifest', value: '{\n  "name": "app"\n}', copy: true },
              { label: 'Type', value: 'Web application' },
            ],
          },
        ],
      }).success,
    ).toBe(true);
    const guide = setup.ownApp;
    const step = guide?.steps[0];
    if (!guide || !step) throw new Error('Expected guide');
    for (const candidate of [
      { ...guide, unexpected: true },
      { ...guide, steps: [{ ...step, unexpected: true }] },
      { ...guide, steps: [{ ...step, values: [{ label: 'x', value: 'x', unexpected: true }] }] },
      {
        ...guide,
        steps: [
          { ...step, link: { label: 'Open', url: 'https://example.test', unexpected: true } },
        ],
      },
      { ...guide, steps: [] },
    ])
      expect(OwnAppGuide.safeParse(candidate).success).toBe(false);
    expect(ConnectorSetup.safeParse({ ...setup, unexpected: true }).success).toBe(false);
  });
});

it('renders the spec redirect placeholder, typed empty/deferred values and default copy behavior', () => {
  const result = renderSetup(
    {
      ...setup,
      ownApp: {
        vendor: 'Example',
        steps: [
          {
            title: 'Configure',
            instruction: 'Use these values.',
            values: [
              { label: 'Redirect', kind: 'url', value: '<REDIRECT_URI>' },
              { label: 'Scope', kind: 'scope', value: '<SCOPES>' },
              { label: 'Events', kind: 'events', value: ['created', 'updated'] },
              { label: 'Origins', kind: 'empty' },
              { label: 'Webhook', kind: 'after_connect', note: 'Prepare after saving.' },
            ],
          },
        ],
      },
    },
    'https://cell.test/',
    'piece:zoom',
  );
  expect(result.humanSteps).toHaveLength(1);
  expect(result.ownApp?.steps[0]?.values.slice(0, 3).every((row) => row.copy)).toBe(true);
  expect(result.humanSteps[0]?.what_to_say).toContain(
    'https://cell.test/connect/piece:zoom/callback',
  );
  expect(result.humanSteps[0]?.what_to_say).toContain('Origins: Leave empty');
  expect(result.humanSteps[0]?.what_to_say).toContain('Prepare after saving.');
});

it.each(['write contacts.write', '  write\ncontacts.write  ', ''])(
  'builds HubSpot project auth JSON from the descriptor (%j)',
  (optionalScope) => {
    if (setup.auth?.kind !== 'oauth2') throw new Error('Expected OAuth');
    const descriptor: ConnectorSetup = {
      ...setup,
      auth: {
        ...setup.auth,
        scopes: ['new.read', 'quoted"scope'],
        extraAuthorizeParams: { optional_scope: optionalScope },
      },
      ownApp: {
        vendor: 'HubSpot',
        steps: [
          {
            title: 'Configure project auth',
            instruction: 'Merge under config.',
            values: [
              { label: 'Auth configuration', value: '<HUBSPOT_AUTH_JSON>', copy: true, mono: true },
            ],
          },
        ],
      },
    };
    const rendered = renderSetup(descriptor, 'https://cell.test/', 'piece:hubspot');
    const value = rendered.ownApp?.steps[0]?.values[0]?.value;
    expect(JSON.parse(String(value))).toEqual({
      auth: {
        type: 'oauth',
        redirectUrls: ['https://cell.test/connect/piece%3Ahubspot/callback'],
        requiredScopes: descriptor.auth?.kind === 'oauth2' ? descriptor.auth.scopes : [],
        optionalScopes: optionalScope ? ['write', 'contacts.write'] : [],
        conditionallyRequiredScopes: [],
      },
    });
    expect(rendered.humanSteps).toHaveLength(1);
    expect(rendered.humanSteps[0]?.what_to_say).toContain(value);
    expect(descriptor.ownApp?.steps[0]?.values[0]?.value).toBe('<HUBSPOT_AUTH_JSON>');
  },
);
