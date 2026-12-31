import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GenericConfig,
  genericConnector,
  genericDeliveryId,
  mapGenericPayload,
  mapsToNothing,
  standardTitleProblem,
  verifyGenericSignature,
} from '../src/index.js';

const config = GenericConfig.parse({});
const ctx = {
  connectionId: 'conn',
  ingestRunId: 'run',
  config,
  credentials: { secret: 'fixture-secret' },
  now: () => '2026-09-10T00:00:00.000Z',
};
describe('generic connector', () => {
  it('preserves a literal NA title without changing the activity ID', () => {
    const item = { id: 'note', userId: 'ada', type: 'message', occurredAt: ctx.now() };
    const read = (title?: string) =>
      mapGenericPayload(ctx, { activities: [{ ...item, title }] }).activities[0];
    const titled = read('NA');
    expect(titled?.payload.title).toBe('NA');
    expect(titled?.externalId).toBe(read()?.externalId);
  });
  const registration = {
    id: 'a1',
    userId: 'ada',
    type: 'event_registered',
    occurredAt: ctx.now(),
    event: { id: 'workshop', name: 'Workshop', startsAt: ctx.now(), capacity: 20 },
  };

  it.each([' workshop ', ' NA '])('joins a registration to the trimmed event ID %j', (id) => {
    const event = { ...registration.event, id };
    const page = mapGenericPayload(ctx, { activities: [{ ...registration, event }] });
    const threadRef = `generic:event:${id.trim()}`;
    expect(page.events?.[0]).toMatchObject({ externalId: id.trim(), threadRef });
    expect(page.activities[0]?.payload).toMatchObject({
      event_id: id.trim(),
      thread_ref: threadRef,
    });
  });

  it('applies the same event and title rules to a single activity as to a list', () => {
    const single = { activities: registration };
    expect(mapsToNothing(config, single)).toBe(false);
    expect(mapGenericPayload(ctx, single)).toEqual(
      mapGenericPayload(ctx, { activities: [registration] }),
    );
    const blank = { activities: { ...registration, event: { ...registration.event, id: '  ' } } };
    expect(() => mapsToNothing(config, blank)).toThrow('Activity event requires');
    expect(() => mapGenericPayload(ctx, blank)).toThrow('Activity event requires');
    expect(
      standardTitleProblem(config, { activities: { ...registration, title: 'x'.repeat(201) } }),
    ).toContain('activities[0].title');
  });

  const message = { id: 'm1', userId: 'ada', type: 'message', occurredAt: ctx.now() };

  it('keeps NA as a content, reply or thread ID, and unknown as a visibility', () => {
    const context = {
      version: 1,
      contentKey: 'NA',
      visibility: 'unknown',
      response: { kind: 'reply', targetContentKey: 'na', targetIdentityExternalId: 'NA' },
    };
    const page = mapGenericPayload(ctx, {
      activities: [
        { ...message, threadId: 'NA', context },
        { ...message, id: 'm2', context: { version: 1, contentKey: 'p2', visibility: 'N/A' } },
      ],
    });
    expect(page.activities[0]).toMatchObject({ context, payload: { thread: 'NA' } });
    expect(page.activities[1]?.context).toEqual({ version: 1, contentKey: 'p2' });
  });

  it.each(['null', 'undefined', 'None', 'nil', 'N/A', '-', 'unknown'])(
    'reads %j in an unfilled reference as no reference',
    (word) => {
      const response = {
        kind: word,
        targetContentKey: word,
        targetIdentityExternalId: word,
      };
      const page = mapGenericPayload(ctx, {
        activities: [
          { ...message, threadId: word, context: { contentKey: word, response } },
          { ...message, id: 'm2', threadId: word, context: { contentKey: 'p2', response } },
        ],
      });
      expect(page.activities.map((a) => a.payload)).toEqual([{}, {}]);
      expect(page.activities.map((a) => a.context)).toEqual([
        undefined,
        { version: 1, contentKey: 'p2' },
      ]);
    },
  );

  it('accepts a reply whose fields all say NA', () => {
    const response = { kind: 'NA', targetContentKey: 'NA', targetIdentityExternalId: 'NA' };
    const contexts = ['', 'p1'].map((contentKey) => ({ contentKey, response }));
    const page = mapGenericPayload(ctx, {
      activities: contexts.map((context, i) => ({ ...message, id: `m${i}`, context })),
    });
    expect(page.activities.map((a) => a.context)).toEqual([
      undefined,
      { version: 1, contentKey: 'p1' },
    ]);
  });

  it('validates event metadata and joins registrations and attendance to one community event', () => {
    const event = {
      id: 'workshop',
      name: 'Workshop',
      startsAt: '2026-12-09T00:00:00Z',
      capacity: 20,
    };
    const payload = {
      users: [{ id: 'ada', name: 'Ada' }],
      activities: ['event_registered', 'event_attended'].map((type) => ({
        id: type,
        userId: 'ada',
        type,
        occurredAt: '2026-12-09T02:00:00.000002+01:00',
        event,
      })),
    };
    const page = mapGenericPayload(ctx, payload);
    expect(page.events).toHaveLength(1);
    expect(page.events?.[0]).toMatchObject({
      externalId: 'workshop',
      title: 'Workshop',
      threadRef: 'generic:event:workshop',
      startsAt: event.startsAt,
    });
    expect(page.activities.map((a) => a.payload)).toEqual([
      { event_id: 'workshop', thread_ref: 'generic:event:workshop' },
      { event_id: 'workshop', thread_ref: 'generic:event:workshop' },
    ]);
    expect(page.activities.map((a) => a.occurredAt)).toEqual([
      '2026-12-09T01:00:00.000002Z',
      '2026-12-09T01:00:00.000002Z',
    ]);
    expect(mapsToNothing(config, payload)).toBe(false);
    for (const invalid of [{ startsAt: 'bad' }, { capacity: 0 }, { name: 'x'.repeat(201) }]) {
      const bad = { activities: [{ ...payload.activities[0], event: { ...event, ...invalid } }] };
      expect(() => mapGenericPayload(ctx, bad)).toThrow('Activity event requires');
      expect(() => mapsToNothing(config, bad)).toThrow('Activity event requires');
    }
  });

  it('verifies configuration, lists streams and has no history to pull', async () => {
    expect((await genericConnector.verify(ctx)).ok).toBe(true);
    expect((await genericConnector.verify({ ...ctx, credentials: {} })).ok).toBe(false);
    // Activity added by hand has no vendor to share a secret with.
    const byHand = await genericConnector.verify({
      ...ctx,
      config: GenericConfig.parse({ manual: true }),
      credentials: {},
    });
    expect(byHand).toMatchObject({ ok: true });
    expect(byHand.details).not.toHaveProperty('webhookPath');
    expect(await genericConnector.discover(ctx)).toEqual({ streams: ['users', 'activities'] });
    expect(await genericConnector.backfill(ctx, null)).toMatchObject({
      nextCursor: null,
      fragments: [],
    });
  });
  it('accepts valid raw-body HMAC and rejects altered or missing signatures', () => {
    const raw = Buffer.from('{"users":[]}');
    const header = `sha256=${createHmac('sha256', ctx.credentials.secret).update(raw).digest('hex')}`;
    expect(
      verifyGenericSignature(raw, { 'x-ocmgr-signature': header }, ctx.credentials.secret, config),
    ).toBe(true);
    expect(
      verifyGenericSignature(
        Buffer.from('changed'),
        { 'x-ocmgr-signature': header },
        ctx.credentials.secret,
        config,
      ),
    ).toBe(false);
    expect(verifyGenericSignature(raw, {}, ctx.credentials.secret, config)).toBe(false);
  });
  it('deduplicates by configured pointer, vendor header or raw-body hash', () => {
    const raw = Buffer.from('{}');
    expect(genericDeliveryId(GenericConfig.parse({ dedupeKey: '/id' }), { id: 42 }, {}, raw)).toBe(
      '42',
    );
    expect(
      genericDeliveryId(
        GenericConfig.parse({ mapping: 'webhook-github-star' }),
        {},
        { 'x-github-delivery': 'delivery' },
        raw,
      ),
    ).toBe('delivery');
    expect(genericDeliveryId(config, {}, {}, raw)).toMatch(/^[a-f0-9]{64}$/);
  });
  it('accepts an encoded path secret only at the connection webhook path', async () => {
    const webhook = genericConnector.handleWebhook;
    if (!webhook) throw new Error('Missing webhook handler');
    const secretContext = { ...ctx, credentials: { secret: 'secret/with spaces' } };
    const request = {
      method: 'POST',
      headers: {},
      rawBody: '{"users":[]}',
      url: 'https://ocmgr.test/webhooks/generic/conn/secret%2Fwith%20spaces',
    };
    expect((await webhook(secretContext, request)).fragments).toEqual([]);
    await expect(
      webhook(secretContext, {
        ...request,
        url: 'https://ocmgr.test/webhooks/generic/other/secret%2Fwith%20spaces',
      }),
    ).rejects.toThrow('Invalid webhook signature');
    await expect(
      webhook(
        { ...ctx, credentials: { secret: ctx.connectionId } },
        { ...request, url: 'https://ocmgr.test/webhooks/generic/conn' },
      ),
    ).rejects.toThrow('Invalid webhook signature');
    await expect(
      webhook(secretContext, { ...request, url: 'https://ocmgr.test/webhooks/generic/conn/%zz' }),
    ).rejects.toThrow('Invalid webhook signature');
  });
  it('rejects delivery IDs Postgres cannot store', () => {
    expect(() =>
      genericDeliveryId(
        GenericConfig.parse({ dedupeKey: '/id' }),
        { id: '\0' },
        {},
        Buffer.from('{}'),
      ),
    ).toThrow();
  });
  describe('a pushed attribution object', () => {
    const activity = {
      id: 'signup-1',
      userId: 'ada',
      type: 'joined_community',
      occurredAt: '2026-11-02T12:00:00Z',
    };
    const attributionOf = (attribution: unknown) =>
      mapGenericPayload(ctx, { activities: [{ ...activity, attribution }] }).activities[0]
        ?.attribution;
    beforeEach(() => vi.stubEnv('OCMGR_LINKS', 'on'));
    afterEach(() => vi.unstubAllEnvs());

    it('is read while links are on', () => {
      expect(
        attributionOf({ version: 1, utmSource: 'newsletter', utmContent: 'october.k7m2p9q' }),
      ).toEqual({ version: 1, utmSource: 'newsletter', utmContent: 'october.k7m2p9q' });
    });

    it('loses bad values and never refuses the delivery it came with', () => {
      // A landing URL, an ad-click id or a sixth UTM is not stored, and neither is a
      // value that fails its own check.
      for (const extra of [
        { landingUrl: 'https://example.com/?gclid=1' },
        { gclid: 'abc' },
        { utmId: 'x' },
        { utmMedium: ' padded ' },
        { utmCampaign: 'x'.repeat(201) },
        { utmContent: 'ada@example.com' },
        { clickToken: 'short' },
      ])
        expect(attributionOf({ version: 1, utmSource: 'newsletter', ...extra })).toEqual({
          version: 1,
          utmSource: 'newsletter',
        });
      // A key of the customer's own that happens to share the name.
      for (const theirs of ['google-ads', 7, ['a'], { source: 'google' }, { utmSource: 'x' }])
        expect(attributionOf(theirs)).toBeUndefined();
      // A bad value in one record costs that value, not the page.
      const page = mapGenericPayload(ctx, {
        activities: [
          { ...activity, attribution: { version: 1, utmSource: ' padded ' } },
          { ...activity, id: 'signup-2', attribution: { version: 1, utmSource: 'newsletter' } },
        ],
      });
      expect(page.activities.map((a) => a.attribution)).toEqual([
        undefined,
        { version: 1, utmSource: 'newsletter' },
      ]);
    });

    it('is ignored outright while links are off', () => {
      vi.stubEnv('OCMGR_LINKS', 'off');
      expect(attributionOf({ version: 1, utmSource: 'newsletter' })).toBeUndefined();
      expect(attributionOf({ version: 1, utmSource: ' padded ' })).toBeUndefined();
      expect(attributionOf('not even an object')).toBeUndefined();
    });
  });
  describe('a pushed activity title (ADR 0037, amended 2026-11-07)', () => {
    const activity = (title: unknown) => ({
      activities: [
        { id: 'a1', userId: 'ada', type: 'joined', occurredAt: '2026-09-10T00:00:00Z' },
        { id: 'a2', userId: 'ada', type: 'message', occurredAt: '2026-09-10T00:00:00Z', title },
      ],
    });

    it('is stored as the activity title, up to 200 characters', () => {
      const title = 'x'.repeat(200);
      expect(standardTitleProblem(config, activity(title))).toBeUndefined();
      expect(mapGenericPayload(ctx, activity(title)).activities[1]?.payload).toMatchObject({
        title,
      });
      expect(mapGenericPayload(ctx, activity(null)).activities[1]?.payload).not.toHaveProperty(
        'title',
      );
    });

    it('is refused past 200 characters, naming the activity and the rule', () => {
      const problem = standardTitleProblem(config, activity('x'.repeat(201)));
      expect(problem).toContain('activities[1].title');
      expect(problem).toContain('at most 200 characters');
      expect(problem).toContain('never message text');
      expect(() => mapGenericPayload(ctx, activity('x'.repeat(201)))).toThrow(
        'activities[1].title',
      );
      expect(standardTitleProblem(config, activity(42))).toContain('must be a string');
    });

    it('counts after trimming, and leaves custom mappings and Manual alone', () => {
      expect(standardTitleProblem(config, activity(`  ${'x'.repeat(200)}  `))).toBeUndefined();
      const custom = GenericConfig.parse({ mapping: 'webhook-github-star' });
      expect(standardTitleProblem(custom, activity('x'.repeat(201)))).toBeUndefined();
      const manual = GenericConfig.parse({ manual: true });
      expect(standardTitleProblem(manual, activity('x'.repeat(201)))).toBeUndefined();
    });
  });
  it('only the trusted dial can mark pushed emails verified', () => {
    const payload = { users: [{ id: 'ada', email: 'ada@example.test', verified: true }] };
    expect(mapGenericPayload(ctx, payload).fragments[0]?.verified).toBe(false);
    expect(
      mapGenericPayload({ ...ctx, config: { ...config, trusted: true } }, payload).fragments[0]
        ?.verified,
    ).toBe(true);
    expect(GenericConfig.safeParse({ secret: 'must go through vault' }).success).toBe(false);
  });
  it('shares authentication with intake and replays previously verified bytes after rotation', async () => {
    const rawBody = '{"users":[{"id":"ada","email":"ada@example.test"}]}';
    const request = {
      method: 'POST',
      url: 'https://ocmgr.test/webhooks/generic/conn',
      rawBody,
      headers: {
        'x-ocmgr-signature': `sha256=${createHmac('sha256', ctx.credentials.secret).update(rawBody).digest('hex')}`,
      },
    };
    expect(() => genericConnector.verifyWebhook?.(ctx, request)).not.toThrow();
    const replay = { ...request, headers: {} };
    await expect(
      genericConnector.handleWebhook?.({ ...ctx, credentials: {} }, replay),
    ).rejects.toThrow('Invalid webhook signature');
    const result = await genericConnector.handleWebhook?.(
      { ...ctx, credentials: {}, webhookVerified: true },
      replay,
    );
    expect(result?.fragments[0]).toMatchObject({ externalId: 'id:ada', verified: false });
    expect(GenericConfig.safeParse({ webhookVerified: true }).success).toBe(false);
  });
});
