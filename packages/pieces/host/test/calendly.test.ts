/**
 * `piece:calendly`: webhook deliveries and a backfill walk become
 * `event_registered` / `event_registration_cancelled` on the invitee's own
 * uuid, and every scheduled event a `community_events` row on its thread.
 */
import { describe, expect, it } from 'vitest';
import { currentCalendlyEvent } from '../src/calendly-events.js';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector, mapPieceResult, pieceEvents } from '../src/connector.js';
import { context, fakeRuntime, stored } from './breadth-fakes.js';

const EVENT = {
  event_memberships: [{ user: 'https://api.calendly.com/users/U-1' }],
  uri: 'https://api.calendly.com/scheduled_events/EV-1',
  name: 'Office hours',
  status: 'active',
  start_time: '2026-10-01T15:00:00.000000Z',
  end_time: '2026-10-01T15:30:00.000000Z',
  location: { type: 'physical', location: 'SECRET-ADDRESS' },
  meeting_notes_plain: 'SECRET-NOTES',
};
const delivery = (event: 'invitee.created' | 'invitee.canceled') => ({
  event,
  created_at: event === 'invitee.created' ? '2026-09-20T09:00:00Z' : '2026-09-21T09:00:00Z',
  payload: {
    uri: 'https://api.calendly.com/scheduled_events/EV-1/invitees/INV-1',
    email: 'Ada@Example.com',
    name: 'Ada Lovelace',
    status: event === 'invitee.created' ? 'active' : 'canceled',
    text_reminder_number: '+44 20 7946 0000',
    questions_and_answers: [{ question: 'Topic?', answer: 'SECRET-ANSWER' }],
    tracking: {
      utm_source: 'newsletter',
      utm_medium: 'email',
      utm_content: 'issue-12.k7m2p9q',
      salesforce_uuid: 'SECRET-SALESFORCE',
    },
    cancellation:
      event === 'invitee.canceled' ? { reason: 'SECRET-REASON', canceler_type: 'invitee' } : null,
    scheduled_event: EVENT,
  },
});

function webhookRuntime(current = EVENT) {
  // A current scheduled-event read accompanies historical invitee activity.
  return fakeRuntime((_url, _query, invocation) => {
    if (_url === '/scheduled_events/EV-1') return { status: 200, body: { resource: current } };
    if (invocation.kind === 'trigger-run')
      return {
        ok: true,
        result: [(invocation.payload as { body: unknown }).body],
        store: {},
      };
    return undefined;
  });
}

async function deliver(body: unknown, runtime = webhookRuntime()) {
  const connector = createPieceConnector(pieceMapping('piece:calendly'), runtime);
  const ctx = {
    ...context(
      connector.configSchema.parse({
        user: 'https://api.calendly.com/users/U-1',
        organization: 'https://api.calendly.com/organizations/O-1',
      }),
    ),
    webhookVerified: true,
  };
  const handle = connector.handleWebhook;
  if (!handle) throw new Error('calendly has a webhook trigger');
  return {
    runtime,
    result: await handle(ctx, {
      method: 'POST',
      url: 'https://ocmgr.test/webhooks/piece/connection-1/gateway-secret-of-at-least-32-chars',
      headers: {},
      rawBody: JSON.stringify(body),
    }),
  };
}

