import { createHmac } from 'node:crypto';
import type { ConnectorContext } from '@ocmgr/core';
import { expect, it, vi } from 'vitest';
import {
  createLumaConnector,
  LumaConfig,
  lumaWebhookPayload,
  parseLumaWebhook,
  verifyLumaWebhook,
} from '../src/index.js';
import { communityEvent, Guest, parseGuest } from '../src/parse.js';
import { calendarMetadata, eventRow, guestRow } from './fake-luma.js';

const ctx: ConnectorContext<LumaConfig> = {
  connectionId: '00000000-0000-4000-8000-000000000001',
  ingestRunId: '00000000-0000-4000-8000-000000000002',
  config: LumaConfig.parse({}),
  credentials: { webhookSecret: 'whsec_fake-test-secret', apiKey: 'fake' },
  now: () => '2026-09-30T12:00:00Z',
};
const stamp = String(Date.parse(ctx.now()) / 1000);
const hydratedConnector = () =>
  createLumaConnector({
    fetch: async (url) =>
      calendarMetadata(new URL(String(url)), [eventRow('e')]) ?? Response.error(),
    sleep: async () => {},
  });
const sign = (rawBody: string, timestamp = stamp) => ({
  method: 'POST',
  url: 'https://example.test',
  rawBody,
  headers: {
    'Webhook-Signature': `t=${timestamp},v1=${createHmac(
      'sha256',
      ctx.credentials.webhookSecret ?? '',
    )
      .update(`${timestamp}.${rawBody}`)
      .digest('hex')}`,
  },
});
it('verifies the published v1 signing scheme and refuses unsigned, stale, future, duplicate timestamp and altered bytes', () => {
  const req = sign('{}');
  expect(() => verifyLumaWebhook(ctx, req)).not.toThrow();
  for (const invalid of [
    { ...req, headers: {} },
    { ...req, rawBody: '{ }' },
    { ...req, method: 'GET' },
    sign('{}', String(+stamp - 301)),
    sign('{}', String(+stamp + 301)),
    { ...req, headers: { 'Webhook-Signature': `${req.headers['Webhook-Signature']},t=${stamp}` } },
  ])
    expect(() => verifyLumaWebhook(ctx, invalid)).toThrow();
  expect(() => verifyLumaWebhook({ ...ctx, credentials: {} }, req)).toThrow();
});
it('shares guest keys with polling, emits cancellation only from declined/refunded deliveries, and strips transport extras', async () => {
  for (const type of ['guest.registered', 'guest.updated', 'guest.refunded', 'ticket.registered']) {
    const payload = {
      type,
      data: { ...guestRow('g', { approval_status: 'declined' }), event: eventRow('e') },
    };
    const safe = lumaWebhookPayload(payload);
    expect(JSON.stringify(safe)).not.toContain('PRIVATE');
    expect(Object.keys(safe.data as object).sort()).toEqual([
      'approval_status',
      'event',
      'event_tickets',
      'id',
      'invited_at',
      'joined_at',
      'registered_at',
      'user_email',
      'user_first_name',
      'user_id',
      'user_last_name',
      'user_name',
    ]);
    const result = await hydratedConnector().handleWebhook?.(ctx, sign(JSON.stringify(payload)));
    if (!result) throw new Error('Missing webhook handler');
    expect(result.activities.map((a) => a.externalId)).toEqual([
      'guest:g:2026-09-20T12:00:00.000Z:registered',
      'guest:g:attended',
      ...(['guest.updated', 'guest.refunded'].includes(type)
        ? ['guest:g:2026-09-20T12:00:00.000Z:cancelled']
        : []),
    ]);
    if (type === 'guest.refunded') expect(result.activities[2]?.occurredAt).toBe(ctx.now());
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  }
});
it.each(['approved', 'pending_approval', 'waitlist', 'session'])(
  'does not turn a refund into cancellation while the guest remains %s',
  async (approval_status) => {
    const payload = {
      type: 'guest.refunded',
      data: {
        ...guestRow('g', { approval_status, event_tickets: [] }),
        event: eventRow('e'),
        refund: { amount: 500, currency: 'usd', invalidated_event_ticket_ids: null },
        event_ticket_orders: [{ amount_refunded: 500, amount: 1000 }],
      },
    };
    const safe = lumaWebhookPayload(payload);
    expect(safe.data).not.toHaveProperty('refund');
    expect(safe.data).not.toHaveProperty('event_ticket_orders');
    const result = await hydratedConnector().handleWebhook?.(ctx, sign(JSON.stringify(payload)));
    expect(result?.activities.map((a) => a.type)).toEqual(['event_registered']);
    // The durable replay payload has the same semantics after financial fields are stripped.
    expect(parseLumaWebhook(ctx, safe).activities).toEqual(result?.activities);
  },
);
it('records nobody for an invitation that was never a registration, even when it is declined', () => {
  for (const type of ['guest.registered', 'guest.updated'])
    for (const approval_status of ['invited', 'declined']) {
      const result = parseLumaWebhook(ctx, {
        type,
        data: {
          ...guestRow('g', {
            registered_at: null,
            invited_at: '2026-09-19T12:00:00Z',
            event_tickets: [],
            approval_status,
          }),
          event: eventRow('e'),
        },
      });
      expect(result.fragments).toEqual([]);
      expect(result.activities).toEqual([]);
      expect(result.events).toHaveLength(1);
    }
});
it('sends a cancellation only from event.canceled; later snapshots cannot undo it', async () => {
  // The stored row keeps it: see packages/engine/test/luma.test.ts.
  const cancelled = parseLumaWebhook(ctx, { type: 'event.canceled', data: eventRow('e') });
  expect(cancelled.events?.[0]?.status).toBe('cancelled');
  expect(
    parseLumaWebhook(ctx, { type: 'event.updated', data: eventRow('e') }).events?.[0],
  ).toMatchObject({ status: 'scheduled', cancellationKnown: false });
  const connector = createLumaConnector({
    fetch: async () => Response.json({ entries: [eventRow('e')], has_more: false }),
    sleep: async () => {},
  });
  expect(
    (await connector.backfill({ ...ctx, credentials: { apiKey: 'fake' } }, null)).events?.[0],
  ).toMatchObject({ status: 'scheduled', cancellationKnown: false });
  expect(
    parseLumaWebhook(ctx, { type: 'calendar.person.subscribed', data: { email: 'PRIVATE' } }),
  ).toEqual({ fragments: [], activities: [] });
});
it('keeps register/cancel cycles when the source supplies different registration times', async () => {
  // Keying only per guest would make a second registration and cancellation
  // collide with the first and be dropped by the unique index.
  const cycle = (type: string, registered_at: string, approval_status: string) =>
    parseLumaWebhook(ctx, {
      type,
      data: {
        ...guestRow('g', { registered_at, approval_status, event_tickets: [] }),
        event: eventRow('e'),
      },
    }).activities.map((a) => [a.type, a.externalId]);
  const first = '2026-09-20T12:00:00Z';
  const second = '2026-09-25T09:30:00Z';
  const keys = [
    ...cycle('guest.registered', first, 'approved'),
    ...cycle('guest.updated', first, 'declined'),
    ...cycle('guest.refunded', first, 'declined'),
    ...cycle('guest.registered', second, 'approved'),
    ...cycle('guest.updated', second, 'declined'),
  ];
  expect([...new Map(keys.map(([type, key]) => [key, type])).entries()]).toEqual([
    ['guest:g:2026-09-20T12:00:00.000Z:registered', 'event_registered'],
    ['guest:g:2026-09-20T12:00:00.000Z:cancelled', 'event_registration_cancelled'],
    ['guest:g:2026-09-25T09:30:00.000Z:registered', 'event_registered'],
    ['guest:g:2026-09-25T09:30:00.000Z:cancelled', 'event_registration_cancelled'],
  ]);
  // A poll that formats the same instant with milliseconds produces the
  // webhook's key for that registration.
  const polled = parseGuest(
    ctx,
    communityEvent(eventRow('e')),
    Guest.parse(guestRow('g', { registered_at: '2026-09-25T09:30:00.000Z', event_tickets: [] })),
  );
  expect(polled.activities.map((a) => a.externalId)).toEqual([
    'guest:g:2026-09-25T09:30:00.000Z:registered',
  ]);
});

