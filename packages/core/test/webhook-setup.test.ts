import { describe, expect, it } from 'vitest';
import { type Connector, renderSetup, supportsWebhookSetup } from '../src/connector.js';

const handle = async () => ({ fragments: [], activities: [] });
const connector = (fields: Record<string, unknown>) => fields as unknown as Connector;

describe('supportsWebhookSetup', () => {
  it('is true only for a delivery handler with its own signing secret, or the reviewed HubSpot piece', () => {
    expect(
      supportsWebhookSetup(
        connector({
          name: 'discourse',
          handleWebhook: handle,
          verifyWebhook: () => {},
          webhookSecretKey: 'webhookSecret',
        }),
      ),
    ).toBe(true);
    expect(supportsWebhookSetup(connector({ name: 'piece:hubspot', handleWebhook: handle }))).toBe(
      true,
    );
    // A handler alone is not a URL anybody can be handed: the preparation
    // answers `unsupported`, so the Sources menu must not offer it.
    expect(supportsWebhookSetup(connector({ name: 'piece:future', handleWebhook: handle }))).toBe(
      false,
    );
    expect(
      supportsWebhookSetup(
        connector({ name: 'x', handleWebhook: handle, verifyWebhook: () => {} }),
      ),
    ).toBe(false);
    expect(
      supportsWebhookSetup(
        connector({ name: 'x', verifyWebhook: () => {}, webhookSecretKey: 'secret' }),
      ),
    ).toBe(false);
    expect(supportsWebhookSetup(connector({ name: 'piece:hubspot' }))).toBe(false);
  });
});

it('renders public URLs in non-OAuth human steps used by setup status', () => {
  const result = renderSetup(
    {
      inputs: [],
      humanSteps: [
        {
          human_url: '<ocmgr>/sources',
          what_to_say: 'Use <PUBLIC_URL>/webhooks/generic/<connectionId>',
        },
      ],
      verify: { description: 'Check settings' },
    },
    'https://ocmgr.example/',
    'generic',
  );
  expect(result.humanSteps).toEqual([
    {
      human_url: 'https://ocmgr.example/sources',
      what_to_say: 'Use https://ocmgr.example/webhooks/generic/<connectionId>',
    },
  ]);
});
