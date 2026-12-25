import { countPendingEvents, eventPageTiers, positionAfter } from '../src/log.js';
import { seedDeliveryWorkspace } from './workspace.js';
/**
 * `outbound_events` and the publish path, against a real database.
 *
 * The three properties worth a container:
 *
 * 1. **Publishing is idempotent.** The same event id published twice is one
 *    call to Outpost and one `published_at`. That is the promise the whole
 *    retry schedule is built on, and the one a recorded client can actually
 *    check — Outpost's own dedupe cannot be observed from here.
 * 2. **`GET /v1/events` pages without repeating or skipping.** A polling
 *    subscriber that misses a row has no way to find out.
 * 3. **The table refuses what the grants say it refuses.** No DELETE, and the
 *    redactor may clear payloads and mark redaction, preserving delivery evidence.
 */

import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import {
  asAppRoleWithoutTenant,
  databaseUrl,
  expectDbError,
  freshDatabase,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  EVENT_INSERT_ROWS,
  type EventsClient,
  eventCounts,
  InvalidEventCursorError,
  listEvents,
  pendingEventIds,
  pendingEventsAcrossWorkspaces,
  publishEvent,
  publishRecordedEvents,
  type RecordEventInput,
  recordEvent,
  recordEvents,
  redactOutboundEvents,
  withEventActor,
} from '../src/index.js';

/** A client that records what it was asked to publish and can be made to fail. */
function recorder(options: { fail?: () => Error } = {}) {
  const published: { id: string; topic: string }[] = [];
  const unexpected = (): never => {
    throw new Error('Unexpected delivery service operation in event log test');
  };
  const client: EventsClient = {
    attemptMetrics: async () => ({ data: [], metadata: { truncated: false } }),
    lastDeliveredAt: async () => null,
    destinationTypes: unexpected,
    destination: unexpected,
    createDestination: unexpected,
    updateDestination: unexpected,
    deleteDestination: unexpected,
    setDestinationFence: async () => undefined,
    setDestinationEnabled: unexpected,
    attempts: unexpected,
    attempt: unexpected,
    retry: unexpected,
    rotateWebhookSecret: unexpected,
    ensureTenant: async () => {},
    publish: async (input) => {
      const failure = options.fail?.();
      if (failure !== undefined) throw failure;
      published.push({ id: input.id, topic: input.topic });
    },
    destinations: async () => [],
    portalUrl: async () => 'https://portal.test/x',
    health: async () => ({ ok: true }),
  };
  return { client, published };
}

const merged = (memberId: string, loser: string) => ({
  member_id: memberId,
  merged_member_ids: [loser],
  method: 'review',
});

const M1 = '018f0000-0000-7000-8000-000000000010';
const M2 = '018f0000-0000-7000-8000-000000000011';

it('rejects unusable log positions before binding them in either direction', () => {
  const position = (seq: string, at: string) =>
    Buffer.from(`p|${seq}|${at}|${M1}`).toString('base64url');
  const at = '2030-01-01T00:00:00.000900Z';
  expect(() => eventPageTiers({ after: position('9223372036854775807', at) })).not.toThrow();
  expect(positionAfter(position('1', at), position('1', '2030-01-01T00:00:00Z'))).toBe(true);
  expect(positionAfter(position('1', '2030-01-01T01:00:00.0009+01:00'), position('1', at))).toBe(
    false,
  );
  for (const cursor of [
    position('9223372036854775808', at),
    position('1', '0000-01-01T00:00:00.000900Z'),
    position('1', '2030-01-01T00:00:00.000900+22:00'),
  ]) {
    expect(() => eventPageTiers({ cursor })).toThrow(InvalidEventCursorError);
    expect(() => eventPageTiers({ after: cursor })).toThrow(InvalidEventCursorError);
  }
});

it('refuses impossible calendar dates and uses UTC for event log filters without a zone', () => {
  expect(() => eventPageTiers({ since: '2026-02-30T00:00:00Z' })).toThrow(ZodError);
  for (const since of ['2026-09-11T09:00:00.000123', '2026-09-11T10:00:00.000123+01:00']) {
    for (const tier of eventPageTiers({ since })) {
      expect(new PgDialect().sqlToQuery(tier(5)).params).toContain('2026-09-11T09:00:00.000123Z');
    }
  }
});

