import { expect, it } from 'vitest';
import { connectionSetupText } from '../src/connection-setup.js';

it('prints numbered steps with full pasteable values, warnings, links and deferred guidance', () => {
  const callback = `https://cell.test/connect/piece%3A${'long-kind-'.repeat(10)}/callback`;
  const text = connectionSetupText({
    inputs: [],
    humanSteps: [],
    verify: { description: 'Verify' },
    ownApp: {
      vendor: 'Example',
      steps: [
        {
          title: 'Create',
          instruction: 'Paste exactly.',
          values: [{ label: 'Redirect', value: callback }],
          warning: 'Publish the app.',
          link: { label: 'Open console', url: 'https://console.test' },
          inputs: ['clientId', 'clientSecret'],
        },
        {
          title: 'Webhook',
          instruction: 'Prepare after authorization.',
          afterConnect: true,
          values: [{ label: 'Events', value: ['created', 'updated'] }],
        },
      ],
    },
  });
  expect(text).toContain('1. Create');
  expect(text).toContain(`Redirect: ${callback}`);
  expect(text).toContain('2. Webhook (after you connect)');
  expect(text).toContain('Events:\n     created\n     updated');
  expect(text).toContain('Open console: https://console.test');
  expect(text).toContain('Inputs: clientId, clientSecret');
  expect(text).toContain('Publish the app.');
});

it.each(['google-sheets', 'hubspot', 'reddit'])(
  'snapshots the %s human setup with values on separate lines',
  async (kind) => {
    const { readFileSync } = await import('node:fs');
    const { parse } = await import('yaml');
    const { ConnectorSetup, renderSetup } = await import('@ocmgr/core');
    const mapping = parse(
      readFileSync(
        new URL(
          `../../connectors/catalogue/${kind === 'google-sheets' ? 'sinks' : 'pieces'}/${kind}.yaml`,
          import.meta.url,
        ),
        'utf8',
      ),
    );
    expect(
      connectionSetupText(
        renderSetup(
          ConnectorSetup.parse((mapping.sink ?? mapping.piece).setup),
          'https://cell.test',
          `piece:${kind}`,
        ),
      ),
    ).toMatchSnapshot();
  },
);

it('prints instance consent before facts and customer steps', async () => {
  const { renderSetup, ConnectorSetup } = await import('@ocmgr/core');
  const setup = renderSetup(
    ConnectorSetup.parse({
      auth: {
        kind: 'oauth2',
        authorizeUrl: 'https://example.test',
        tokenUrl: 'https://example.test',
        scopes: ['read'],
        pkce: 'S256',
        tokenAuth: 'body',
        refresh: 'standard',
      },
      inputs: [],
      humanSteps: [],
      verify: { description: 'Verify' },
      ownApp: {
        vendor: 'Typeform',
        customerApp: true,
        instance: {
          description: 'Read responses.',
          values: [{ label: 'Permission', value: 'read' }],
          note: 'No app needed.',
        },
        steps: [
          {
            title: 'Create your app',
            instruction: 'Register it.',
            values: [{ label: 'Redirect', kind: 'url', value: '<REDIRECT_URI>' }],
            inputs: ['clientId', 'clientSecret'],
          },
        ],
      },
    }),
    'https://cell.test',
    'piece:typeform',
    { instanceApp: true },
  );
  const text = connectionSetupText(setup);
  expect(text.indexOf('Press Connect and approve Datum')).toBeGreaterThanOrEqual(0);
  expect(text.indexOf('Press Connect and approve Datum')).toBeLessThan(
    text.indexOf('Permission: read'),
  );
  expect(text.indexOf('Permission: read')).toBeLessThan(text.indexOf('Use your own Typeform app:'));
  expect(text).toContain('Inputs: clientId, clientSecret');
  expect(setup.inputs).toEqual([]);
  expect(setup.ownApp?.inputs?.map((input) => input.name)).toEqual(['clientId', 'clientSecret']);
});
