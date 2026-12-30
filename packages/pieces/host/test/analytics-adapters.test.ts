import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import {
  type AnalyticsContext,
  AnalyticsDeletionReceipt,
  type AnalyticsEvent,
  analyticsAdapter,
  analyticsNotice,
  createAnalyticsBatcher,
} from '../src/analytics.js';
import { PostHogConnectionConfig } from '../src/analytics-vendors.js';
import type { PieceConfig } from '../src/runtime.js';
import { invokeSinkAction, sinkMappingById, sinkPieceMapping } from '../src/sinks.js';

const event = (extra: Partial<AnalyticsEvent> = {}): AnalyticsEvent => ({
  userId: 'user-123',
  name: 'Community: GitHub issue opened',
  time: Date.parse('2020-01-01'),
  insertId: '00000000-0000-4000-8000-000000000001',
  properties: { source: 'github' },
  ...extra,
});
const context = (
  fetch: typeof globalThis.fetch,
  config: Record<string, unknown> = {},
): AnalyticsContext => ({
  config: { region: 'us', projectId: '123', ...config },
  credentials: {
    writeKey: 'secret-write',
    publicApiToken: 'secret-public',
    projectToken: 'secret-project',
    gdprToken: 'secret-gdpr',
    projectApiKey: 'secret-capture',
    personalApiKey: 'secret-personal',
  },
  fetch,
  now: () => new Date('2026-11-09T00:00:00Z'),
});
const payload = (mock: ReturnType<typeof vi.fn<typeof fetch>>, index = 0) =>
  JSON.parse(String(mock.mock.calls[index]?.[1]?.body));
const success = (id: string, body: unknown): unknown =>
  id === 'mixpanel'
    ? { code: 200, num_records_imported: (body as unknown[]).length, status: 'OK' }
    : {};
/** What each vendor answers to its read-only verification request. */
const probe = (id: string): unknown =>
  id === 'segment'
    ? { data: { regulations: [{ id: 'private' }], pagination: { current: 'private' } } }
    : id === 'mixpanel'
      ? { status: 'ok', results: { status: 'NOT_FOUND', requesting_user: 'private' } }
      : { next: null, previous: null, results: [{ email: 'private' }] };
function capture(id: string) {
  return vi
    .fn<typeof fetch>()
    .mockImplementation(async (_url, init) =>
      Response.json(success(id, JSON.parse(String(init?.body ?? '[]')))),
    );
}