describe.skipIf(databaseUrl() === null)('outbound_events', () => {
  let t: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedDeliveryWorkspace(t);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('pages every event when timestamps differ only by microseconds', async () => {
    const workspace = await seedDeliveryWorkspace(t);
    const ids: string[] = [];
    // Recorded in one transaction, read in the next: a row takes its place in
    // the log when its transaction commits.
    await t.db.tenant(workspace, async (tx) => {
      for (const fraction of ['000900', '000800', '000100']) {
        const [event] = await tx
          .insert(schema.outboundEvents)
          .values({
            topic: 'member.merged',
            payload: merged(M1, M2),
            occurredAt: sql`${`2030-01-01T00:00:00.${fraction}Z`}::timestamptz`,
          })
          .returning({ id: schema.outboundEvents.id });
        if (!event) throw new Error('Missing test event');
        ids.push(event.id);
      }
    });
    await t.db.tenant(workspace, async (tx) => {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const result = await listEvents(tx, {
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...result.events.map((event) => event.id));
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      expect(seen).toEqual(ids);
      const since = '2030-01-01T01:00:00.000800+01:00';
      const after = await listEvents(tx, { since });
      expect(after.events.map((row) => [row.id, row.occurredAt])).toEqual([
        [ids[0], '2030-01-01T00:00:00.000900Z'],
      ]);
      expect((await pendingEventIds(tx, 10, since)).sort()).toEqual(ids.slice(0, 2).sort());
      expect(await countPendingEvents(tx, since)).toBe(2);
      const justBefore = '2030-01-01T00:00:00.0007999Z';
      expect((await listEvents(tx, { since: justBefore })).events.map((row) => row.id)).toEqual(
        ids.slice(0, 2),
      );
      expect(await countPendingEvents(tx, '2030-01-01T00:00:00.0008001Z')).toBe(1);
      for (const impossible of [
        Buffer.from(`p|1|2030-02-30T00:00:00.000900Z|${ids[0]}`).toString('base64url'),
        // A cursor from before commit order: refused rather than misread.
        Buffer.from(`2030-01-01T00:00:00.000900Z|${ids[0]}`).toString('base64url'),
      ])
        await expect(listEvents(tx, { cursor: impossible })).rejects.toBeInstanceOf(
          InvalidEventCursorError,
        );
    });
  });

  it('previews a named event only at or after the exact recovery cutoff', async () => {
    const occurredAt = '2026-02-01T00:00:00.064057Z';
    const { id } = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, { topic: 'member.merged', data: merged(M1, M2), occurredAt }),
    );
    const preview = (since: string) =>
      publishRecordedEvents((fn) => t.db.tenant(ws, fn), ws, null, {
        event_id: id,
        dry_run: true,
        since,
      });
    expect(await preview('2026-02-01T00:00:00.0640571Z')).toMatchObject({
      matched: 0,
      matchedTotal: 0,
    });
    expect(await preview('2026-02-01T01:00:00.06405700000+01:00')).toMatchObject({
      matched: 1,
      matchedTotal: 1,
    });
  });

  it('records an event with the envelope filled in', async () => {
    const recorded = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, { topic: 'member.merged', data: merged(M1, M2) }),
    );
    const page = await t.db.tenant(ws, (tx) => listEvents(tx, { topic: 'member.merged' }));
    const row = page.events.find((e) => e.id === recorded.id);
    expect(row).toBeDefined();
    // The envelope is filled in by `recordEvent`, not by the hook, so a hook
    // cannot claim a workspace other than the transaction it is running in.
    expect(row?.payload.workspace_id).toBe(ws);
    expect(row?.payload.event_id).toBe(recorded.id);
    expect(row?.payload.specversion).toBe('v1');
    expect(row?.status).toBe('pending');
  });

  it('refuses a payload that is not its topic’s shape, and writes nothing', async () => {
    const before = await t.db.tenant(ws, (tx) => eventCounts(tx));
    await expect(
      t.db.tenant(ws, (tx) => recordEvent(tx, { topic: 'member.merged', data: { nope: 1 } })),
    ).rejects.toThrow();
    const after = await t.db.tenant(ws, (tx) => eventCounts(tx));
    expect(after.total).toBe(before.total);
  });

  it.each(['single', 'batch'] as const)(
    'owns the envelope even when %s input supplies one',
    async (mode) => {
      const occurredAt = new Date('2026-01-01T12:00:00Z');
      const input = {
        topic: 'member.merged',
        occurredAt,
        data: {
          ...merged(M1, M2),
          workspace_id: M1,
          event_id: M2,
          occurred_at: '2020-01-01T00:00:00Z',
          specversion: 'forged',
        },
      };
      const recorded = await t.db.tenant(ws, async (tx) =>
        mode === 'single' ? recordEvent(tx, input) : (await recordEvents(tx, [input]))[0],
      );
      const row = await t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx.execute<{ payload: Record<string, unknown> }>(
              sql`select payload from outbound_events where id = ${recorded?.id}`,
            )
          ).rows[0],
      );
      expect(row?.payload).toMatchObject({
        workspace_id: ws,
        event_id: recorded?.id,
        occurred_at: occurredAt.toISOString(),
        specversion: 'v1',
      });
    },
  );

  it.each(['bad-id', '', `${M1}|extra`])(
    'rejects cursor identifier %j before querying PostgreSQL',
    async (id) => {
      const cursor = Buffer.from(`2026-01-01T00:00:00.000Z|${id}`).toString('base64url');
      await expect(t.db.tenant(ws, (tx) => listEvents(tx, { cursor }))).rejects.toBeInstanceOf(
        InvalidEventCursorError,
      );
    },
  );

  it.each([false, true])(
    'batch rows and publications match the VALUES writer (explicit actor: %s)',
    async (explicitActor) => {
      const input: RecordEventInput[] = [
        {
          topic: 'organisation.created',
          organisationPrivacy: 'applied',
          organisationSubjectMemberId: M1,
          occurredAt: '2026-01-01T00:00:00.123456Z',
          data: {
            organisation_id: M2,
            kind: 'email_domain',
            key: 'domain:example.test',
            domain: 'example.test',
            name: '雪 😀 "\\,{}',
          },
        },
        {
          topic: 'member.merged',
          data: merged(M1, M2),
          occurredAt: new Date('2026-01-01T00:00:00.123Z'),
        },
      ];
      const run = () =>
        t.db.tenant(ws, async (tx) => {
          const ids = [];
          for (const item of input) ids.push((await recordEvent(tx, item)).id);
          const batch = await recordEvents(tx, input);
          async function bytes(tx: TenantTx, eventIds: string[]) {
            return (
              await tx.execute<{ event: string; publication: string }>(sql`
          select ((to_jsonb(e) - 'id' - 'created_at' - 'commit_id') ||
            jsonb_build_object('payload', e.payload - 'event_id'))::text as event,
            (to_jsonb(p) - 'id' - 'created_at')::text as publication
          from outbound_events e join outbound_publications p on p.id = e.id
          where e.id = any(${sql.param(eventIds)}::uuid[]) order by e.topic`)
            ).rows;
          }
          const actual = await bytes(
            tx,
            batch.map((r) => r.id),
          );
          expect(actual).toHaveLength(2);
          expect(actual).toEqual(await bytes(tx, ids));
        });
      if (explicitActor)
        await withEventActor({ type: 'api', id: 'actor:雪', clientId: 'client:"\\' }, run);
      else await run();
    },
  );

  /**
   * The property the whole design rests on: the event and the change it
   * describes commit together. Here the "change" is a rollback, and what has to
   * be true is that the event went with it.
   */
  it('rolls back with the transaction that recorded it', async () => {
    const before = await t.db.tenant(ws, (tx) => eventCounts(tx));
    await expect(
      t.db.tenant(ws, async (tx) => {
        await recordEvent(tx, { topic: 'member.merged', data: merged(M1, M2) });
        throw new Error('the domain change failed');
      }),
    ).rejects.toThrow('the domain change failed');
    const after = await t.db.tenant(ws, (tx) => eventCounts(tx));
    expect(after.total).toBe(before.total);
  });

  it('splits a batch too large for one insert, rather than throwing out of the builder', async () => {
    /*
     * A hook that hands `evaluateSegmentsFor` two thousand members on a
     * workspace with fifty filter segments produces up to a hundred thousand
     * `segment.member_entered` rows. Drizzle builds a `values (…)` fragment per
     * row and merges them with a spread, so an unbounded insert would throw
     * `RangeError: Maximum call stack size exceeded` from the query builder
     * and roll back the ingest transaction.
     *
     * The batch is one round trip per `EVENT_INSERT_ROWS`, which is what
     * the statement count asserts: a batch is not silently a row-at-a-time loop
     * either.
     */
    const fresh = await freshDatabase();
    try {
      const w = await seedDeliveryWorkspace(fresh);
      const n = EVENT_INSERT_ROWS * 2 + 1;
      const inserts = await fresh.db.tenant(w, async (tx) => {
        let calls = 0;
        const spy = new Proxy(tx, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (prop === 'execute' && typeof value === 'function') {
              return (...args: unknown[]) => {
                const query = new PgDialect().sqlToQuery(args[0] as SQL);
                if (/^insert into outbound_events\s/.test(query.sql)) {
                  calls += 1;
                  expect(query.params).toHaveLength(8);
                  for (const values of query.params) {
                    expect(Array.isArray(values)).toBe(true);
                    expect((values as unknown[]).length).toBeLessThanOrEqual(EVENT_INSERT_ROWS);
                  }
                }
                return (value as (...a: unknown[]) => unknown).apply(target, args);
              };
            }
            return value;
          },
        }) as typeof tx;
        await recordEvents(
          spy,
          Array.from({ length: n }, () => ({ topic: 'member.merged', data: merged(M1, M2) })),
        );
        return calls;
      });
      expect(inserts).toBe(Math.ceil(n / EVENT_INSERT_ROWS));
      const counts = await fresh.db.tenant(w, (tx) => eventCounts(tx));
      expect(counts.total).toBe(n);
    } finally {
      await fresh.close();
    }
  });

  it('pages without repeating or skipping a row', async () => {
    const fresh = await freshDatabase();
    try {
      const w = await seedDeliveryWorkspace(fresh);
      await fresh.db.tenant(w, (tx) =>
        recordEvents(
          tx,
          Array.from({ length: 25 }, (_, i) => ({
            topic: 'member.merged',
            data: merged(M1, M2),
            // Distinct instants, so the cursor's tiebreak is exercised on the
            // ids rather than only on the timestamps.
            occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 5))),
          })),
        ),
      );
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const result = await fresh.db.tenant(w, (tx) =>
          listEvents(tx, { limit: 7, ...(cursor !== undefined ? { cursor } : {}) }),
        );
        seen.push(...result.events.map((e) => e.id));
        cursor = result.nextCursor;
        if (cursor === undefined) break;
      }
      expect(seen).toHaveLength(25);
      expect(new Set(seen).size).toBe(25);
    } finally {
      await fresh.close();
    }
  });

  it('filters by topic and by status', async () => {
    const fresh = await freshDatabase();
    try {
      const w = await seedDeliveryWorkspace(fresh);
      await fresh.db.tenant(w, async (tx) => {
        await recordEvent(tx, { topic: 'member.merged', data: merged(M1, M2) });
        await recordEvent(tx, {
          topic: 'member.redacted',
          data: { member_id: M1, identity_ids: [] },
        });
      });
      const byTopic = await fresh.db.tenant(w, (tx) =>
        listEvents(tx, { topic: 'member.redacted' }),
      );
      expect(byTopic.events.map((e) => e.topic)).toEqual(['member.redacted']);
      const pending = await fresh.db.tenant(w, (tx) => listEvents(tx, { status: 'pending' }));
      expect(pending.events).toHaveLength(2);
      const published = await fresh.db.tenant(w, (tx) => listEvents(tx, { status: 'published' }));
      expect(published.events).toHaveLength(0);
      // A `since` that is not an instant is the caller's to fix (USAGE), not a
      // RangeError out of the query builder (INTERNAL).
      await expect(
        fresh.db.tenant(w, (tx) => listEvents(tx, { since: 'yesterday' })),
      ).rejects.toBeInstanceOf(ZodError);
      const recent = await fresh.db.tenant(w, (tx) =>
        listEvents(tx, { since: '2000-01-01T00:00:00Z' }),
      );
      expect(recent.events).toHaveLength(2);
    } finally {
      await fresh.close();
    }
  });

  it('never lets a row be deleted', async () => {
    // AGENTS.md ground rule 2, and migration 0034's grants. This is a record of
    // what we told the outside world; the only destructive path stays
    // `redact_member()`.
    await expectDbError(
      t.db.tenant(ws, (tx) => tx.execute(sql`delete from outbound_events`)),
      /permission denied/i,
    );
  });

  it('is invisible from another workspace', async () => {
    const other = await seedDeliveryWorkspace(t);
    const page = await t.db.tenant(other, (tx) => listEvents(tx, {}));
    expect(page.events).toHaveLength(0);
  });

  it('is invisible with no workspace set at all', async () => {
    await asAppRoleWithoutTenant(t.pool, async (client) => {
      const { rows } = await client.query('select count(*)::int as n from outbound_events');
      expect((rows[0] as { n: number }).n).toBe(0);
    });
  });
});