describe('piece:calendly', () => {
  it('skips hostname and collection URIs without an event ID', () => {
    const events = pieceEvents(pieceMapping('calendly'), 'scheduled_events', [
      { ...EVENT, uri: 'https://api.calendly.com' },
      { ...EVENT, uri: 'https://api.calendly.com/' },
      { ...EVENT, uri: 'https://api.calendly.com/scheduled_events/?page=1' },
      { ...EVENT, uri: 'https://api.calendly.com/scheduled_events/EV-2/?page=1' },
      EVENT,
    ]);
    expect(events.map((event) => event.externalId)).toEqual(['EV-2', 'EV-1']);
  });

  it('records a booking and a cancellation on the invitee, never on an address', async () => {
    const booked = await deliver(delivery('invitee.created'));
    const cancelled = await deliver(delivery('invitee.canceled'));
    expect(booked.result.activities).toEqual([
      expect.objectContaining({
        externalId: 'EV-1:invitee:INV-1:event_registered',
        identityExternalId: 'invitee:INV-1',
        type: 'event_registered',
        occurredAt: '2026-09-20T09:00:00.000Z',
        payload: { title: 'Office hours', thread_ref: 'calendly:event:EV-1', event_id: 'EV-1' },
        // The booking page's UTMs, read into attribution (ADR 0046) and nowhere else.
        attribution: {
          version: 1,
          utmSource: 'newsletter',
          utmMedium: 'email',
          utmContent: 'issue-12.k7m2p9q',
        },
      }),
    ]);
    expect(cancelled.result.activities[0]).toMatchObject({
      externalId: 'EV-1:invitee:INV-1:event_registration_cancelled',
      type: 'event_registration_cancelled',
    });
    for (const f of booked.result.fragments) {
      expect(f.externalId).toBe('invitee:INV-1');
      expect(f.verified).toBe(false);
    }
    expect(booked.runtime.asked).toEqual([
      expect.objectContaining({
        kind: 'action',
        name: 'custom_api_call',
        url: '/scheduled_events/EV-1',
      }),
    ]);
  });

  it('uses the same action times, titles and campaign fields live and in history', async () => {
    const created = '2026-09-20T23:59:58.012345Z';
    const cancelled = '2026-09-20T23:59:59.678901Z';
    const tracking = {
      utm_source: 'NA',
      utm_medium: 'mail',
      utm_campaign: 'Na',
      utm_content: 'issue-12',
      utm_term: null,
    };
    const mapping = pieceMapping('calendly');
    for (const [event, stream, time] of [
      ['invitee.created', 'booked', created],
      ['invitee.canceled', 'cancelled', cancelled],
    ] as const) {
      const body = delivery(event);
      const payload = {
        ...body.payload,
        tracking,
        created_at: created,
        scheduled_event: { ...EVENT, name: 'NA' },
        cancellation: stream === 'cancelled' ? { created_at: cancelled } : null,
      };
      const live = await deliver({ ...body, payload, created_at: '2026-09-21T00:00:01Z' });
      const history = mapPieceResult(
        mapping,
        stream,
        {
          ...payload,
          ocmgr_parent: { id: 'EV-1', title: 'NA' },
        },
        context({ enabled: true }),
      );
      expect(live.result.activities).toEqual(history.activities);
      expect(history.activities).toMatchObject([
        {
          occurredAt: time,
          payload: { title: 'NA' },
          attribution: {
            utmSource: 'NA',
            utmMedium: 'mail',
            utmCampaign: 'Na',
            utmContent: 'issue-12',
          },
        },
      ]);
      expect(history.activities[0]?.attribution).not.toHaveProperty('utmTerm');
    }
  });

  it('falls back to the envelope for a missing cancellation time, never the booking time', async () => {
    const body = delivery('invitee.canceled');
    const { result } = await deliver({
      ...body,
      payload: { ...body.payload, created_at: '2026-09-18T10:00:00Z' },
    });
    expect(result.activities[0]?.occurredAt).toBe('2026-09-21T09:00:00.000Z');
  });

  it('upserts the scheduled event, with Calendly’s own word on cancellation', async () => {
    const { result } = await deliver(delivery('invitee.created'));
    expect(result.events).toEqual([
      {
        externalId: 'EV-1',
        threadRef: 'calendly:event:EV-1',
        title: 'Office hours',
        startsAt: '2026-10-01T15:00:00.000Z',
        endsAt: '2026-10-01T15:30:00.000Z',
        timezone: null,
        venue: 'in_person',
        platform: 'physical',
        url: null,
        status: 'scheduled',
      },
    ]);
    const cancelledEvent = await deliver(
      delivery('invitee.canceled'),
      webhookRuntime({
        ...EVENT,
        status: 'canceled',
        location: { type: 'zoom_conference', location: 'unused' },
      }),
    );
    expect(cancelledEvent.result.events?.[0]).toMatchObject({
      status: 'cancelled',
      venue: 'online',
    });
  });

  it('stores no answers, reminders, Salesforce id, reasons, notes or locations', async () => {
    for (const kind of ['invitee.created', 'invitee.canceled'] as const) {
      const { result } = await deliver(delivery(kind));
      const text = stored(result);
      for (const secret of [
        'SECRET-ANSWER',
        'SECRET-SALESFORCE',
        'SECRET-REASON',
        'SECRET-NOTES',
        'SECRET-ADDRESS',
        '+44 20',
      ])
        expect(text).not.toContain(secret);
    }
  });

  it('is idempotent: a redelivered webhook names the same rows', async () => {
    const first = await deliver(delivery('invitee.created'));
    const again = await deliver(delivery('invitee.created'));
    expect(again.result.activities.map((a) => a.externalId)).toEqual(
      first.result.activities.map((a) => a.externalId),
    );
    expect(again.result.events?.map((e) => e.externalId)).toEqual(['EV-1']);
    expect(again.result.providerEventId).toBe(first.result.providerEventId);
  });

  it('ignores an event type it does not know instead of inventing an activity', async () => {
    const { result } = await deliver({ ...delivery('invitee.created'), event: 'invitee.no_show' });
    expect(result.activities).toEqual([]);
  });

  it('replaying an old booking keeps current cancellation, title and schedule', async () => {
    const current = {
      ...EVENT,
      status: 'canceled',
      name: 'Updated hours',
      start_time: '2026-10-02T15:00:00Z',
    };
    const { result } = await deliver(delivery('invitee.created'), webhookRuntime(current));
    expect(result.activities[0]).toMatchObject({
      type: 'event_registered',
      occurredAt: '2026-09-20T09:00:00.000Z',
      payload: { title: 'Office hours' },
    });
    expect(result.events?.[0]).toMatchObject({
      status: 'cancelled',
      title: 'Updated hours',
      startsAt: '2026-10-02T15:00:00.000Z',
    });
  });

  it.each([404, 410])(
    'keeps historical activity without changing metadata after HTTP %s',
    async (status) => {
      const { result } = await deliver(
        delivery('invitee.created'),
        fakeRuntime(() => ({ status, body: {} })),
      );
      expect(result.activities).toHaveLength(1);
      expect(result.events).toEqual([]);
    },
  );

  it.each([401, 403, 429, 500])(
    'refuses to ingest stale metadata after HTTP %s',
    async (status) => {
      await expect(
        deliver(
          delivery('invitee.created'),
          fakeRuntime(() => ({ status, body: {} })),
        ),
      ).rejects.toThrow();
    },
  );

  it('refuses a current response for a different event', async () => {
    await expect(
      deliver(
        delivery('invitee.created'),
        webhookRuntime({ ...EVENT, uri: 'https://api.calendly.com/scheduled_events/OTHER' }),
      ),
    ).rejects.toThrow('Invalid Calendly scheduled event response');
  });

  it('keeps a previously authorized booking when the current hosts change without importing the new event metadata', async () => {
    const current = {
      ...EVENT,
      name: 'Other host event',
      event_memberships: [{ user: 'https://api.calendly.com/users/U-2' }],
    };
    const { result } = await deliver(delivery('invitee.created'), webhookRuntime(current));
    expect(result.activities[0]?.payload).toMatchObject({ title: 'Office hours' });
    expect(result.events).toEqual([]);
  });

  it.each([
    'https://attacker.test/scheduled_events/EV-1',
    'https://api.calendly.com/scheduled_events/../users',
    'https://api.calendly.com/scheduled_events/%2e%2e',
    'https://api.calendly.com/scheduled_events/EV-1?secret=never',
  ])('refuses an untrusted event reference before any request: %s', async (uri) => {
    const runtime = webhookRuntime();
    await expect(
      currentCalendlyEvent(pieceMapping('calendly'), context({ enabled: true }), uri, runtime),
    ).rejects.toThrow('Invalid Calendly scheduled event reference');
    expect(runtime.asked).toEqual([]);
  });

  it('refuses malformed current metadata without reflecting the response', async () => {
    const runtime = fakeRuntime(() => ({
      status: 200,
      body: { resource: { ...EVENT, name: 'SECRET-PROVIDER-BODY', status: 'unknown' } },
    }));
    await expect(deliver(delivery('invitee.created'), runtime)).rejects.toThrow(
      'Invalid Calendly scheduled event response',
    );
  });

  it('backfills bookings and cancellations by walking scheduled events', async () => {
    const runtime = fakeRuntime((url, query) => {
      if (url === '/scheduled_events') {
        // A query value is handed over unencoded; the piece's client encodes it.
        expect(query.user).toBe('https://api.calendly.com/users/U-1');
        return {
          status: 200,
          body: {
            collection: [
              EVENT,
              { ...EVENT, uri: 'https://api.calendly.com/scheduled_events/' },
              { ...EVENT, uri: 'https://api.calendly.com/scheduled_events/EV-1/invitees' },
              {
                ...EVENT,
                uri: 'https://api.calendly.com/scheduled_events/%2e%2e%2fusers',
                name: 'Bad',
              },
            ],
            pagination: { next_page_token: null },
          },
        };
      }
      if (url === '/scheduled_events/EV-1/invitees')
        return {
          status: 200,
          body: {
            collection: [
              {
                uri: 'https://api.calendly.com/scheduled_events/EV-1/invitees/INV-1',
                email: 'ada@example.com',
                name: 'Ada Lovelace',
                status: 'active',
                created_at: '2026-09-20T09:00:00Z',
                questions_and_answers: [{ question: 'Q', answer: 'SECRET-ANSWER' }],
              },
              {
                uri: 'https://api.calendly.com/scheduled_events/EV-1/invitees/INV-2',
                email: 'grace@example.com',
                name: 'Grace Hopper',
                status: 'canceled',
                created_at: '2026-09-18T09:00:00Z',
                cancellation: { created_at: '2026-09-19T09:00:00Z', reason: 'SECRET-REASON' },
              },
            ],
            pagination: { next_page_token: null },
          },
        };
      return undefined;
    });
    const connector = createPieceConnector(pieceMapping('piece:calendly'), runtime);
    const ctx = context(
      connector.configSchema.parse({
        user: 'https://api.calendly.com/users/U-1',
        organization: 'https://api.calendly.com/organizations/O-1',
      }),
    );
    const pages = [];
    let cursor = null;
    for (let i = 0; i < 20; i++) {
      const page = await connector.backfill(ctx, cursor);
      pages.push(page);
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    const activities = pages.flatMap((p) => p.activities);
    expect(activities.map((a) => `${a.externalId}@${a.occurredAt}`).sort()).toEqual([
      'EV-1:invitee:INV-1:event_registered@2026-09-20T09:00:00.000Z',
      'EV-1:invitee:INV-2:event_registered@2026-09-18T09:00:00.000Z',
      'EV-1:invitee:INV-2:event_registration_cancelled@2026-09-19T09:00:00.000Z',
    ]);
    expect(pages.flatMap((p) => p.events ?? []).map((e) => e.externalId)).toEqual(['EV-1']);
    expect(runtime.asked.map((a) => a.url).every((u) => u?.startsWith('/'))).toBe(true);
    expect(runtime.asked.some((a) => a.url?.includes('%'))).toBe(false);
    expect(pages.map(stored).join('')).not.toMatch(/SECRET-/);
  });

  it('refuses a user value that is not a Calendly user URI', () => {
    const connector = createPieceConnector(pieceMapping('piece:calendly'));
    expect(() =>
      connector.configSchema.parse({ user: 'https://evil.example/users/U-1' }),
    ).toThrow();
    expect(() =>
      connector.configSchema.parse({ user: 'https://api.calendly.com/users/U-1/../../x' }),
    ).toThrow();
  });
});