describe('reviewed analytics adapters', () => {
  it.each(['segment', 'mixpanel', 'posthog'])(
    '%s invokes the native schema through the sink boundary',
    async (id) => {
      const mapping = sinkMappingById(id);
      const fetch = capture(id);
      const ctx = {
        connectionId: 'connection-1',
        ingestRunId: 'run-1',
        config: { region: 'us', enabled: true, ...(id === 'posthog' ? { projectId: '123' } : {}) },
        credentials: context(fetch).credentials,
        now: () => '2026-11-09T00:00:00Z',
        pieceStore: {},
      } as ConnectorContext<PieceConfig>;
      const result = await invokeSinkAction(ctx, {
        sink: mapping,
        piece: sinkPieceMapping(mapping),
        action: mapping.sink.actions.upsert,
        tokens: { key: 'user-123', fields: { event: event() } },
        runtime: { analyticsFetch: fetch },
      });
      expect(result).toMatchObject({ status: 'ok' });
    },
  );
  it.each([
    ['segment', 'us', 'https://api.segment.io/v1/batch'],
    ['segment', 'eu', 'https://events.eu1.segmentapis.com/v1/batch'],
    ['mixpanel', 'us', 'https://api.mixpanel.com/import?strict=1'],
    ['mixpanel', 'eu', 'https://api-eu.mixpanel.com/import?strict=1'],
    ['mixpanel', 'in', 'https://api-in.mixpanel.com/import?strict=1'],
    ['posthog', 'us', 'https://us.i.posthog.com/batch/'],
    ['posthog', 'eu', 'https://eu.i.posthog.com/batch/'],
  ])('%s %s uses its reviewed host and authentication', async (id, region, url) => {
    const fetch = capture(id);
    const ctx = context(fetch, { region });
    expect(await analyticsAdapter(id).track(ctx, [event()], { batch: false })).toMatchObject([
      { status: 'ok', farId: 'user-123' },
    ]);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(url);
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get('Content-Type')).toBe('application/json');
    if (id !== 'posthog')
      expect(headers.get('Authorization')).toBe(
        `Basic ${Buffer.from(`${id === 'segment' ? 'secret-write' : 'secret-project'}:`).toString('base64')}`,
      );
    else expect(payload(fetch).api_key).toBe('secret-capture');
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe('error');
  });
  it.each([false, true])('keeps sender IP out of analytics events (backfill=%s)', async (batch) => {
    const posthog = capture('posthog');
    const mixpanel = capture('mixpanel');
    const segment = capture('segment');
    const amplitude = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ code: 200, events_ingested: 1 }));
    const original = event({ properties: { source: 'github', $geoip_disable: false } });
    await analyticsAdapter('posthog').track(context(posthog), [original, event()], { batch });
    expect(payload(posthog).batch.map((row: { properties: unknown }) => row.properties)).toEqual([
      { source: 'github', $geoip_disable: true },
      { source: 'github', $geoip_disable: true },
    ]);
    expect(original.properties?.$geoip_disable).toBe(false);
    await analyticsAdapter('mixpanel').track(
      context(mixpanel),
      [event(), event({ properties: { ip: '192.0.2.1' } })],
      { batch },
    );
    expect(payload(mixpanel)).toMatchObject([
      { properties: { source: 'github', ip: 0 } },
      { properties: { ip: 0 } },
    ]);
    // Segment server calls omit context.ip. Amplitude only uses the uploader
    // address when explicitly asked for ip: '$remote'.
    await analyticsAdapter('segment').track(context(segment), [event()], { batch });
    expect(payload(segment).batch[0].context).not.toHaveProperty('ip');
    const ctx = context(amplitude);
    await analyticsAdapter('amplitude').track(
      { ...ctx, credentials: { apiKey: 'fixture' } },
      [event()],
      { batch },
    );
    expect(payload(amplitude).events[0]).not.toHaveProperty('ip');
  });
  it('skips only Mixpanel events whose group would overwrite or lose a property', async () => {
    const fetch = capture('mixpanel');
    const conflict = [
      'source',
      'Community Source',
      'ip',
      'time',
      'distinct_id',
      '$insert_id',
      '$user_id',
      '$ignore',
    ];
    const rows = conflict.map((key) =>
      event({
        properties: { source: 'generic', 'Community Source': 'YouTube' },
        groups: { [key]: ['org-1'] },
      }),
    );
    const ok = event({ groups: { company: ['org-1'] } });
    const outcomes = await analyticsAdapter('mixpanel').track(
      context(fetch),
      [ok, ...rows, event({ userId: 'another-user' })],
      { batch: true },
    );
    expect(outcomes).toMatchObject([
      { status: 'ok' },
      ...conflict.map(() => ({
        status: 'skipped',
        localIssue: 'validation',
        reason: expect.stringContaining('group_type'),
      })),
      { status: 'ok' },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(payload(fetch)).toMatchObject([
      { properties: { company: 'org-1', source: 'github' } },
      { properties: { distinct_id: 'another-user' } },
    ]);
  });

  it('disables request IP lookup for Mixpanel group sets and unsets', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ status: 1 }));
    await analyticsAdapter('mixpanel').group(context(fetch), [
      { type: 'organisation', key: 'test-group', set: { name: 'Test' }, unset: ['old'] },
    ]);
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.mixpanel.com/groups?strict=1&ip=0');
    expect(payload(fetch)).toMatchObject([{ $set: { name: 'Test' } }, { $unset: ['old'] }]);
  });
  it('uses HTTPS-only custom PostHog origins and rejects paths, queries and credentials', async () => {
    const fetch = capture('posthog');
    await analyticsAdapter('posthog').track(
      context(fetch, { region: 'custom', host: 'https://analytics.example.com' }),
      [event()],
      { batch: true },
    );
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://analytics.example.com/batch/');
    expect(payload(fetch).historical_migration).toBe(true);
    for (const host of [
      'http://example.com',
      'https://example.com/path',
      'https://example.com/?key=x',
      'https://user:pass@example.com',
      'https://example.com/#fragment',
    ])
      expect(
        PostHogConnectionConfig.safeParse({ region: 'custom', host, projectId: '1' }).success,
      ).toBe(false);
    expect(PostHogConnectionConfig.safeParse({ region: 'custom', projectId: '1' }).success).toBe(
      false,
    );
  });
  it.each(['segment', 'mixpanel', 'posthog'])(
    '%s splits at the count cap and preserves input outcomes',
    async (id) => {
      const adapter = analyticsAdapter(id);
      const fetch = capture(id);
      const results = await adapter.track(
        context(fetch),
        Array.from({ length: adapter.limits.events + 1 }, (_, i) => event({ userId: `user-${i}` })),
        { batch: true },
      );
      expect(results).toHaveLength(adapter.limits.events + 1);
      expect(results.every((r) => r.status === 'ok')).toBe(true);
      expect(fetch.mock.calls.length).toBeGreaterThan(1);
      for (let i = 0; i < fetch.mock.calls.length; i++) {
        const body = payload(fetch, i);
        expect((Array.isArray(body) ? body : body.batch).length).toBeLessThanOrEqual(
          adapter.limits.events,
        );
      }
      expect(results.at(-1)).toMatchObject({ farId: `user-${adapter.limits.events}` });
    },
  );
  it.each(['segment', 'mixpanel', 'posthog'])(
    '%s splits byte limits before sending',
    async (id) => {
      const adapter = analyticsAdapter(id);
      const fetch = capture(id);
      // Many bounded strings survive Mixpanel's truncation and stay below its per-event cap.
      const props = Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [`p${i}`, 'x'.repeat(200)]),
      );
      const propertyBag = id === 'segment' ? { p: 'x'.repeat(20_000) } : props;
      const n = id === 'segment' ? 30 : id === 'mixpanel' ? 300 : 510;
      const results = await adapter.track(
        context(fetch),
        Array.from({ length: n }, () => event({ properties: propertyBag })),
        { batch: true },
      );
      expect(results.every((r) => r.status === 'ok')).toBe(true);
      expect(fetch.mock.calls.length).toBeGreaterThan(1);
      for (const call of fetch.mock.calls)
        expect(Buffer.byteLength(String(call[1]?.body))).toBeLessThan(adapter.limits.bytes);
    },
  );
  it.each(['segment', 'mixpanel', 'posthog'])(
    '%s splits 413 and holds later chunks on 429',
    async (id) => {
      const fetch = capture(id);
      fetch.mockResolvedValueOnce(Response.json({}, { status: 413 }));
      expect(
        await analyticsAdapter(id).track(context(fetch), [event(), event()], { batch: true }),
      ).toMatchObject([{ status: 'ok' }, { status: 'ok' }]);
      expect(fetch).toHaveBeenCalledTimes(3);
      fetch.mockClear();
      fetch
        .mockResolvedValueOnce(Response.json({}, { status: 413 }))
        .mockResolvedValueOnce(
          Response.json({}, { status: 429, headers: { 'Retry-After': '120' } }),
        );
      const result = await analyticsAdapter(id).track(context(fetch), [event(), event()], {
        batch: true,
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject([
        { status: 'retry', seconds: 120, analyticsThrottle: 'project' },
        { status: 'retry', seconds: 120 },
      ]);
    },
  );
  it.each(['segment', 'mixpanel', 'posthog'])(
    '%s sanitizes network/provider errors and holds refused credentials',
    async (id) => {
      const secrets = Object.values(context(capture(id)).credentials);
      for (const status of [400, 401, 403, 429, 500, 502, 503]) {
        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValue(Response.json({ error: secrets.join(' ') }, { status }));
        const result = await analyticsAdapter(id).track(context(fetch), [event()], {
          batch: false,
        });
        expect(result[0]?.status).toBe(status === 400 ? 'skipped' : 'retry');
        if (status === 401 || status === 403)
          expect(result[0]).toMatchObject({ credentialRefused: true, paced: true });
        for (const key of secrets) expect(JSON.stringify(result)).not.toContain(key);
      }
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockRejectedValue(new Error(secrets.join(' ')));
      expect(
        await analyticsAdapter(id).track(context(fetch), [event()], { batch: false }),
      ).toMatchObject([{ status: 'retry' }]);
    },
  );
  it('honours Segment reset seconds and Retry-After together', async () => {
    const now = Date.parse('2026-11-09T00:00:00Z') / 1000;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        Response.json(
          {},
          { status: 429, headers: { 'Retry-After': '2', 'X-RateLimit-Reset': String(now + 300) } },
        ),
      );
    expect(
      await analyticsAdapter('segment').track(context(fetch), [event()], { batch: false }),
    ).toMatchObject([{ seconds: 300, paced: true }]);
  });
  it('ignores unrepresentable quota deadlines independently and keeps valid long waits', async () => {
    const overflow = '18446744073709551615';
    const longWait = 63_072_000;
    const now = Date.parse('2026-11-09T00:00:00Z') / 1000;
    for (const [retry, reset, expected] of [
      [overflow, String(now + 300), 300],
      [new Date((now + longWait) * 1000).toUTCString(), overflow, longWait],
      [overflow, overflow, 60],
    ] as const) {
      const fetch = async () =>
        Response.json(
          {},
          { status: 429, headers: { 'Retry-After': retry, 'X-RateLimit-Reset': reset } },
        );
      expect(
        await analyticsAdapter('segment').track(context(fetch), [event()], { batch: false }),
      ).toMatchObject([{ status: 'retry', seconds: expected, paced: true }]);
    }
  });
  it('maps Mixpanel failed_records by index without resending accepted records', async () => {
    for (const key of ['$insert_id', 'insert_id']) {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        Response.json(
          {
            code: 400,
            error: 'secret-project',
            failed_records: [
              { index: 1, [key]: event().insertId, field: 'time', message: 'secret-project' },
            ],
            num_records_imported: 2,
          },
          { status: 400 },
        ),
      );
      expect(
        await analyticsAdapter('mixpanel').track(
          context(fetch),
          [event({ userId: 'first' }), event({ userId: 'bad' }), event({ userId: 'last' })],
          { batch: true },
        ),
      ).toMatchObject([
        { status: 'ok', farId: 'first' },
        { status: 'skipped', code: 400 },
        { status: 'ok', farId: 'last' },
      ]);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
  it('validates Mixpanel times, IDs and property count; truncates property strings', async () => {
    const adapter = analyticsAdapter('mixpanel');
    const fetch = capture('mixpanel');
    for (const id of [
      'anon',
      'Anonymous',
      'null',
      'none',
      'undefined',
      'unknown',
      '0',
      '-1',
      'true',
      'false',
      '[]',
      '{}',
      'n/a',
      'na',
      'nil',
      '<nil>',
      '00000000-0000-0000-0000-000000000000',
    ])
      expect(adapter.userIdValid(id)).toBe(false);
    expect(adapter.userIdValid('x')).toBe(true);
    const outcomes = await adapter.track(
      context(fetch),
      [
        event({ time: 0 }),
        event({ time: Date.parse('2026-11-10') }),
        event({ insertId: 'invalid_id' }),
        event({
          properties: Object.fromEntries(Array.from({ length: 255 }, (_, i) => [`p${i}`, i])),
        }),
        event({ properties: { title: 'x'.repeat(1024), nested: ['y'.repeat(500)] } }),
      ],
      { batch: false },
    );
    expect(outcomes.map((o) => o.status)).toEqual([
      'skipped',
      'skipped',
      'skipped',
      'skipped',
      'ok',
    ]);
    expect(payload(fetch)[0].properties.title).toHaveLength(255);
    expect(payload(fetch)[0].properties.nested[0]).toHaveLength(255);
  });
  it('Mixpanel backoff starts at two seconds and caps its exponential part at sixty', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({}, { status: 503 }));
    for (const [attempt, low, high] of [
      [1, 3, 7],
      [2, 5, 9],
      [10, 61, 65],
    ]) {
      const result = (
        await analyticsAdapter('mixpanel').track(
          { ...context(fetch), attempt: attempt ?? 1 },
          [event()],
          {
            batch: false,
          },
        )
      )[0];
      expect(result?.status).toBe('retry');
      if (result?.status === 'retry') {
        expect(result.seconds).toBeGreaterThanOrEqual(low as number);
        expect(result.seconds).toBeLessThanOrEqual(high as number);
      }
    }
  });
  it('maps sets, separate Mixpanel unsets, and strict profile errors back to users', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ status: 1 }));
    const ctx = context(fetch);
    const adapter = analyticsAdapter('mixpanel');
    expect(
      await adapter.identify(ctx, [
        { userId: 'user-1', set: { ocmgr_segments: [] }, unset: ['old'] },
        { userId: 'user-2', set: { name: 'Ada' } },
      ]),
    ).toMatchObject([{ status: 'ok' }, { status: 'ok' }]);
    expect(String(fetch.mock.calls[0]?.[0])).toContain('/engage?strict=1&ip=0');
    expect(payload(fetch)).toHaveLength(3);
    expect(payload(fetch)[1]).toMatchObject({ $unset: ['old'], $distinct_id: 'user-1' });
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).has('Content-Encoding')).toBe(false);
    fetch.mockResolvedValueOnce(
      Response.json({ status: 0, errors: [{ index: 1, message: 'secret-project' }] }),
    );
    expect(
      await adapter.identify(ctx, [
        { userId: 'user-1', set: {}, unset: ['old'] },
        { userId: 'user-2', set: {} },
      ]),
    ).toMatchObject([{ status: 'skipped' }, { status: 'ok' }]);
  });
  it('rejects PostHog silent-drop IDs and sends identify/group without aliases', async () => {
    const fetch = capture('posthog');
    const adapter = analyticsAdapter('posthog');
    const ctx = context(fetch);
    expect(adapter.userIdValid('x'.repeat(201))).toBe(false);
    expect(
      await adapter.track(
        ctx,
        [event({ userId: '' }), event({ name: '' }), event({ userId: 'x'.repeat(201) })],
        { batch: false },
      ),
    ).toMatchObject([{ status: 'skipped' }, { status: 'skipped' }, { status: 'skipped' }]);
    expect(fetch).not.toHaveBeenCalled();
    await adapter.identify(ctx, [
      { userId: 'user-123', set: { ocmgr_segments: ['Champions'] }, unset: ['old'] },
    ]);
    expect(payload(fetch).batch[0]).toEqual({
      event: '$identify',
      distinct_id: 'user-123',
      properties: {
        $geoip_disable: true,
        $set: { ocmgr_segments: ['Champions'] },
        $unset: ['old'],
      },
    });
    await adapter.group(ctx, [
      { type: 'ocmgr_organisation', key: 'org-1', set: { name: 'Acme', members: 2 } },
    ]);
    expect(payload(fetch, 1).batch[0]).toMatchObject({
      event: '$groupidentify',
      distinct_id: 'ocmgr_group_setup',
      properties: { $geoip_disable: true, $group_key: 'org-1', $group_set: { name: 'Acme' } },
    });
    await adapter.track(ctx, [event({ groups: { ocmgr_organisation: ['org-1', 'org-2'] } })], {
      batch: true,
    });
    expect(payload(fetch, 2).batch[0].properties.$groups).toEqual({ ocmgr_organisation: 'org-1' });
    expect(JSON.stringify(fetch.mock.calls)).not.toContain('$create_alias');
  });
  it.each(['identify', 'group'] as const)(
    'maps every Mixpanel %s write failure to its logical item, including after a split',
    async (operation) => {
      for (const split of [false, true]) {
        for (const failedIndex of [0, 1, 2]) {
          const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => {
            const rows = JSON.parse(String(init?.body)) as Record<string, unknown>[];
            if (split && rows.length === 3) return new Response(null, { status: 413 });
            const index = rows.findIndex((r) => {
              const id = r.$distinct_id ?? r.$group_id;
              return failedIndex === 2
                ? id === 'item-2'
                : id === 'item-1' && (failedIndex === 1 ? '$unset' in r : '$set' in r);
            });
            return Response.json(
              index < 0
                ? { status: 1 }
                : { status: 0, failed_records: [{ index, message: 'secret-project' }] },
            );
          });
          const items = [
            { userId: 'item-1', type: 'org', key: 'item-1', set: { name: 'One' }, unset: ['old'] },
            { userId: 'item-2', type: 'org', key: 'item-2', set: { name: 'Two' } },
          ];
          const outcomes = await analyticsAdapter('mixpanel')[operation](context(fetch), items);
          expect(outcomes.map((o) => o.status)).toEqual(
            failedIndex === 2 ? ['ok', 'skipped'] : ['skipped', 'ok'],
          );
          expect(JSON.stringify(outcomes)).not.toContain('secret-project');
          expect(payload(fetch)).toHaveLength(3);
          expect(fetch).toHaveBeenCalledTimes(split ? 3 : 1);
        }
      }
    },
  );
  it.each(['segment', 'posthog'])(
    '%s keeps sets and unsets in one entry and restores locally rejected item positions',
    async (id) => {
      for (const operation of ['identify', 'group'] as const) {
        const fetch = capture(id);
        const items = [
          { userId: 'item-1', type: 'org', key: 'item-1', set: { name: 'One' }, unset: ['old'] },
          { userId: '', type: 'org', key: '', set: {} },
          { userId: 'item-2', type: 'org', key: 'item-2', set: { name: 'Two' } },
        ];
        const outcomes = await analyticsAdapter(id)[operation](context(fetch), items);
        expect(outcomes).toMatchObject([
          { status: 'ok', farId: 'item-1' },
          { status: 'skipped' },
          { status: 'ok', farId: 'item-2' },
        ]);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(payload(fetch).batch).toHaveLength(2);
      }
    },
  );
  it('names Datum as the sending integration on every Segment call', async () => {
    const fetch = capture('segment');
    const adapter = analyticsAdapter('segment');
    await adapter.track(context(fetch), [event({ groups: { org: 'org-1' } })], { batch: true });
    await adapter.identify(context(fetch), [{ userId: 'user-1', set: {}, unset: [] }]);
    await adapter.group(context(fetch), [{ type: 'org', key: 'org-1', set: {} }]);
    const integration = { name: 'datum', version: '1.0.0' };
    expect([0, 1, 2].map((i) => payload(fetch, i).batch[0].context)).toEqual([
      { groupId: 'org-1', integration },
      { integration },
      { integration },
    ]);
  });
  it('writes Segment traits and Mixpanel registered group properties', async () => {
    const fetch = capture('segment');
    const ctx = context(fetch);
    await analyticsAdapter('segment').identify(ctx, [
      { userId: 'user-1', set: { ocmgr_segments: [] }, unset: ['old'] },
    ]);
    expect(payload(fetch).batch[0]).toMatchObject({
      type: 'identify',
      userId: 'user-1',
      traits: { ocmgr_segments: [], old: null },
    });
    await analyticsAdapter('segment').group(ctx, [
      { type: 'org', key: 'org-1', set: { name: 'Acme' } },
    ]);
    expect(payload(fetch, 1).batch[0]).toMatchObject({
      type: 'group',
      groupId: 'org-1',
      traits: { name: 'Acme' },
    });
    const mix = capture('mixpanel');
    await analyticsAdapter('mixpanel').track(
      context(mix),
      [event({ groups: { org: ['org-1', 'org-2'] } })],
      { batch: false },
    );
    expect(payload(mix)[0].properties.org).toBe('org-1');
  });
  it('keeps deterministic IDs and historical flags on PostHog property events', async () => {
    const fetch = capture('posthog');
    const ctx = { ...context(fetch), backfill: true };
    const adapter = analyticsAdapter('posthog');
    const stamp = { insertId: event().insertId, time: event().time };
    await adapter.identify(ctx, [{ userId: 'user-123', set: { name: 'Ada' }, ...stamp }]);
    await adapter.group(ctx, [{ type: 'org', key: 'org-1', set: { name: 'Acme' }, ...stamp }]);
    for (let i = 0; i < 2; i++)
      expect(payload(fetch, i)).toMatchObject({
        historical_migration: true,
        batch: [{ uuid: stamp.insertId, timestamp: '2020-01-01T00:00:00.000Z' }],
      });
    await adapter.group(ctx, [{ type: 'org', key: 'org-2', set: { name: undefined } }]);
    expect(payload(fetch, 2).batch[0].properties.$group_set.name).toBe('org-2');
    const segment = capture('segment');
    await analyticsAdapter('segment').identify(context(segment), [
      { userId: 'user-123', set: {}, ...stamp },
    ]);
    expect(payload(segment).batch[0]).toMatchObject({
      messageId: stamp.insertId,
      timestamp: '2020-01-01T00:00:00.000Z',
    });
  });

  it('splits Mixpanel profile updates at 2000 including separate unset writes', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => Response.json({ status: 1 }));
    const result = await analyticsAdapter('mixpanel').identify(
      context(fetch),
      Array.from({ length: 1001 }, (_, i) => ({ userId: `user-${i}`, set: {}, unset: ['old'] })),
    );
    expect(result).toHaveLength(1001);
    expect(result.every((o) => o.status === 'ok')).toBe(true);
    expect(fetch.mock.calls.length).toBeGreaterThan(1);
    for (let i = 0; i < fetch.mock.calls.length; i++)
      expect(payload(fetch, i).length).toBeLessThanOrEqual(2000);
  });

  it('partitions a page batcher by vendor, credentials and historical mode', async () => {
    const dispatch = createAnalyticsBatcher();
    const fetch = capture('posthog');
    const ctx = context(fetch);
    const adapter = analyticsAdapter('posthog');
    const result = await Promise.all([
      dispatch(adapter, ctx, { kind: 'event', value: event(), batch: true }),
      dispatch(adapter, ctx, { kind: 'event', value: event(), batch: true }),
      dispatch(adapter, ctx, { kind: 'event', value: event(), batch: false }),
      dispatch(
        adapter,
        { ...ctx, credentials: { ...ctx.credentials, projectApiKey: 'rotated' } },
        { kind: 'event', value: event(), batch: true },
      ),
    ]);
    expect(result.every((o) => o.status === 'ok')).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(payload(fetch).batch).toHaveLength(2);
  });

  it.each(['segment', 'posthog', 'mixpanel', 'amplitude'])(
    '%s rechecks individual deadlines on both halves after a 413',
    async (id) => {
      const dispatch = createAnalyticsBatcher();
      const deadline = 8e15;
      const clock = vi.spyOn(Date, 'now');
      const fetch = capture(id);
      const ctx = context(fetch);
      ctx.credentials.apiKey = 'fake-key';
      fetch
        .mockResolvedValueOnce(Response.json({}, { status: 413 }))
        .mockImplementationOnce(async (_, init) => {
          clock.mockReturnValue(deadline);
          return Response.json(success(id, JSON.parse(String(init?.body))));
        });
      // All four events have the same user. A finished row must keep its
      // result even when its cutoff passes before the next request starts.
      try {
        const outcomes = await Promise.all(
          [deadline, Infinity, deadline, Infinity].map((admissionDeadline, i) =>
            dispatch(
              analyticsAdapter(id),
              { ...ctx, admissionDeadline },
              { kind: 'event', batch: true, value: event({ insertId: `insert-${i}` }) },
            ),
          ),
        );
        expect(outcomes).toMatchObject([
          { status: 'ok' },
          { status: 'ok' },
          { status: 'retry', paced: true, waitReason: 'admission_deadline' },
          { status: 'ok' },
        ]);
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(String(fetch.mock.calls[2]?.[1]?.body)).toContain('insert-3');
        expect(String(fetch.mock.calls[2]?.[1]?.body)).not.toContain('insert-2');
      } finally {
        clock.mockRestore();
      }
    },
  );
  it('keeps both Mixpanel profile writes with their own delivery after splitting', async () => {
    const deadline = 8e15;
    const clock = vi.spyOn(Date, 'now');
    const fetch = capture('mixpanel');
    fetch
      .mockImplementationOnce(async () => {
        clock.mockReturnValue(deadline);
        return Response.json({}, { status: 413 });
      })
      .mockResolvedValueOnce(Response.json({ status: 1 }));
    const dispatch = createAnalyticsBatcher();
    const ctx = context(fetch);
    try {
      const result = await Promise.all(
        [deadline, Infinity].map((admissionDeadline, i) =>
          dispatch(
            analyticsAdapter('mixpanel'),
            { ...ctx, admissionDeadline },
            { kind: 'identify', value: { userId: `user-${i}`, set: { a: 1 }, unset: ['b'] } },
          ),
        ),
      );
      expect(result).toMatchObject([
        { status: 'retry', waitReason: 'admission_deadline' },
        { status: 'ok' },
      ]);
      expect(result[0]).not.toHaveProperty('mayHaveWritten');
      expect(payload(fetch, 1)).toMatchObject([
        { $distinct_id: 'user-1', $set: { a: 1 } },
        { $distinct_id: 'user-1', $unset: ['b'] },
      ]);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });
  it.each(['lease', 'throttle'])(
    'records a possible copy when Mixpanel takes a set and a %s holds its unset',
    async (cause) => {
      const deadline = 8e15;
      const clock = vi.spyOn(Date, 'now');
      const fetch = capture('mixpanel');
      fetch
        .mockResolvedValueOnce(Response.json({}, { status: 413 }))
        .mockImplementationOnce(async () => {
          if (cause === 'lease') clock.mockReturnValue(deadline);
          return Response.json({ status: 1 });
        })
        .mockResolvedValueOnce(Response.json({}, { status: 429 }));
      try {
        expect(
          await analyticsAdapter('mixpanel').identify(
            { ...context(fetch), admissionDeadline: deadline },
            [{ userId: 'user', set: { a: 1 }, unset: ['b'] }],
          ),
        ).toMatchObject([{ status: 'retry', paced: true, mayHaveWritten: true }]);
      } finally {
        clock.mockRestore();
      }
    },
  );
  it('leaves out a claim whose lease has no time left when its batch goes out', async () => {
    const dispatch = createAnalyticsBatcher();
    const fetch = capture('posthog');
    const ctx = context(fetch);
    const adapter = analyticsAdapter('posthog');
    const send = (admissionDeadline: number, insertId: string) =>
      dispatch(
        adapter,
        { ...ctx, admissionDeadline },
        { kind: 'event', value: event({ insertId }), batch: true },
      );
    const deadline = 8e15; // Far beyond the real clock, until the first request moves it.
    const clock = vi.spyOn(Date, 'now');
    fetch.mockImplementationOnce(async () => {
      clock.mockReturnValue(deadline);
      return Response.json({});
    });
    try {
      const [first, late, live] = await Promise.all([
        dispatch(adapter, ctx, { kind: 'event', value: event(), batch: false }),
        send(deadline, 'late'),
        send(Infinity, 'live'),
      ]);
      expect(first?.status).toBe('ok');
      expect(late).toMatchObject({
        status: 'retry',
        paced: true,
        waitReason: 'admission_deadline',
      });
      expect(live?.status).toBe('ok');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(payload(fetch, 1).batch).toMatchObject([{ uuid: 'live' }]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('analytics deletion and read-only verification', () => {
  it.each([
    { writeKey: '', publicApiToken: '', status: 'retry', requests: 0 },
    { writeKey: ' ', publicApiToken: 'public', status: 'retry', requests: 0 },
    { writeKey: 'write', publicApiToken: ' ', status: 'ok', requests: 0 },
    { writeKey: 'write', publicApiToken: 'public', status: 'ok', requests: 1 },
  ])(
    'verifies Segment with writeKey="$writeKey" and publicApiToken="$publicApiToken"',
    async ({ writeKey, publicApiToken, status, requests }) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(async () => Response.json(probe('segment')));
      const result = await analyticsAdapter('segment').verify({
        ...context(fetch),
        config: { region: 'us' },
        credentials: { writeKey, publicApiToken },
      });
      expect(result.status).toBe(status);
      if (status === 'retry') expect(result).toMatchObject({ credentialRefused: true });
      else if (!requests)
        expect(analyticsNotice(result)).toContain('cannot delete a person from Segment');
      expect(fetch).toHaveBeenCalledTimes(requests);
    },
  );

  it.each(['amplitude', 'segment', 'mixpanel', 'posthog'])(
    '%s proves absence only for an empty ID list, never a rejected privacy endpoint',
    async (id) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const ctx = context(fetch);
      if (id !== 'posthog') ctx.config = { region: 'us' };
      Object.assign(ctx.credentials, { apiKey: 'test', secretKey: 'test' });
      const adapter = analyticsAdapter(id);
      expect(await adapter.requestDeletion(ctx, [])).toMatchObject({
        status: 'skipped',
        nothingToErase: true,
      });
      expect(fetch).not.toHaveBeenCalled();
      for (const status of [400, 404, 410, 422]) {
        fetch.mockResolvedValueOnce(Response.json({ message: 'private@example.org' }, { status }));
        const result = await adapter.requestDeletion(ctx, ['private-id']);
        expect(result).toMatchObject({ status: 'skipped', code: status });
        expect(result).not.toHaveProperty('nothingToErase');
        expect(JSON.stringify(result)).not.toContain('private');
      }
    },
  );

  it('holds Segment deletion without a Public API token', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const writeOnly = {
      ...context(fetch),
      config: { region: 'us' },
      credentials: { writeKey: 'secret-write' },
    };
    expect(
      await analyticsAdapter('segment').requestDeletion(writeOnly, ['user-123']),
    ).toMatchObject({
      status: 'skipped',
      repairable: true,
      reason: expect.stringContaining('publicApiToken'),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['segment', 'mixpanel', 'posthog'])(
    '%s persists deletion quota refusals separately from ingestion',
    async (id) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json({}, { status: 429, headers: { 'Retry-After': '86400' } }));
      const ctx = {
        ...context(fetch),
        config: id === 'segment' ? { region: 'us' } : context(fetch).config,
      };
      expect(await analyticsAdapter(id).requestDeletion(ctx, ['user-123'])).toMatchObject({
        status: 'retry',
        paced: true,
        analyticsThrottle: 'privacy',
        seconds: 86400,
      });
    },
  );

  it.each(['us', 'eu'])(
    'Segment %s uses regulations, scope selection, receipts and safe statuses',
    async (region) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json({ data: { regulateId: 'reg-123' } }));
      const ctx = { ...context(fetch), config: { region, regulationType: 'DELETE_INTERNAL' } };
      const adapter = analyticsAdapter('segment');
      expect(await adapter.requestDeletion(ctx, ['user-123'])).toMatchObject({
        status: 'ok',
        response: { state: 'requested', references: ['reg-123'], userIds: ['user-123'] },
      });
      expect(String(fetch.mock.calls[0]?.[0])).toBe(
        `${region === 'eu' ? 'https://eu1.api.segmentapis.com' : 'https://api.segmentapis.com'}/regulations`,
      );
      expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe(
        'Bearer secret-public',
      );
      expect(payload(fetch)).toEqual({
        regulationType: 'DELETE_INTERNAL',
        subjectType: 'USER_ID',
        subjectIds: ['user-123'],
      });
      for (const overallStatus of [
        'INITIALIZED',
        'INVALID',
        'NOT_SUPPORTED',
        'RUNNING',
        'PARTIAL_SUCCESS',
        'FAILED',
        'FINISHED',
      ]) {
        fetch.mockResolvedValueOnce(
          Response.json({ data: { regulation: { id: 'reg-123', overallStatus } } }),
        );
        expect(await adapter.deletionStatus(ctx, 'reg-123')).toMatchObject({
          status: 'ok',
          response: { vendorStatus: overallStatus },
        });
      }
    },
  );
  it.each([
    { status: 'ok', results: { task_id: 'task-1' } },
    { status: 'ok', results: { tracking_id: 'task-1' } },
    { status: 'ok', results: [{ tracking_id: 'task-1' }] },
  ])('accepts documented Mixpanel receipt variants %j', async (response) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(response));
    expect(
      await analyticsAdapter('mixpanel').requestDeletion(context(fetch), ['user-123']),
    ).toMatchObject({ status: 'ok', response: { state: 'requested', references: ['task-1'] } });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      'https://mixpanel.com/api/app/data-deletions/v3.0/?token=secret-project',
    );
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe(
      'Bearer secret-gdpr',
    );
    expect(payload(fetch)).toEqual({ distinct_ids: ['user-123'], compliance_type: 'GDPR' });
  });
  it.each(['us', 'eu', 'in'])('Mixpanel %s deletion host and status vocabulary', async (region) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const adapter = analyticsAdapter('mixpanel');
    const ctx = context(fetch, { region });
    for (const status of [
      'PENDING',
      'STAGING',
      'STARTED',
      'SUCCESS',
      'FAILURE',
      'REVOKED',
      'NOT_FOUND',
      'UNKNOWN',
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ results: { status } }));
      expect(await adapter.deletionStatus(ctx, 'task-1')).toMatchObject({
        status: 'ok',
        response: { vendorStatus: status },
      });
    }
    expect(String(fetch.mock.calls[0]?.[0])).toContain(
      region === 'eu'
        ? 'https://eu.mixpanel.com/api/app/'
        : region === 'in'
          ? 'https://in.mixpanel.com/api/app/'
          : 'https://mixpanel.com/api/app/',
    );
  });
  it.each(['us', 'eu', 'custom'])(
    'PostHog %s keeps counts and errors owed, without inventing a request ID',
    async (region) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        Response.json(
          {
            persons_found: 1,
            persons_deleted: 0,
            persons_queued_for_deletion: 1,
            events_queued_for_deletion: 2,
            recordings_queued_for_deletion: 0,
            deletion_errors: [],
          },
          { status: 202 },
        ),
      );
      const ctx = context(fetch, {
        region,
        ...(region === 'custom' ? { host: 'https://posthog.example.com' } : {}),
      });
      const adapter = analyticsAdapter('posthog');
      expect(await adapter.requestDeletion(ctx, ['user-123'])).toMatchObject({
        status: 'ok',
        response: {
          state: 'requested',
          references: [],
          counts: { persons_queued_for_deletion: 1 },
          userIds: ['user-123'],
        },
      });
      expect(String(fetch.mock.calls[0]?.[0])).toBe(
        `${region === 'custom' ? 'https://posthog.example.com' : `https://${region}.posthog.com`}/api/projects/123/persons/bulk_delete/`,
      );
      expect(payload(fetch)).toEqual({ distinct_ids: ['user-123'], delete_events: true });
      fetch.mockResolvedValueOnce(
        Response.json(
          { persons_queued_for_deletion: 1, deletion_errors: ['secret-personal'] },
          { status: 202 },
        ),
      );
      const failure = await adapter.requestDeletion(ctx, ['user-123']);
      expect(failure).toMatchObject({ status: 'retry', paced: true });
      expect(JSON.stringify(failure)).not.toContain('secret-personal');
      fetch.mockResolvedValueOnce(
        Response.json({
          results: [
            {
              person_uuid: 'person-123',
              status: 'completed',
              created_at: '2026-11-01T00:00:00Z',
              delete_verified_at: '2026-11-09T00:00:00Z',
              email: 'private',
            },
          ],
        }),
      );
      const status = await adapter.deletionStatus(ctx, 'person-123');
      expect(status).toMatchObject({
        status: 'ok',
        response: { results: [{ person_uuid: 'person-123', status: 'completed' }] },
      });
      expect(JSON.stringify(status)).not.toContain('private');
    },
  );
  it.each(['segment', 'mixpanel', 'posthog'])(
    '%s commits one deletion chunk at a time and never repeats accepted IDs',
    async (id) => {
      const adapter = analyticsAdapter(id);
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(async () =>
          Response.json(
            id === 'segment'
              ? { data: { regulateId: 'ref-1' } }
              : id === 'mixpanel'
                ? { results: { task_id: 'ref-1' } }
                : { persons_queued_for_deletion: 1000, deletion_errors: [] },
            { status: id === 'posthog' ? 202 : 200 },
          ),
        );
      const ctx = {
        ...context(fetch),
        config: id === 'segment' ? { region: 'us' } : context(fetch).config,
      };
      const ids = Array.from({ length: adapter.deletionBudget.ids + 1 }, (_, i) => `user-${i}`);
      const first = await adapter.requestDeletion(ctx, ids);
      expect(first).toMatchObject({
        status: 'retry',
        paced: true,
        deletionReceipt: { state: 'requested' },
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      if (first.status !== 'retry' || !first.deletionReceipt)
        throw new Error('Missing partial receipt');
      expect(first.deletionReceipt.userIds).toHaveLength(adapter.deletionBudget.ids);
      const second = await adapter.requestDeletion(ctx, ids, first.deletionReceipt);
      expect(second).toMatchObject({ status: 'ok', response: { userIds: ids } });
      const body = payload(fetch, 1);
      expect(body.subjectIds ?? body.distinct_ids).toEqual([ids.at(-1)]);
    },
  );
  it('satisfies absent PostHog users and never resends their IDs', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () =>
        Response.json(
          { persons_found: 0, persons_queued_for_deletion: 0, deletion_errors: [] },
          { status: 202 },
        ),
      );
    const adapter = analyticsAdapter('posthog');
    const ctx = context(fetch);
    const ids = ['already-deleted', 'never-ingested'];
    const outcome = await adapter.requestDeletion(ctx, ids);
    expect(outcome).toMatchObject({
      status: 'ok',
      response: {
        state: 'requested',
        userIds: ids,
        vendorStatus: 'not_found',
        counts: { persons_found: 0, persons_queued_for_deletion: 0 },
      },
    });
    if (outcome.status !== 'ok') throw new Error('Missing receipt');
    const receipt = AnalyticsDeletionReceipt.parse(outcome.response);
    expect(await adapter.requestDeletion(ctx, ids, receipt)).toEqual(outcome);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    { persons_found: 0, persons_queued_for_deletion: 0, deletion_errors: ['secret-personal'] },
    { persons_found: 2, persons_queued_for_deletion: 0, deletion_errors: [] },
    { persons_found: 2, persons_queued_for_deletion: 1, deletion_errors: ['secret-personal'] },
    { persons_found: 2, persons_queued_for_deletion: 1, deletion_errors: [] },
  ])('keeps PostHog failures owed with sanitized partial counts: %j', async (response) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => Response.json(response, { status: 202 }));
    const adapter = analyticsAdapter('posthog');
    const ctx = context(fetch);
    const previous = {
      state: 'requested' as const,
      userIds: ['accepted'],
      vendorStatus: 'unknown',
    };
    const ids = ['accepted', 'owed-1', 'owed-2'];
    const first = await adapter.requestDeletion(ctx, ids, previous);
    expect(first).toMatchObject({
      status: 'retry',
      paced: true,
      seconds: 3600,
      deletionReceipt: {
        state: 'requested',
        userIds: ['accepted'],
        vendorStatus: response.persons_queued_for_deletion > 0 ? 'partially_queued' : 'not_queued',
        counts: {
          persons_found: response.persons_found,
          persons_queued_for_deletion: response.persons_queued_for_deletion,
        },
      },
    });
    expect(JSON.stringify(first)).not.toContain('secret-personal');
    if (first.status !== 'retry' || !first.deletionReceipt) throw new Error('Missing receipt');
    await adapter.requestDeletion(ctx, ids, first.deletionReceipt);
    expect(payload(fetch).distinct_ids).toEqual(['owed-1', 'owed-2']);
    expect(payload(fetch, 1).distinct_ids).toEqual(['owed-1', 'owed-2']);
  });
  it.each(['segment', 'mixpanel', 'posthog'])(
    '%s verification only GETs and never exposes response data',
    async (id) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(probe(id)));
      const result = await analyticsAdapter(id).verify(context(fetch));
      expect(result).toEqual({ status: 'ok', response: {} });
      expect(fetch.mock.calls[0]?.[1]?.method).toBe('GET');
      expect(fetch.mock.calls[0]?.[1]?.body).toBeUndefined();
      const path = String(fetch.mock.calls[0]?.[0]);
      expect(path).toContain(
        id === 'segment'
          ? '/regulations?pagination.count=1'
          : id === 'mixpanel'
            ? '/data-deletions/v3.0/00000000-0000-4000-8000-000000000000?'
            : '/api/projects/123/persons/?limit=1',
      );
      fetch.mockResolvedValueOnce(Response.json({ error: 'secret' }, { status: 401 }));
      expect(await analyticsAdapter(id).verify(context(fetch))).toMatchObject({
        status: 'retry',
        credentialRefused: true,
      });
    },
  );
  it.each(['segment', 'mixpanel', 'posthog'])(
    '%s verification refuses a 200 that is not its own response',
    async (id) => {
      const page = () =>
        new Response('<!doctype html><title>private sign-in</title>', {
          headers: { 'Content-Type': 'text/html' },
        });
      const others = ['segment', 'mixpanel', 'posthog'].filter((other) => other !== id);
      for (const response of [
        page(),
        new Response(''),
        Response.json({}),
        Response.json([]),
        Response.json({ status: 'ok' }),
        Response.json({ data: {}, results: {} }),
        ...others.map((other) => Response.json(probe(other))),
      ]) {
        const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
        const result = await analyticsAdapter(id).verify(
          context(
            fetch,
            id === 'posthog' ? { region: 'custom', host: 'https://posthog.example.com' } : {},
          ),
        );
        expect(result).toMatchObject({ status: 'skipped', code: 200 });
        expect(JSON.stringify(result)).not.toContain('private');
      }
    },
  );
  it('accepts an empty PostHog project and an empty Segment regulation list', async () => {
    const empty = { segment: { data: { regulations: [] } }, posthog: { results: [] } };
    for (const [id, body] of Object.entries(empty)) {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(body));
      expect(await analyticsAdapter(id).verify(context(fetch))).toMatchObject({ status: 'ok' });
    }
  });
  it('accepts the missing-task response returned by the Mixpanel EU GDPR API', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        Response.json(
          { status: 'error', error: 'Could not find task matching given task id' },
          { status: 404 },
        ),
      );
    expect(await analyticsAdapter('mixpanel').verify(context(fetch))).toEqual({
      status: 'ok',
      response: {},
    });
  });

  it.each([
    [404, 'Not Found', 'skipped'],
    [403, 'Could not find task matching given task id', 'retry'],
  ] as const)(
    'keeps other Mixpanel failures unverified (%i, %s)',
    async (status, error, outcome) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json({ status: 'error', error }, { status }));
      expect(await analyticsAdapter('mixpanel').verify(context(fetch))).toMatchObject({
        status: outcome,
      });
    },
  );

  it('does not treat a generic GDPR 404 as verified', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ results: { status: 'NOT_FOUND' } }, { status: 404 }));
    expect(await analyticsAdapter('mixpanel').verify(context(fetch))).toMatchObject({
      status: 'skipped',
    });
    expect(await analyticsAdapter('mixpanel').verify(context(fetch))).toMatchObject({
      status: 'ok',
    });
  });
});

it('preserves complete characters when clipping nested Mixpanel properties', async () => {
  const fetch = capture('mixpanel');
  const prefix = 'x'.repeat(254);
  const nested = [`${prefix}🎉`, `🎉${prefix}`];
  await analyticsAdapter('mixpanel').track(context(fetch), [event({ properties: { nested } })], {
    batch: false,
  });
  expect(payload(fetch)[0].properties.nested).toEqual([prefix, `🎉${'x'.repeat(253)}`]);
});
