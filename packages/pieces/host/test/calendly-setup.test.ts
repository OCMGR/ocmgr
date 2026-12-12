import { expect, it, vi } from 'vitest';
import { resolveCalendlySetup } from '../src/calendly-setup.js';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector, subscribeSignedWebhook } from '../src/connector.js';

const user = 'https://api.calendly.com/users/u1';
const organization = 'https://api.calendly.com/organizations/o1';
it('finds the account from a token without retaining provider profile fields', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    Response.json({
      resource: { uri: user, current_organization: organization, email: 'private@example.com' },
    }),
  );
  expect(await resolveCalendlySetup({}, { apiKey: 'private-token' }, fetch)).toEqual({
    user,
    organization,
  });
  expect(fetch).toHaveBeenCalledWith(
    'https://api.calendly.com/users/me',
    expect.objectContaining({
      redirect: 'error',
      headers: { Authorization: 'Bearer private-token', Accept: 'application/json' },
    }),
  );
});
it('preserves explicit account choices and avoids lookup when both are supplied', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  expect(await resolveCalendlySetup({ user, organization }, {}, fetch)).toEqual({
    user,
    organization,
  });
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValue(
    Response.json({ resource: { uri: user, current_organization: organization } }),
  );
  expect(
    await resolveCalendlySetup(
      { user: 'https://api.calendly.com/users/other' },
      { apiKey: 'token' },
      fetch,
    ),
  ).toEqual({ user: 'https://api.calendly.com/users/other', organization });
});
it.each([
  new Response('private-token provider error', { status: 403 }),
  Response.json({
    resource: { uri: 'https://evil.example/users/u', current_organization: organization },
  }),
  new Response('x'.repeat(256 * 1024 + 1)),
])(
  'refuses failed, malformed or oversized replies without exposing their body',
  async (response) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
    const error = await resolveCalendlySetup({}, { apiKey: 'private-token' }, fetch).catch(
      (error: Error) => error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('users:read');
    expect(String(error)).not.toContain('private-token');
  },
);

it('can resolve missing account config with the OAuth token, keeping personal tokens first', async () => {
  for (const [credentials, expected] of [
    [{ access_token: 'oauth' }, 'oauth'],
    [{ apiKey: 'personal', access_token: 'oauth' }, 'personal'],
  ] as const) {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        Response.json({ resource: { uri: user, current_organization: organization } }),
      );
    expect(await resolveCalendlySetup({}, credentials, fetch)).toEqual({ user, organization });
    expect(fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: { Authorization: `Bearer ${expected}`, Accept: 'application/json' },
      }),
    );
  }
});

it.each([{}, { user, organization }])(
  'refuses pending instance operations before invoking the piece: %j',
  async (pinned) => {
    const mapping = pieceMapping('calendly');
    const invoke = vi.fn();
    const connector = createPieceConnector(mapping, { invoke });
    const ctx = {
      connectionId: 'pending',
      ingestRunId: 'test',
      config: connector.configSchema.parse({ app: 'instance', ...pinned }),
      credentials: { secret: 's'.repeat(32), webhookSigningKey: 'k'.repeat(32) },
      now: () => new Date().toISOString(),
    };
    const message = 'Complete Calendly authorization';
    expect(await connector.verify(ctx)).toMatchObject({
      ok: false,
      message: expect.stringContaining(message),
    });
    await expect(connector.backfill(ctx, null)).rejects.toThrow(message);
    await expect(
      subscribeSignedWebhook(mapping, ctx, {}, 'https://ocmgr.test/hook', { invoke }),
    ).rejects.toThrow(message);
    const req = { method: 'POST', url: 'https://ocmgr.test/hook', headers: {}, rawBody: '{}' };
    expect(() => connector.verifyWebhook?.(ctx, req)).toThrow(message);
    await expect(connector.handleWebhook?.({ ...ctx, webhookVerified: true }, req)).rejects.toThrow(
      message,
    );
    expect(invoke).not.toHaveBeenCalled();
  },
);
