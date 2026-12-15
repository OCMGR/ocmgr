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

it('snapshots the Google Sheets human setup with values on separate lines', async () => {
  const { readFileSync } = await import('node:fs');
  const { parse } = await import('yaml');
  const { ConnectorSetup, renderSetup } = await import('@ocmgr/core');
  const mapping = parse(
    readFileSync(
      new URL('../../connectors/catalogue/sinks/google-sheets.yaml', import.meta.url),
      'utf8',
    ),
  );
  expect(
    connectionSetupText(
      renderSetup(
        ConnectorSetup.parse(mapping.sink.setup),
        'https://cell.test',
        'piece:google-sheets',
      ),
    ),
  ).toMatchSnapshot();
});