describe.skipIf(databaseUrl() === null)('publishing', () => {
  let t: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedDeliveryWorkspace(t);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('publishes once, however many times it is asked', async () => {
    const { client, published } = recorder();
    const recorded = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, { topic: 'member.merged', data: merged(M1, M2) }),
    );
    const first = await publishEvent((fn) => t.db.tenant(ws, fn), ws, recorded.id, client);
    const second = await publishEvent((fn) => t.db.tenant(ws, fn), ws, recorded.id, client);
    expect(first.status).toBe('published');
    // The second call never reaches the network: the row already has a
    // `published_at`, and one indexed read is what a duplicate job costs.
    expect(second.status).toBe('already_published');
    expect(published.filter((p) => p.id === recorded.id)).toHaveLength(1);
  });

  it('erases any merge/split subject and sends only the redacted payload after enqueue', async () => {
    const events = await t.db.tenant(ws, async (tx) => [
      await recordEvent(tx, {
        topic: 'member.merged',
        data: { ...merged(M1, M2), profile: { name: 'Private' } },
      }),
      await recordEvent(tx, {
        topic: 'member.split',
        data: { member_id: M1, new_member_ids: [M2], identity_ids: [], asserted_not_same: false },
      }),
    ]);
    await t.db.redactor(ws, (tx) =>
      redactOutboundEvents(tx, [M2], [], new Date('2026-09-22T00:00:00Z')),
    );
    const page = await t.db.tenant(ws, (tx) => listEvents(tx));
    for (const event of events) {
      const stored = page.events.find((row) => row.id === event.id);
      expect(stored?.payload).toMatchObject({
        member_id: M1,
        redacted_at: '2026-09-22T00:00:00.000Z',
      });
      expect(stored?.payload).not.toHaveProperty('profile');
      const { client } = recorder();
      let sent: unknown;
      client.publish = async (input) => {
        sent = input.data;
      };
      expect((await publishEvent((fn) => t.db.tenant(ws, fn), ws, event.id, client)).status).toBe(
        'published',
      );
      expect(sent).toEqual(stored?.payload);
    }
  });

  it('erases historical identity references after a split without erasing unrelated events', async () => {
    const identity = crypto.randomUUID();
    const otherIdentity = crypto.randomUUID();
    const at = new Date('2026-09-22T00:00:00Z');
    const events = await t.db.tenant(ws, async (tx) => [
      await recordEvent(tx, {
        topic: 'identity.created',
        data: {
          member_id: M1,
          identity_id: identity,
          source: 'github',
          connection_id: crypto.randomUUID(),
          external_id: 'private-handle',
        },
      }),
      await recordEvent(tx, {
        topic: 'member.split',
        data: {
          member_id: M1,
          new_member_ids: [],
          identity_ids: [otherIdentity, identity],
          asserted_not_same: false,
        },
      }),
      // One at a time: a transaction is one client.
      ...(await (async () => {
        const recorded = [];
        for (const field of ['a_identity_id', 'b_identity_id'])
          recorded.push(
            await recordEvent(tx, {
              topic: 'review.item_created',
              data: {
                review_item_id: crypto.randomUUID(),
                a_identity_id: otherIdentity,
                b_identity_id: otherIdentity,
                [field]: identity,
                score: 0.8,
              },
            }),
          );
        return recorded;
      })()),
    ]);
    const unrelated = {
      topic: 'identity.created',
      data: {
        member_id: M1,
        identity_id: otherIdentity,
        source: 'github',
        connection_id: crypto.randomUUID(),
        external_id: 'keep',
      },
    };
    const kept = await t.db.tenant(ws, (tx) => recordEvent(tx, unrelated));
    const otherWs = await seedDeliveryWorkspace(t);
    const otherEvent = await t.db.tenant(otherWs, (tx) =>
      recordEvent(tx, {
        ...unrelated,
        data: { ...unrelated.data, identity_id: identity },
      }),
    );
    // The current member is M2; historical events still name M1 or no member at all.
    await t.db.redactor(ws, (tx) => redactOutboundEvents(tx, [M2], [identity], at));
    const page = await t.db.tenant(ws, (tx) => listEvents(tx, { limit: 100 }));
    for (const event of events) {
      const payload = page.events.find((row) => row.id === event.id)?.payload;
      expect(payload).toHaveProperty('redacted_at', at.toISOString());
      for (const field of [
        'identity_id',
        'identity_ids',
        'a_identity_id',
        'b_identity_id',
        'external_id',
        'score',
      ])
        expect(payload).not.toHaveProperty(field);
    }
    expect(page.events.find((row) => row.id === kept.id)?.payload).toHaveProperty(
      'external_id',
      'keep',
    );
    const otherPage = await t.db.tenant(otherWs, (tx) => listEvents(tx));
    expect(otherPage.events.find((row) => row.id === otherEvent.id)?.payload).not.toHaveProperty(
      'redacted_at',
    );
    await t.db.redactor(ws, (tx) =>
      redactOutboundEvents(tx, [], [], new Date('2026-09-23T00:00:00Z')),
    );
    const unchanged = await t.db.tenant(ws, (tx) => listEvents(tx, { limit: 100 }));
    expect(unchanged.events).toEqual(page.events);
  });

  it('keeps an erasure notice whole when a later erasure shares one of its accounts', async () => {
    // P's account `twin` sat on a live member Z; P was erased and announced,
    // then Z is erased before that notice was delivered or swept.
    const own = crypto.randomUUID();
    const twin = crypto.randomUUID();
    const notice = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: M1, identity_ids: [own, twin] },
      }),
    );
    await t.db.redactor(ws, (tx) =>
      redactOutboundEvents(tx, [M2], [twin], new Date('2026-09-24T00:00:00Z')),
    );
    const page = await t.db.tenant(ws, (tx) => listEvents(tx, { limit: 100 }));
    const stored = page.events.find((row) => row.id === notice.id)?.payload;
    expect(stored).toMatchObject({ member_id: M1, identity_ids: [own, twin] });
    expect(stored).not.toHaveProperty('redacted_at');
  });

  it('records the reason when Outpost refuses, and counts the attempt', async () => {
    const { client } = recorder({ fail: () => new Error('outpost said 500') });
    const recorded = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, { topic: 'member.merged', data: merged(M1, M2) }),
    );
    const outcome = await publishEvent((fn) => t.db.tenant(ws, fn), ws, recorded.id, client);
    expect(outcome.status).toBe('failed');
    const page = await t.db.tenant(ws, (tx) => listEvents(tx, { status: 'failed' }));
    const row = page.events.find((e) => e.id === recorded.id);
    expect(row?.attempts).toBe(1);
    expect(row?.lastError).toContain('500');
    // Still pending: a failure is not a publish, and the recovery path must
    // find it again.
    expect(await t.db.tenant(ws, (tx) => pendingEventIds(tx))).toContain(recorded.id);
  });

  it('says so rather than throwing for an id that is not in this workspace', async () => {
    const { client } = recorder();
    const outcome = await publishEvent(
      (fn) => t.db.tenant(ws, fn),
      ws,
      '018f0000-0000-7000-8000-0000000009ff',
      client,
    );
    expect(outcome.status).toBe('not_found');
  });

  it('answers not_found for an id that is not a uuid, rather than a database failure', async () => {
    // Reject a mistyped id before it reaches the uuid column: Postgres's
    // 22P02 would be reported as DATABASE on every surface.
    const { client, published } = recorder();
    const outcome = await publishEvent((fn) => t.db.tenant(ws, fn), ws, 'not-an-id', client);
    expect(outcome.status).toBe('not_found');
    const recovery = await publishRecordedEvents((fn) => t.db.tenant(ws, fn), ws, client, {
      event_id: 'not-an-id',
    });
    expect(recovery).toMatchObject({ matched: 0, published: 0, failed: 0 });
    expect(published).toEqual([]);
  });

  it('finds the earliest waiting occurrence across commit order, history and failed publications', async () => {
    const workspace = await seedDeliveryWorkspace(t);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
      t.db.tenant(workspace, fn);
    expect(await run(eventCounts)).toMatchObject({ oldestWaitingOccurredAt: null });
    const recent = await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: M1, sources: ['github'] },
        occurredAt: new Date('2026-10-01T00:00:00Z'),
      }),
    );
    const older = await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: M2, sources: ['github'] },
        occurredAt: new Date('2001-01-01T00:00:00Z'),
      }),
    );
    const { client } = recorder({ fail: () => new Error('Offline') });
    await publishEvent(run, workspace, older.id, client);
    expect(await run(eventCounts)).toMatchObject({
      oldestWaitingOccurredAt: '2001-01-01T00:00:00.000Z',
    });
    await publishEvent(run, workspace, recent.id, recorder().client);
    expect(await run(eventCounts)).toMatchObject({
      pending: 1,
      failed: 1,
      oldestWaitingOccurredAt: '2001-01-01T00:00:00.000Z',
    });
    await run((tx) =>
      tx.execute(
        sql`update outbound_publications set unpublished_at = now() where id = ${older.id}::uuid`,
      ),
    );
    expect(await run(eventCounts)).toMatchObject({
      pending: 0,
      unpublished: 1,
      oldestWaitingOccurredAt: '2001-01-01T00:00:00.000Z',
    });
    expect(
      await publishEvent(run, workspace, older.id, recorder().client, { since: older.occurredAt }),
    ).toEqual({ status: 'published' });
    expect(await run(eventCounts)).toMatchObject({ oldestWaitingOccurredAt: null });
  });

  it('counts what is pending and how old the oldest is', async () => {
    const counts = await t.db.tenant(ws, (tx) => eventCounts(tx));
    expect(counts.total).toBeGreaterThan(0);
    expect(counts.pending).toBeGreaterThan(0);
    expect(counts.failed).toBeGreaterThan(0);
    expect(counts.oldestPendingSeconds).not.toBeNull();
  });
});