it.each([
  'event.updated',
  'event.created',
  'event.canceled',
  'guest.registered',
  'guest.updated',
  'guest.refunded',
  'ticket.registered',
])('hydrates stale %s snapshots and replays from current source metadata', async (type) => {
  let current = { ...eventRow('e'), name: 'Current title', start_at: '2026-10-01T12:00:00Z' };
  const fetch = vi.fn(async (url: unknown) => {
    return calendarMetadata(new URL(String(url)), [current]) ?? Response.error();
  });
  const connector = createLumaConnector({ fetch, sleep: async () => {} });
  const body = JSON.stringify({
    type,
    data: type.startsWith('event.')
      ? { ...eventRow('e'), name: 'Old title' }
      : { ...guestRow('g'), event: { ...eventRow('e'), name: 'Old title' } },
  });
  const context = { ...ctx, credentials: { ...ctx.credentials, apiKey: 'fake' } };
  const first = await connector.handleWebhook?.(context, sign(body));
  expect(first?.events?.[0]).toMatchObject({
    title: 'Current title',
    startsAt: '2026-10-01T12:00:00Z',
    status: type === 'event.canceled' ? 'cancelled' : 'scheduled',
  });
  expect(JSON.stringify(first)).not.toContain('PRIVATE');
  current = { ...current, name: 'Newer title' };
  const replay = await connector.handleWebhook?.(
    { ...context, webhookVerified: true },
    {
      ...sign(body),
      rawBody: JSON.stringify(lumaWebhookPayload(JSON.parse(body))),
      headers: {},
    },
  );
  expect(replay?.events?.[0]).toMatchObject({
    title: 'Newer title',
    status: type === 'event.canceled' ? 'cancelled' : 'scheduled',
  });
  expect(replay?.activities).toEqual(first?.activities);
  expect(fetch).toHaveBeenCalledTimes(4);
  await expect(
    connector.handleWebhook?.(context, { ...sign(body), headers: {} }),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each(['deleted', 'transferred', 'view-only'])(
  'keeps signed occurrences without using current metadata for a %s event',
  async (state) => {
    const records =
      state === 'deleted'
        ? []
        : [
            {
              ...eventRow('e'),
              name: 'Outside calendar metadata',
              calendar_id: state === 'transferred' ? 'cal-2' : 'cal-1',
              access: state === 'view-only' ? 'view' : 'manage',
            },
          ];
    const fetch = vi.fn(
      async (url: unknown) => calendarMetadata(new URL(String(url)), records) ?? Response.error(),
    );
    const connector = createLumaConnector({ fetch, sleep: async () => {} });
    const context = { ...ctx, credentials: { ...ctx.credentials, apiKey: 'fake' } };
    const updated = await connector.handleWebhook?.(
      context,
      sign(
        JSON.stringify({
          type: 'event.updated',
          data: eventRow('e'),
        }),
      ),
    );
    expect(updated?.events).toEqual([]);
    const cancelled = await connector.handleWebhook?.(
      context,
      sign(
        JSON.stringify({
          type: 'event.canceled',
          data: eventRow('e'),
        }),
      ),
    );
    expect(cancelled?.events?.[0]).toMatchObject({
      title: 'Event e',
      status: 'cancelled',
      metadataCurrent: false,
    });
    const guest = await connector.handleWebhook?.(
      context,
      sign(
        JSON.stringify({ type: 'guest.updated', data: { ...guestRow('g'), event: eventRow('e') } }),
      ),
    );
    expect(guest?.events).toEqual([]);
    expect(guest?.activities.map((a) => a.type)).toEqual(['event_registered', 'event_attended']);
    expect(fetch).toHaveBeenCalledTimes(6);
  },
);

it.each([401, 403, 429, 503])(
  'keeps HTTP %s hydration failures retryable instead of using stale metadata',
  async (status) => {
    const connector = createLumaConnector({
      fetch: async (url) =>
        String(url).endsWith('/calendars/get')
          ? Response.json({ id: 'cal-1', name: 'Community' })
          : new Response(null, { status }),
      maxRetries: 0,
      sleep: async () => {},
    });
    await expect(
      connector.handleWebhook?.(
        {
          ...ctx,
          credentials: { ...ctx.credentials, apiKey: 'fake' },
          deferRateLimits: true,
        },
        sign(JSON.stringify({ type: 'event.updated', data: eventRow('e') })),
      ),
    ).rejects.toThrow();
  },
);

it('refuses mismatched hydrated event IDs', async () => {
  const connector = createLumaConnector({
    fetch: async (url) =>
      String(url).endsWith('/calendars/get')
        ? Response.json({ id: 'cal-1', name: 'Community' })
        : Response.json({ ...eventRow('another'), calendar_id: 'cal-1' }),
    sleep: async () => {},
  });
  await expect(
    connector.handleWebhook?.(
      {
        ...ctx,
        credentials: { ...ctx.credentials, apiKey: 'fake' },
      },
      sign(JSON.stringify({ type: 'event.updated', data: eventRow('e') })),
    ),
  ).rejects.toThrow('different event');
});

/*
 * A poll and a webhook key a registration through the one
 * `registrationKey`, so the same instant gives the same key byte for byte
 * whichever path saw it and however it was written — milliseconds or seconds,
 * `Z` or an offset, digits past the millisecond. Driven through the real poll
 * (`backfill`) and the real webhook (`handleWebhook`) rather than the helper.
 */
const precisionCases: [string, string, string[]][] = [
  [
    'millisecond-bearing',
    'guest:g:2026-09-25T09:30:00.456Z:registered',
    [
      '2026-09-25T09:30:00.456Z',
      '2026-09-25T09:30:00.456+00:00',
      '2026-09-25T10:30:00.456+01:00',
      '2026-09-25T09:30:00.456789Z',
    ],
  ],
  [
    'zero-padded fractional seconds',
    'guest:g:2026-09-25T09:30:00.064Z:registered',
    ['2026-09-25T09:30:00.06405700000Z', '2026-09-25T09:30:00.064057Z'],
  ],
  [
    'second-precision',
    'guest:g:2026-09-25T09:30:00.000Z:registered',
    [
      '2026-09-25T09:30:00Z',
      '2026-09-25T09:30:00.000Z',
      '2026-09-25T09:30:00+00:00',
      '2026-09-25T11:30:00+02:00',
    ],
  ],
];
async function polledKey(registered_at: string): Promise<string | undefined> {
  const connector = createLumaConnector({
    fetch: async (url) =>
      calendarMetadata(new URL(String(url)), [eventRow('e')]) ??
      Response.json({
        entries: String(url).includes('/v1/events/guests/list')
          ? [guestRow('g', { registered_at, event_tickets: [] })]
          : [eventRow('e')],
        has_more: false,
      }),
    sleep: async () => {},
  });
  const pollCtx = { ...ctx, credentials: { apiKey: 'fake' } };
  const events = await connector.backfill(pollCtx, null);
  const guests = await connector.backfill(
    { ...pollCtx, pieceStore: events.pieceStore ?? {} },
    events.nextCursor,
  );
  return guests.activities.find((a) => a.type === 'event_registered')?.externalId;
}
async function webhookKey(registered_at: string): Promise<string | undefined> {
  const body = JSON.stringify({
    type: 'guest.registered',
    data: { ...guestRow('g', { registered_at, event_tickets: [] }), event: eventRow('e') },
  });
  const result = await hydratedConnector().handleWebhook?.(ctx, sign(body));
  return result?.activities.find((a) => a.type === 'event_registered')?.externalId;
}
it.each(precisionCases)(
  'a poll and a webhook key a %s registered_at identically',
  async (_label, expected, spellings) => {
    for (const spelling of spellings) {
      expect(await polledKey(spelling), `poll: ${spelling}`).toBe(expected);
      expect(await webhookKey(spelling), `webhook: ${spelling}`).toBe(expected);
    }
  },
);
it('keys the same second at two real precisions apart: the caveat packages/mcp/resources/connectors.md names', async () => {
  // If Luma's list and its webhook ever report one instant at different real
  // precision (.456Z in one, Z in the other), the keys differ and one
  // registration becomes two rows. Nothing here can tell which is right, so
  // a real-key recording has to confirm the two paths agree.
  expect(await polledKey('2026-09-25T09:30:00.456Z')).not.toBe(
    await webhookKey('2026-09-25T09:30:00Z'),
  );
});

it('keeps no ad click ID in the stored webhook, and a replay of it reads the same source', () => {
  const raw = {
    type: 'guest.registered',
    data: {
      ...guestRow('g'),
      event: eventRow('e'),
      attribution_params: { utm_source: 'google', utm_term: 'community', wbraid: 'PRIVATE CLICK' },
    },
  };
  const stored = lumaWebhookPayload(raw);
  expect(JSON.stringify(stored)).not.toContain('PRIVATE');
  expect(lumaWebhookPayload(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
  const sent = parseLumaWebhook(ctx, raw).activities[0]?.attribution;
  expect(sent).toEqual({
    version: 1,
    utmSource: 'google',
    utmTerm: 'community',
    adNetwork: 'google',
  });
  expect(parseLumaWebhook(ctx, stored).activities[0]?.attribution).toEqual(sent);
});