/**
 * `events.sweep`'s read: the one that finds the workspaces, from outside all of
 * them (migration 0037).
 *
 * The negative assertion is the interesting one. This role exists so that
 * something can notice a backlog without naming a tenant, which is a genuine
 * hole in ADR 0004's wall — so what it can see through the hole is the whole
 * argument, and the grant, not the query, is what keeps it to four columns.
 */
describe.skipIf(databaseUrl() === null)('the sweeper role', () => {
  let t: TestDatabase;
  let a: string;
  let b: string;

  beforeAll(async () => {
    t = await freshDatabase();
    a = await seedDeliveryWorkspace(t);
    b = await seedDeliveryWorkspace(t);
    await t.db.tenant(a, (tx) => recordEvent(tx, { topic: 'member.merged', data: merged(M1, M2) }));
    await t.db.tenant(b, (tx) => recordEvent(tx, { topic: 'member.merged', data: merged(M2, M1) }));
  });
  afterAll(async () => {
    await t?.close();
  });

  it('sees pending events in every workspace at once', async () => {
    const rows = await t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx, 100));
    expect(new Set(rows.map((r) => r.workspaceId))).toEqual(new Set([a, b]));
    expect(rows).toHaveLength(2);
  });

  it('stops seeing an event once it has been published', async () => {
    const before = await t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx, 100));
    const one = before.find((r) => r.workspaceId === a) as { workspaceId: string; eventId: string };
    const { client } = recorder();
    await publishEvent((fn) => t.db.tenant(a, fn), a, one.eventId, client);
    const after = await t.db.eventSweep((tx) => pendingEventsAcrossWorkspaces(tx, 100));
    expect(after.map((r) => r.eventId)).not.toContain(one.eventId);
  });

  it('cannot read the payload, which is where a person would be', async () => {
    await expectDbError(
      t.db.eventSweep((tx) => tx.execute(sql`select payload from outbound_events limit 1`)),
      /permission denied/i,
    );
  });

  it('cannot write, and cannot reach any other table', async () => {
    await expectDbError(
      t.db.eventSweep((tx) => tx.execute(sql`select id from members limit 1`)),
      /permission denied/i,
    );
    await expectDbError(
      t.db.eventSweep((tx) =>
        tx.execute(sql`update outbound_publications set published_at = now() where true`),
      ),
      /permission denied/i,
    );
  });
});
