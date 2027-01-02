/** Analytics keeps the sink's existing ordering, erasure and billing contracts. */
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Connector } from '@ocmgr/core';
import { countUsageDay, MIGRATIONS_FOLDER, schema } from '@ocmgr/db';
import { setEventsIncludePersonalData } from '@ocmgr/events';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { amplitudeConnector } from '../../connectors/registry/src/amplitude.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { addIdentityFragments } from '../src/fragments.js';
import { createTag, deleteTag, tagMember, untagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { saveOutcome, saveOutcomeInput } from '../src/outcomes.js';
import { redactMember } from '../src/redact.js';
import {
  deterministicId,
  localErasureHold,
  SINK_DELIVERY_LOCK_CLASS,
} from '../src/sinks/shared.js';
import {
  backfillSink,
  backfillSinkPage,
  closeHeldSinkErasure,
  createSink,
  deleteSink,
  deliverSink,
  enqueueSinkDeliveries,
  listSinkDeliveries,
  previewSinkBackfill,
  pruneSinkReceipts,
  recoverSinkDeliveries,
  retrySinkDelivery,
  type SinkRuntime,
  sendToSink,
  sinkCounts,
  sweepSinkEvents,
  sweepSinkEventsPage,
  sweepTestEntries,
  updateSink,
  verifySink,
} from '../src/sinks.js';
import { splitMemberIdentity, unmergeLink } from '../src/unmerge.js';

const connectorFor = () => amplitudeConnector as unknown as Connector;
describe.skipIf(databaseUrl() === null)('Amplitude analytics sinks', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `analytics:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(config: Record<string, unknown> = { user_key: 'member_id' }) {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'amplitude',
          config: { connector: 'amplitude', region: 'eu' },
          credentials: { apiKey: 'test-api-key', secretKey: 'test-secret-key' },
        },
        connectorFor(),
      ),
    );
    const sink = await t.db.tenant(ws, async (tx) => {
      const sink = await createSink(tx, {
        name: 'Community analytics',
        mapping: 'amplitude',
        connectionId: connection.id,
        config,
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      return updateSink(tx, sink.id, { enabled: true });
    });
    const person = await member(ws, connection.id);
    const calls: { path: string; body: Record<string, unknown> }[] = [];
    const runtime: SinkRuntime = {
      connectorFor,
      amplitudeFetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        const body =
          path === '/identify' || path === '/groupidentify'
            ? {
                identification: JSON.parse(
                  new URLSearchParams(String(init?.body)).get('identification') ?? '[]',
                ),
              }
            : (JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        calls.push({ path, body });
        return Response.json(
          path.includes('/deletions/')
            ? { day: '2026-12-01', status: 'staging', amplitude_ids: [123] }
            : { code: 200 },
        );
      },
    };
    return { ws, connection, sink, ...person, calls, runtime };
  }
  async function member(ws: string, connectionId: string) {
    return t.db.tenant(ws, async (tx) => {
      const memberId = randomUUID();
      const identityId = randomUUID();
      await tx.insert(schema.members).values({ id: memberId });
      await tx.insert(schema.memberProfiles).values({ memberId, attrs: { name: 'Ada' } });
      await tx.insert(schema.identities).values({
        id: identityId,
        connectionId,
        memberId,
        sourceKind: 'github',
        externalId: identityId,
      });
      return { memberId, identityId };
    });
  }
  async function activity(f: Awaited<ReturnType<typeof fixture>>, date = '2020-01-01T00:00:00Z') {
    const id = randomUUID();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.activityEvents).values({
        id,
        connectionId: f.connection.id,
        identityId: f.identityId,
        externalId: id,
        type: 'issue',
        occurredAt: new Date(date),
        ref: 'acme/project#1',
        payload: { repo: 'acme/project', title: 'not sent', text: 'never sent' },
      }),
    );
    return id;
  }
  async function enqueue(
    f: Awaited<ReturnType<typeof fixture>>,
    topic: string,
    extra: Record<string, unknown> = {},
  ) {
    return t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic,
        payload: { member_id: f.memberId, ...extra },
      }),
    );
  }
  async function identify(f: Awaited<ReturnType<typeof fixture>>) {
    const rows = await enqueue(f, 'member.created');
    expect(rows).toHaveLength(1);
    expect(await deliverSink(t.db, f.ws, rows[0]?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'sent',
    });
  }

  async function movingActivity() {
    const f = await fixture();
    const id = await activity(f);
    const other = await member(f.ws, f.connection.id);
    // Deterministically make the other member the merge survivor.
    await activity({ ...f, ...other }, '2020-01-02T00:00:00Z');
    await activity({ ...f, ...other }, '2020-01-03T00:00:00Z');
    const rows = await enqueue(f, 'activity.created', { activity_id: id });
    const event = rows.find((row) => row.activityId === id);
    if (!event) throw new Error('Missing activity delivery');
    return { f, id, other, rows, event };
  }

  async function sendRetargeted(
    f: Awaited<ReturnType<typeof fixture>>,
    deliveryId: string,
    activityId: string,
    ownerId: string,
  ) {
    expect(await deliverSink(t.db, f.ws, deliveryId, f.runtime)).toMatchObject({
      status: 'retry_after',
    });
    // Reversed delivery order cannot claim/reserve the event before identify.
    expect(await deliverSink(t.db, f.ws, deliveryId, f.runtime)).toMatchObject({
      status: 'retry_after',
    });
    expect(f.calls).toEqual([]);
    const stored = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).orderBy(schema.sinkDeliveries.sequence),
    );
    const event = stored.find((row) => row.id === deliveryId);
    const identify = stored.find(
      (row) => row.memberId === ownerId && !row.activityId && row.status === 'pending',
    );
    expect(event).toMatchObject({
      memberId: ownerId,
      activityId,
      eventId: deterministicId('analytics-activity', f.sink.id, activityId),
      attempts: 0,
      farId: null,
      status: 'pending',
    });
    if (!identify || !event) throw new Error('Missing retargeted delivery pair');
    expect(identify.sequence).toBeLessThan(event.sequence);
    expect(identify.usageBackfill).toBe(event.usageBackfill);
    const recovered = await t.db.tenant(f.ws, (tx) =>
      recoverSinkDeliveries(tx, 200, new Date('2100-01-01')),
    );
    expect(recovered.map((row) => row.id)).toContain(identify.id);
    expect(await deliverSink(t.db, f.ws, identify.id, f.runtime)).toMatchObject({ status: 'sent' });
    expect(await deliverSink(t.db, f.ws, deliveryId, f.runtime)).toMatchObject({ status: 'sent' });
    expect(await deliverSink(t.db, f.ws, deliveryId, f.runtime)).toMatchObject({ status: 'noop' });
    expect(f.calls.map((call) => call.path)).toEqual([
      '/identify',
      event.usageBackfill ? '/batch' : '/2/httpapi',
    ]);
    expect(f.calls[1]?.body.events).toMatchObject([
      {
        user_id: ownerId,
        insert_id: event.eventId,
        event_properties: { ocmgr_member_id: ownerId, ocmgr_activity_id: activityId },
      },
    ]);
    expect(await enqueue(f, 'activity.created', { activity_id: activityId })).toEqual([]);
  }

  it('receipts during an uncommitted manual merge, then sends once under the survivor', async () => {
    const f = await fixture();
    const id = await activity(f);
    const other = await member(f.ws, f.connection.id);
    await activity({ ...f, ...other }, '2020-01-02T00:00:00Z');
    await activity({ ...f, ...other }, '2020-01-03T00:00:00Z');
    const eventId = randomUUID();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.outboundEvents).values({
        id: eventId,
        topic: 'activity.created',
        payload: { member_id: f.memberId, activity_id: id },
      }),
    );
    const page = await t.db.tenant(f.ws, async (writer) => {
      const merged = await mergeMembers(writer, {
        memberId: other.memberId,
        otherMemberId: f.memberId,
      });
      expect(merged.memberId).toBe(other.memberId);
      // The real graph writer remains uncommitted throughout the sweep. Its
      // NO KEY UPDATE member locks are compatible with the sweep prelock;
      // the page must succeed, not wait for commit or raise 55P03.
      const page = await t.db.tenant(f.ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout = '2s'`);
        return sweepSinkEventsPage(tx, { sinkIds: [f.sink.id] });
      });
      expect(page.created.find((row) => row.activityId === id)).toMatchObject({
        memberId: f.memberId,
      });
      expect(await writer.select().from(schema.sinkEventReceipts)).toEqual([
        expect.objectContaining({ eventId, sinkId: f.sink.id }),
      ]);
      return page;
    });
    const event = page.created.find((row) => row.activityId === id);
    if (!event) throw new Error('Missing activity delivery');
    // The stale identify may already have been skipped by another job.
    for (const row of page.created.filter((row) => !row.activityId))
      await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
    await sendRetargeted(f, event.deliveryId, id, other.memberId);
    expect(
      (
        await t.db.tenant(f.ws, (tx) => sweepSinkEventsPage(tx, { sinkIds: [f.sink.id] }))
      ).created.filter((row) => row.activityId === id),
    ).toEqual([]);
    const copies = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.activityId, id)),
    );
    expect(copies).toHaveLength(1);
  });

  it('retries without waiting when the new owner has another delivery claimant', async () => {
    const { f, other, event, id } = await movingActivity();
    await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, { memberId: other.memberId, otherMemberId: f.memberId }),
    );
    const bounded: typeof t.db = {
      ...t.db,
      tenant: (workspaceId, fn) =>
        t.db.tenant(workspaceId, async (tx) => {
          await tx.execute(sql`set local statement_timeout = '2s'`);
          return fn(tx);
        }),
    };
    await t.db.tenant(f.ws, async (holder) => {
      await holder.execute(sql`select pg_catalog.pg_advisory_xact_lock(
        ${SINK_DELIVERY_LOCK_CLASS},
        pg_catalog.hashtext(${`${f.ws}:${f.sink.id}:${other.memberId}`}))`);
      expect(await deliverSink(bounded, f.ws, event.deliveryId, f.runtime)).toMatchObject({
        status: 'retry_after',
      });
      const [stored] = await holder
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, event.deliveryId));
      expect(stored).toMatchObject({ memberId: f.memberId, attempts: 0, farId: null });
    });
    await sendRetargeted(f, event.deliveryId, id, other.memberId);
  });

  it('keeps a retargeted backfill event behind its backfill identify', async () => {
    const { f, other, event, id } = await movingActivity();
    await t.db.tenant(f.ws, async (tx) => {
      await tx
        .update(schema.sinkDeliveries)
        .set({ usageBackfill: true })
        .where(eq(schema.sinkDeliveries.id, event.deliveryId));
      await mergeMembers(tx, { memberId: other.memberId, otherMemberId: f.memberId });
    });
    await sendRetargeted(f, event.deliveryId, id, other.memberId);
  });

  it('does not send an activity or identify for an erased survivor', async () => {
    const { f, id, other, rows } = await movingActivity();
    await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, { memberId: other.memberId, otherMemberId: f.memberId }),
    );
    await redactMember(t.db, f.ws, { memberId: other.memberId, reason: 'erased survivor' });
    for (const row of rows) await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
    expect(f.calls).toEqual([]);
    const stored = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(stored.find((row) => row.activityId === id)).toMatchObject({ status: 'skipped' });
    expect(stored.filter((row) => row.memberId === other.memberId)).toEqual([]);
  });

  it.each(['attempted', 'reserved', 'possible copy', 'leased'] as const)(
    'does not retarget a %s activity delivery',
    async (state) => {
      const { f, other, rows, event } = await movingActivity();
      await t.db.tenant(f.ws, async (tx) => {
        if (state === 'possible copy') {
          await tx.insert(schema.auditEvents).values({
            action: 'sink.delivery_interrupted',
            actorType: 'system',
            subjects: { deliveryId: event.deliveryId },
          });
        } else {
          await tx
            .update(schema.sinkDeliveries)
            .set(
              state === 'attempted'
                ? { attempts: 1 }
                : state === 'reserved'
                  ? { farId: 'reserved-old-id' }
                  : { leasedUntil: new Date('2100-01-01') },
            )
            .where(eq(schema.sinkDeliveries.id, event.deliveryId));
        }
        await mergeMembers(tx, { memberId: other.memberId, otherMemberId: f.memberId });
      });
      // Drain the stale identify first so it cannot hide the event's guards.
      for (const row of rows.filter((row) => !row.activityId))
        await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
      const before = await t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.id, event.deliveryId)),
      );
      await deliverSink(t.db, f.ws, event.deliveryId, f.runtime);
      const after = await t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.id, event.deliveryId)),
      );
      expect(after[0]).toMatchObject({
        memberId: f.memberId,
        eventId: before[0]?.eventId,
        sequence: before[0]?.sequence,
        farId: before[0]?.farId,
        attempts: before[0]?.attempts,
      });
      expect(f.calls).toEqual([]);
    },
  );

  it('sends a queued activity under the new holder though the old one was already a user', async () => {
    const f = await fixture();
    await identify(f);
    const other = await member(f.ws, f.connection.id);
    await activity({ ...f, ...other }, '2020-01-02T00:00:00Z');
    await activity({ ...f, ...other }, '2020-01-03T00:00:00Z');
    const id = await activity(f);
    const rows = await enqueue(f, 'activity.created', { activity_id: id });
    const event = rows.find((row) => row.activityId === id);
    if (!event) throw new Error('Missing activity delivery');
    f.calls.length = 0;
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, { memberId: other.memberId, otherMemberId: f.memberId }),
    );
    expect(merged.memberId).toBe(other.memberId);
    await sendRetargeted(f, event.deliveryId, id, other.memberId);
  });

  it('retargets an untouched activity after a real split to a new member', async () => {
    const f = await fixture();
    const id = await activity(f);
    const other = await member(f.ws, f.connection.id);
    await activity({ ...f, ...other }, '2020-01-02T00:00:00Z');
    await activity({ ...f, ...other }, '2020-01-03T00:00:00Z');
    await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, { memberId: other.memberId, otherMemberId: f.memberId }),
    );
    const rows = await enqueue(f, 'activity.created', { activity_id: id });
    const event = rows.find((row) => row.activityId === id);
    expect(event?.memberId).toBe(other.memberId);
    const split = await t.db.tenant(f.ws, (tx) =>
      splitMemberIdentity(tx, f.identityId, {
        by: { type: 'user' },
        allowPinned: true,
        reason: 'different people',
      }),
    );
    expect(split.toMemberId).not.toBe(other.memberId);
    if (!event) throw new Error('Missing split activity');
    await sendRetargeted(f, event.deliveryId, id, split.toMemberId);
  });

  it.each(['team', 'bot'] as const)('does not retarget to a %s survivor', async (excluded) => {
    const { f, other, event, rows } = await movingActivity();
    await t.db.tenant(f.ws, async (tx) => {
      await mergeMembers(tx, { memberId: other.memberId, otherMemberId: f.memberId });
      if (excluded === 'team') {
        const tag = await createTag(tx, { name: 'team' });
        await tagMember(tx, { memberId: other.memberId, tag: tag.id });
      } else {
        await tx.insert(schema.nonPersonAccounts).values(
          [f.identityId, other.identityId].map((externalId) => ({
            connectionId: f.connection.id,
            externalId,
            evidence: 'bot' as const,
            evidenceAt: new Date(),
            classifiedAt: new Date(),
          })),
        );
      }
    });
    for (const row of rows) await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
    expect(f.calls).toEqual([]);
    const stored = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, event.deliveryId)),
    );
    expect(stored[0]).toMatchObject({ memberId: f.memberId, status: 'skipped' });
  });

  it('matches backfill eligibility for staff, missing analytics keys and member ID fallback', async () => {
    const f = await fixture();
    const staff = await member(f.ws, f.connection.id);
    const actor = { type: 'user' as const, id: 'tester' };
    const input = {
      sink: f.sink.id,
      member_ids: [staff.memberId, f.memberId.toUpperCase(), f.memberId],
    };
    await t.db.tenant(f.ws, async (tx) => {
      await tagMember(tx, { memberId: staff.memberId, tag: 'team', actor });
      await setEventsIncludePersonalData(tx, true);
      for (const missing_key of ['skip', 'member_id']) {
        await tx
          .update(schema.sinks)
          .set({ config: { user_key: 'verified_email', missing_key } })
          .where(eq(schema.sinks.id, f.sink.id));
        const expected = missing_key === 'skip' ? [] : [f.memberId];
        expect((await previewSinkBackfill(tx, f.sink.id)).users).toBe(expected.length);
        const dry = await sendToSink(tx, { ...input, dry_run: true }, actor);
        expect(dry.plan?.ids).toEqual(expected);
        expect(dry.skipped[0]?.reason).toContain('community');
        if (missing_key === 'skip') expect(dry.skipped[1]?.reason).toContain('destination ID');
        expect(dry.skipped.map((r) => r.id)).toEqual(
          missing_key === 'skip'
            ? [staff.memberId, f.memberId, f.memberId]
            : [staff.memberId, f.memberId],
        );
        expect(await tx.select().from(schema.sinkDeliveries)).toHaveLength(0);
        const send = await sendToSink(tx, { ...input, confirm: true }, actor);
        expect(send.queued).toBe(expected.length);
        expect(send.skipped).toEqual(dry.skipped);
      }
      expect(
        await tx.select({ id: schema.sinkDeliveries.memberId }).from(schema.sinkDeliveries),
      ).toEqual([{ id: f.memberId }]);
    });
  });

  it('keeps previously assigned analytics IDs when a verified email is now missing', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await tx
        .update(schema.sinks)
        .set({ config: { user_key: 'verified_email' } })
        .where(eq(schema.sinks.id, f.sink.id));
      await tx.insert(schema.sinkDeliveries).values({
        sinkId: f.sink.id,
        memberId: f.memberId,
        eventId: randomUUID(),
        subjectKind: 'member',
        action: 'upsert',
        status: 'sent',
        sentAt: new Date(),
        farId: 'retained@example.com',
      });
      const dry = await sendToSink(
        tx,
        { sink: f.sink.id, member_ids: [f.memberId], dry_run: true },
        { type: 'user', id: 'tester' },
      );
      expect(dry.plan?.ids).toEqual([f.memberId]);
      expect(JSON.stringify(dry)).not.toContain('retained@example.com');
    });
  });

  it('refuses email keys and titles without the personal-data switch on create/update/enable', async () => {
    const f = await fixture();
    await expect(
      t.db.tenant(f.ws, (tx) =>
        createSink(tx, { name: 'Email', mapping: 'amplitude', connectionId: f.connection.id }),
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(
      t.db.tenant(f.ws, (tx) =>
        updateSink(tx, f.sink.id, { config: { user_key: 'verified_email' } }),
      ),
    ).rejects.toThrow('events_include_personal_data');
    await expect(
      t.db.tenant(f.ws, (tx) =>
        updateSink(tx, f.sink.id, { config: { user_key: 'member_id', include_titles: true } }),
      ),
    ).rejects.toThrow('events_include_personal_data');
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await updateSink(tx, f.sink.id, { enabled: false, config: { user_key: 'verified_email' } });
      await setEventsIncludePersonalData(tx, false);
    });
    await expect(
      t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: true })),
    ).rejects.toThrow('events_include_personal_data');
    await expect(t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).rejects.toThrow(
      'events_include_personal_data',
    );
  });

  it('keeps a pre-format sink on classic events through a settings replacement until opted in', async () => {
    const f = await fixture();
    expect(f.sink.config.event_format).toBe('descriptive');
    const config = { user_key: 'member_id' };
    await t.db.tenant(f.ws, async (tx) => {
      await tx.update(schema.sinks).set({ config }).where(eq(schema.sinks.id, f.sink.id));
      const edited = await updateSink(tx, f.sink.id, { config });
      expect(edited.config.event_format).toBe('classic');
    });
    async function sendActivity() {
      const id = await activity(f);
      for (const row of await enqueue(f, 'activity.created', { activity_id: id }))
        await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
      return f.calls.at(-1)?.body.events;
    }
    expect(await sendActivity()).toMatchObject([
      {
        event_type: 'Community: Issue',
        event_properties: {
          source: 'github',
          tags: [],
          ref: 'acme/project#1',
          container: 'acme/project',
        },
      },
    ]);
    await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, {
        config: { ...config, event_format: 'descriptive' },
      }),
    );
    expect(await sendActivity()).toMatchObject([{ event_type: 'Community: Issue Opened' }]);
  });

  it('keeps the queued format across changes while rechecking title permissions', async () => {
    const f = await fixture();
    await identify(f);
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await updateSink(tx, f.sink.id, {
        config: { user_key: 'member_id', include_titles: true, segment_events: true },
      });
    });
    const activityRows = await enqueue(f, 'activity.created', { activity_id: await activity(f) });
    const transition = await enqueue(f, 'segment.member_entered', { segment_id: randomUUID() });
    await t.db.tenant(f.ws, async (tx) => {
      await updateSink(tx, f.sink.id, {
        config: { user_key: 'member_id', event_format: 'classic', segment_events: true },
      });
      await setEventsIncludePersonalData(tx, false);
    });
    for (const row of [...activityRows, ...transition])
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    expect(f.calls.flatMap((call) => call.body.events ?? [])).toMatchObject([
      { event_type: 'Community: Issue Opened' },
      { event_type: 'Community: Segment Entered' },
    ]);
    expect(JSON.stringify(f.calls)).not.toContain('not sent');
  });

  it('sweeps activity.created into identify then one idempotent event, and fences reversed delivery order', async () => {
    const f = await fixture();
    const id = await activity(f);
    await t.db.tenant(f.ws, async (tx) => {
      const kept = randomUUID(),
        removed = randomUUID(),
        deleted = randomUUID();
      await tx.insert(schema.tags).values([
        { id: kept, name: 'keep' },
        { id: removed, name: 'removed' },
        { id: deleted, name: 'deleted', deletedAt: new Date() },
      ]);
      await tx.insert(schema.activityTags).values([
        { activityEventId: id, tagId: kept },
        { activityEventId: id, tagId: removed, removedAt: new Date() },
        { activityEventId: id, tagId: deleted },
      ]);
    });
    await t.db.tenant(f.ws, (tx) =>
      tx
        .insert(schema.outboundEvents)
        .values({ topic: 'activity.created', payload: { member_id: f.memberId, activity_id: id } }),
    );
    const rows = await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    expect(rows).toHaveLength(2);
    expect(await deliverSink(t.db, f.ws, rows[1]?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'retry_after',
    });
    expect(f.calls).toEqual([]);
    for (const row of rows)
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    expect(f.calls.map((c) => c.path)).toEqual(['/identify', '/2/httpapi']);
    expect(f.calls[1]?.body.events).toMatchObject([
      {
        user_id: f.memberId,
        time: Date.parse('2020-01-01T00:00:00Z'),
        event_type: 'Community: Issue Opened',
      },
    ]);
    expect(JSON.stringify(f.calls)).not.toContain('never sent');
    expect(await enqueue(f, 'activity.created', { activity_id: id })).toEqual([]);
    expect(f.calls[1]?.body.events).toMatchObject([
      {
        event_properties: {
          'Community Source': 'GitHub',
          'Community Repository': 'acme/project',
          'Community Activity Tags': ['keep'],
          'Community Activity Category': 'Development',
        },
      },
    ]);
    const nextActivity = await activity(f);
    const next = await enqueue(f, 'activity.created', { activity_id: nextActivity });
    expect(next).toHaveLength(1);
    expect(await deliverSink(t.db, f.ws, next[0]?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'sent',
    });
    expect(f.calls.map((c) => c.path)).toEqual(['/identify', '/2/httpapi', '/2/httpapi']);

    const stored = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(stored.every((d) => d.usageBackfill === false)).toBe(true);
  });

  it('excludes team and classified bots from identifies, events and preview', async () => {
    const f = await fixture();
    await activity(f);
    await t.db.tenant(f.ws, async (tx) => {
      const tag = await createTag(tx, { name: 'team' });
      await tagMember(tx, { memberId: f.memberId, tag: tag.id });
    });
    expect(await t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).toEqual({
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      users: 0,
      events: 0,
      groups: 0,
    });
    for (const row of await enqueue(f, 'member.updated'))
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'skipped',
      });
    const bot = await fixture();
    await activity(bot);
    await t.db.tenant(bot.ws, (tx) =>
      tx.insert(schema.nonPersonAccounts).values({
        connectionId: bot.connection.id,
        externalId: bot.identityId,
        evidence: 'bot',
        evidenceAt: new Date(),
        classifiedAt: new Date(),
      }),
    );
    expect(await t.db.tenant(bot.ws, (tx) => previewSinkBackfill(tx, bot.sink.id))).toEqual({
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      users: 0,
      events: 0,
      groups: 0,
    });
    for (const row of await enqueue(bot, 'member.updated'))
      expect(await deliverSink(t.db, bot.ws, row.deliveryId, bot.runtime)).toMatchObject({
        status: 'skipped',
      });
    expect([...f.calls, ...bot.calls]).toEqual([]);
  });

  it('withholds email in a custom product ID before reservation and after the first send', async () => {
    const f = await fixture({ user_key: 'custom_field:product_id' });
    const fieldId = randomUUID();
    const email = 'fixture@example.test';
    await t.db.tenant(f.ws, async (tx) => {
      await tx
        .insert(schema.customFields)
        .values({ id: fieldId, key: 'product_id', name: 'Product ID' });
      await tx
        .insert(schema.memberCustomValues)
        .values({ memberId: f.memberId, fieldId, value: email });
    });
    const suppressed = async () => {
      expect(await t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).toMatchObject({
        users: 0,
      });
      const [row] = await enqueue(f, 'member.updated');
      if (!row) throw new Error('Expected an identify delivery');
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'skipped',
      });
      const [delivery] = await t.db.tenant(f.ws, (tx) =>
        tx
          .select({ farId: schema.sinkDeliveries.farId })
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.id, row.deliveryId)),
      );
      expect(delivery?.farId).toBeNull();
    };
    await suppressed();
    expect(f.calls).toHaveLength(0);
    await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, true));
    await identify(f);
    expect(f.calls[0]?.body.identification).toMatchObject([{ user_id: email }]);
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, false);
      await updateSink(tx, f.sink.id, { config: { user_key: 'member_id' } });
    });
    await suppressed();
    expect(f.calls).toHaveLength(1);
  });

  it('uses only a verified primary email and keeps it after the primary address changes', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await updateSink(tx, f.sink.id, { config: { user_key: 'verified_email' } });
      await tx
        .update(schema.memberProfiles)
        .set({ attrs: { email: 'Ada@Example.com' } })
        .where(eq(schema.memberProfiles.memberId, f.memberId));
    });
    for (const row of await enqueue(f, 'member.updated'))
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'skipped',
      });
    await t.db.tenant(f.ws, async (tx) => {
      const [run] = await tx
        .insert(schema.ingestRuns)
        .values({ connectionId: f.connection.id, kind: 'poll' })
        .returning();
      await tx.insert(schema.observations).values({
        identityId: f.identityId,
        ingestRunId: run?.id as string,
        field: 'email',
        value: 'Ada@Example.com',
        valueNorm: 'ada@example.com',
        verified: true,
        observedAt: new Date(),
      });
    });
    await identify(f);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({ attrs: { email: 'different@example.com' } })
        .where(eq(schema.memberProfiles.memberId, f.memberId)),
    );
    for (const row of await enqueue(f, 'member.updated'))
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
        farId: 'ada@example.com',
      });
    expect(f.calls.at(-1)?.body.identification).toMatchObject([
      { user_id: 'ada@example.com', user_properties: { $set: { ocmgr_member_id: f.memberId } } },
    ]);
  });

  it('retains the first user ID when key configuration changes and marks only the merge loser', async () => {
    const f = await fixture();
    await identify(f);
    await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, { config: { user_key: 'custom_field:absent' } }),
    );
    for (const row of await enqueue(f, 'member.updated'))
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
        farId: f.memberId,
      });
    const survivor = await member(f.ws, f.connection.id);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.members)
        .set({ status: 'tombstone', mergedInto: survivor.memberId })
        .where(eq(schema.members.id, f.memberId)),
    );
    const merges = await enqueue(f, 'member.merged', {
      member_id: survivor.memberId,
      merged_member_ids: [f.memberId],
    });
    for (const row of merges)
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    expect(f.calls.at(-1)?.body.identification).toMatchObject([
      { user_id: f.memberId, user_properties: { $set: { ocmgr_merged_into: survivor.memberId } } },
    ]);
  });

  it('skips a queued analytics merge after its survivor is erased', async () => {
    const f = await fixture();
    await identify(f);
    const survivor = await member(f.ws, f.connection.id);
    await activity({ ...f, ...survivor });
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, { memberId: f.memberId, otherMemberId: survivor.memberId }),
    );
    expect(merged.memberId).toBe(survivor.memberId);
    const [row] = await enqueue(f, 'member.merged', {
      member_id: survivor.memberId,
      merged_member_ids: [f.memberId],
    });
    expect(row?.memberId).toBe(f.memberId);
    await redactMember(t.db, f.ws, { memberId: survivor.memberId, reason: 'erased after merge' });
    expect(await deliverSink(t.db, f.ws, row?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'skipped',
    });
    expect(f.calls).toHaveLength(1);
  });

  it('keeps a due erasure on the held list when admission expires before send', async () => {
    const f = await fixture();
    await identify(f);
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
    const [row] = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    const id = row?.deliveryId as string;
    const lastError = localErasureHold('Restore the mapping.').reason;
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ lastError, nextAttemptAt: new Date(0) })
        .where(eq(schema.sinkDeliveries.id, id)),
    );
    const clock = vi.spyOn(Date, 'now');
    try {
      expect(
        await deliverSink(t.db, f.ws, id, f.runtime, {
          onProperties: () => clock.mockReturnValue(Date.now() + 3_600_000),
        }),
      ).toMatchObject({ status: 'retry_after', reason: 'admission_deadline' });
    } finally {
      clock.mockRestore();
    }
    expect(f.calls).toHaveLength(1);
    const held = await t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { heldErasures: true }));
    expect(held.deliveries).toMatchObject([{ id, lastError, attempts: 0 }]);
    expect(await t.db.tenant(f.ws, (tx) => sinkCounts(tx))).toMatchObject({
      heldForReconnect: { erasures: 1 },
    });
  });

  /** Bea, sent with the name somebody typed on Ada, split off and merged on to her. */
  async function bystander() {
    const f = await fixture();
    const by = { type: 'user' as const, id: 'tester' };
    const tick = () => new Promise((r) => setTimeout(r, 100));
    await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, true));
    const bea = await member(f.ws, f.connection.id);
    await activity({ ...f, ...bea }, '2020-01-02T00:00:00Z');
    await t.db.tenant(f.ws, async (tx) => {
      await addIdentityFragments(tx, [
        { memberId: f.memberId, source: 'manual', field: 'name', value: 'Ada Typed', actor: by },
      ]);
    });
    await tick();
    const [carrier] = await t.db.tenant(
      f.ws,
      async (tx) =>
        (
          await tx.execute<{ id: string; link: string }>(sql`
            select i.id, l.id as link from identities i
            join connections c on c.id = i.connection_id and c.name = 'manual'
            join links l on l.removed_at is null and i.id in (l.a_identity_id, l.b_identity_id)
            where i.member_id = ${f.memberId}::uuid`)
        ).rows,
    );
    if (!carrier) throw new Error('Missing carrier');
    await t.db.tenant(f.ws, async (tx) => {
      await unmergeLink(tx, carrier.link, { by, reason: 'wrong person', allowPinned: true });
      const [held] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, carrier.id));
      const merged = await mergeMembers(tx, {
        memberId: held?.memberId as string,
        otherMemberId: bea.memberId,
        reason: 'the right person',
        actor: by,
      });
      expect(merged.memberId).toBe(bea.memberId);
    });
    const theirs = { ...f, ...bea };
    await identify(theirs);
    return { f, theirs };
  }

  /*
   * A name somebody typed on Ada, taken off her again and merged on to Bea,
   * is Ada's and goes with her. Bea is not: at the vendor a deletion takes the
   * user, their history and the ID for good.
   */
  it('clears a name that has gone, and only for somebody already sent', async () => {
    const f = await fixture();
    const nameless = await member(f.ws, f.connection.id);
    const forget = (memberId: string) =>
      t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.memberProfiles)
          .set({ attrs: {} })
          .where(eq(schema.memberProfiles.memberId, memberId)),
      );
    await forget(nameless.memberId);
    await identify({ ...f, ...nameless });
    expect(JSON.stringify(f.calls.at(-1)?.body)).not.toContain('ocmgr_name');

    await identify(f);
    expect(JSON.stringify(f.calls.at(-1)?.body)).toContain('"ocmgr_name":"Ada"');
    // What an undone merge does to a name that came from the other person.
    await forget(f.memberId);
    await identify(f);
    expect(JSON.stringify(f.calls.at(-1)?.body)).toContain('"$unset":{"ocmgr_name":"-"}');
  });

  it('leaves the name of another member who is the same user there', async () => {
    const f = await fixture({ user_key: 'custom_field:product_id' });
    const nameless = await member(f.ws, f.connection.id);
    await t.db.tenant(f.ws, async (tx) => {
      const fieldId = randomUUID();
      await tx
        .insert(schema.customFields)
        .values({ id: fieldId, key: 'product_id', name: 'Product ID' });
      for (const memberId of [f.memberId, nameless.memberId])
        await tx
          .insert(schema.memberCustomValues)
          .values({ memberId, fieldId, value: 'shared-user' });
      await tx
        .update(schema.memberProfiles)
        .set({ attrs: {} })
        .where(eq(schema.memberProfiles.memberId, nameless.memberId));
    });
    await identify({ ...f, ...nameless });
    await identify(f);
    expect(JSON.stringify(f.calls.at(-1)?.body)).toContain('"ocmgr_name":"Ada"');
    await identify({ ...f, ...nameless });
    expect(f.calls.at(-1)?.body.identification).toMatchObject([{ user_id: 'shared-user' }]);
    expect(JSON.stringify(f.calls.at(-1)?.body)).not.toContain('$unset');
    // Once neither of them has one, the name they were sent with goes.
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({ attrs: {} })
        .where(eq(schema.memberProfiles.memberId, f.memberId)),
    );
    await identify({ ...f, ...nameless });
    expect(JSON.stringify(f.calls.at(-1)?.body)).toContain('"$unset":{"ocmgr_name":"-"}');
  });

  it('clears an erased person’s name from somebody else without deleting them', async () => {
    const { f, theirs } = await bystander();
    expect(JSON.stringify(f.calls)).toContain('Ada Typed');
    const mentioned = f.calls.length;

    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
    const rows = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    expect(rows).toHaveLength(2);
    for (const row of rows)
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    const after = f.calls.slice(mentioned);
    expect(after.map((call) => call.path)).toEqual(['/identify', '/identify']);
    expect(JSON.stringify(after[0]?.body)).toContain('"$unset":{"ocmgr_name"');
    expect(JSON.stringify(after)).toContain(theirs.memberId);
    expect(JSON.stringify(after)).not.toContain('Ada Typed');
    // Their ID still works.
    const next = await activity(theirs, '2020-01-03T00:00:00Z');
    const sent = await enqueue(theirs, 'activity.created', { activity_id: next });
    for (const row of sent)
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    expect(f.calls.some((call) => call.path.includes('/deletions/'))).toBe(false);
  });

  it('never deletes somebody else when the user key changes around their clearing', async () => {
    const { f, theirs } = await bystander();
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
    const key = (user_key: string) =>
      t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinks)
          .set({ config: { ...f.sink.config, user_key } })
          .where(eq(schema.sinks.id, f.sink.id)),
      );
    await key('custom_field:product_id');
    const rows = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    await key('member_id');
    for (const row of rows) await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
    expect(f.calls.map((call) => call.path)).toEqual(['/identify', '/identify', '/identify']);
    expect(JSON.stringify(f.calls[1]?.body)).toContain(theirs.memberId);
  });

  it('still sends what somebody did when their name is cleared', async () => {
    const { f, theirs } = await bystander();
    const id = await activity(theirs, '2020-01-03T00:00:00Z');
    const waiting = await enqueue(theirs, 'activity.created', { activity_id: id });
    expect(waiting).toHaveLength(1);
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
    const rows = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    // Cleared, then the activity that was already waiting, then the record again.
    for (const row of [...rows.slice(0, 1), ...waiting, ...rows.slice(1)])
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    expect(f.calls.map((call) => call.path).slice(1)).toEqual([
      '/identify',
      '/2/httpapi',
      '/identify',
    ]);
    expect(JSON.stringify(f.calls[2]?.body)).toContain(id);
  });

  /** Say Bea went out under another user ID. */
  const sentAs = (ws: string, memberId: string, farId: string) =>
    t.db.tenant(ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ farId })
        .where(eq(schema.sinkDeliveries.memberId, memberId)),
    );

  for (const [farId, action] of [
    ['customer-742', 'dissolve'],
    ['bea@example.com', 'dissolve'],
    ['ada@example.com', 'redact'],
  ] as const)
    it(`somebody else sent as ${farId} is due a ${action} when the name goes`, async () => {
      const { f, theirs } = await bystander();
      // Clear of the slack around the moment the accounts moved.
      await new Promise((r) => setTimeout(r, 200));
      await t.db.tenant(f.ws, (tx) =>
        addIdentityFragments(tx, [
          {
            memberId: theirs.memberId,
            source: 'manual',
            field: 'email',
            value: 'Bea@example.com',
            actor: { type: 'user', id: 'tester' },
          },
        ]),
      );
      await sentAs(f.ws, theirs.memberId, farId);
      await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
      await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
      const cleanups = await t.db.tenant(f.ws, (tx) =>
        tx
          .select({ action: schema.sinkDeliveries.action })
          .from(schema.sinkDeliveries)
          .where(
            and(
              eq(schema.sinkDeliveries.memberId, theirs.memberId),
              inArray(schema.sinkDeliveries.action, ['redact', 'dissolve']),
            ),
          ),
      );
      expect(cleanups).toEqual([{ action }]);
    });

  // `pending`: the clearing replaced that profile and has to be tried again.
  for (const status of ['sent', 'pending'] as const)
    it(`sends what somebody did when a ${status} clearing came before their first profile`, async () => {
      const { f, theirs } = await bystander();
      // The only identify was tried and is waiting to be tried again.
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ status: 'pending', attempts: 1, sentAt: null, lastError: 'down' })
          .where(eq(schema.sinkDeliveries.memberId, theirs.memberId)),
      );
      const id = await activity(theirs, '2020-01-03T00:00:00Z');
      const [waiting] = (await enqueue(theirs, 'activity.created', { activity_id: id })).filter(
        (row) => row.activityId === id,
      );
      await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
      const [clear] = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
      if (!waiting || !clear) throw new Error('Missing deliveries');
      const send = (row: { deliveryId: string }) =>
        deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
      expect(await send(clear)).toMatchObject({ status: 'sent' });
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ status })
          .where(eq(schema.sinkDeliveries.id, clear.deliveryId)),
      );
      expect(await send(waiting)).toMatchObject({ status: 'sent' });
      expect(JSON.stringify(f.calls)).toContain(id);
    });

  it('sends what a switched-off sink skipped though the name was cleared meanwhile', async () => {
    const { f, theirs } = await bystander();
    const id = await activity(theirs, '2020-01-03T00:00:00Z');
    const waiting = await enqueue(theirs, 'activity.created', { activity_id: id });
    expect(waiting).toHaveLength(1);
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: false }));
    for (const row of waiting) await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
    expect(JSON.stringify(f.calls)).not.toContain(id);
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
    for (const row of await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] }))
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: true }));
    for (const row of waiting)
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    expect(JSON.stringify(f.calls)).toContain(id);
  });

  it('keeps a waiting merge when somebody’s name is cleared', async () => {
    const { f, theirs } = await bystander();
    const merge = randomUUID();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values({
        id: merge,
        sinkId: f.sink.id,
        eventId: randomUUID(),
        memberId: theirs.memberId,
        action: 'merge',
      }),
    );
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
    const [clear] = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    const state = async () =>
      (
        await t.db.tenant(f.ws, (tx) =>
          tx
            .select({ status: schema.sinkDeliveries.status })
            .from(schema.sinkDeliveries)
            .where(eq(schema.sinkDeliveries.id, merge)),
        )
      )[0]?.status;
    // A merge can be held for a person, and the name does not wait for that.
    expect(await deliverSink(t.db, f.ws, clear?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'sent',
    });
    expect(await state()).toBe('pending');
  });

  it('retries a failed clearing though the sink’s filter names a deleted tag', async () => {
    const { f } = await bystander();
    await t.db.tenant(f.ws, async (tx) => {
      await createTag(tx, { name: 'gone' });
      await updateSink(tx, f.sink.id, {
        filter: { filter: { field: 'contact.tags', op: 'none_of', value: ['gone'] } },
      });
    });
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
    const [clear] = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    const id = clear?.deliveryId as string;
    await t.db.tenant(f.ws, async (tx) => {
      await deleteTag(tx, { tag: 'gone' });
      await tx
        .update(schema.sinkDeliveries)
        .set({ status: 'failed', attempts: 6, lastError: 'down' })
        .where(eq(schema.sinkDeliveries.id, id));
    });
    await t.db.tenant(f.ws, (tx) => retrySinkDelivery(tx, id, { actor: { type: 'operator' } }));
    expect(await deliverSink(t.db, f.ws, id, f.runtime)).toMatchObject({ status: 'sent' });
  });

  it('writes somebody’s own record again after a failed clearing is retried', async () => {
    const { f, theirs } = await bystander();
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
    const [clear, rewrite] = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    if (!clear || !rewrite) throw new Error('Missing deliveries');
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ status: 'failed', attempts: 6, lastError: 'down' })
        .where(eq(schema.sinkDeliveries.id, clear.deliveryId)),
    );
    expect(await deliverSink(t.db, f.ws, rewrite.deliveryId, f.runtime)).toMatchObject({
      status: 'sent',
    });
    await t.db.tenant(f.ws, (tx) =>
      retrySinkDelivery(tx, clear.deliveryId, { actor: { type: 'operator' } }),
    );
    const due = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ id: schema.sinkDeliveries.id })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.status, 'pending'))
        .orderBy(schema.sinkDeliveries.sequence),
    );
    expect(due).toHaveLength(2);
    expect(due[0]?.id).toBe(clear.deliveryId);
    for (const { id } of due)
      expect(await deliverSink(t.db, f.ws, id, f.runtime)).toMatchObject({ status: 'sent' });
    expect(JSON.stringify(f.calls.at(-2)?.body)).toContain('"$unset":{"ocmgr_name"');
    const last = JSON.stringify(f.calls.at(-1)?.body);
    expect(last).toContain(theirs.memberId);
    // Their whole record, which a clearing does not write.
    expect(last).toContain('"ocmgr_segments":[]');
  });

  it('requests erasure from an archived sink, retaining the vendor day and forbidding later sends', async () => {
    const f = await fixture();
    await identify(f);
    await t.db.tenant(f.ws, (tx) => deleteSink(tx, f.sink.id));
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'test erasure' });
    const rows = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    expect(rows).toHaveLength(1);
    const id = rows[0]?.deliveryId as string;
    // Reproduce the final receipt left by the old request format.
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ status: 'skipped', attempts: 1, lastError: 'Amplitude request refused (400)' })
        .where(eq(schema.sinkDeliveries.id, id)),
    );
    const retry = () =>
      t.db.tenant(f.ws, (tx) => retrySinkDelivery(tx, id, { actor: { type: 'operator' } }));
    expect(await retry()).toMatchObject({ status: 'pending' });
    expect(await deliverSink(t.db, f.ws, id, f.runtime)).toMatchObject({
      status: 'sent',
    });
    await expect(retry()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.calls.at(-1)).toEqual({
      path: '/api/2/deletions/users',
      body: { user_ids: [f.memberId], requester: 'ocmgr', ignore_invalid_id: 'true' },
    });
    const view = await t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { sinkId: f.sink.id }));
    expect(view.deliveries.find((d) => d.action === 'redact')?.deletion).toEqual({
      state: 'requested',
      day: '2026-12-01',
      days: ['2026-12-01'],
      userIds: [f.memberId],
      vendorStatus: 'staging',
    });
    expect(await enqueue(f, 'member.updated')).toEqual([]);
  });

  it('sends nothing when a claim stalls past its lease while the person is erased', async () => {
    const f = await fixture();
    await identify(f);
    const [row] = await enqueue(f, 'member.updated');
    const id = row?.deliveryId as string;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now(), shouldAdvanceTime: true });
    try {
      let stalled = false;
      // Stop the worker after its claim commits and before it reads credentials.
      const db = new Proxy(t.db, {
        get(target, key, receiver) {
          if (key !== 'tenant') return Reflect.get(target, key, receiver);
          return async (...args: Parameters<typeof target.tenant>) => {
            const [claim] = await target.tenant(f.ws, (tx) =>
              tx
                .select({ until: schema.sinkDeliveries.leasedUntil })
                .from(schema.sinkDeliveries)
                .where(eq(schema.sinkDeliveries.id, id)),
            );
            if (claim?.until && !stalled) {
              stalled = true;
              vi.setSystemTime(claim.until.getTime() + 1000);
              await redactMember(target, f.ws, { memberId: f.memberId, reason: 'stalled worker' });
              const [erasure] = await enqueue(f, 'member.redacted', {
                identity_ids: [f.identityId],
              });
              expect(
                await deliverSink(target, f.ws, erasure?.deliveryId as string, f.runtime),
              ).toMatchObject({ status: 'sent' });
            }
            return target.tenant(...args);
          };
        },
      });
      expect(await deliverSink(db, f.ws, id, f.runtime)).toMatchObject({ status: 'noop' });
      expect(stalled).toBe(true);
      expect(f.calls.map((call) => call.path)).toEqual(['/identify', '/api/2/deletions/users']);
    } finally {
      vi.useRealTimers();
    }
  });

  async function heldErasure(userKey = 'verified_email', changeToMemberId = false) {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await updateSink(tx, f.sink.id, { config: { user_key: userKey } });
    });
    // Reserve a previously sent sticky ID, independent of the now-erased profile.
    const userId = userKey === 'verified_email' ? 'ada@example.com' : 'product-user-123';
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values({
        sinkId: f.sink.id,
        memberId: f.memberId,
        eventId: randomUUID(),
        action: 'upsert',
        status: 'sent',
        attempts: 1,
        farId: userId,
      }),
    );
    if (changeToMemberId)
      await t.db.tenant(f.ws, (tx) =>
        updateSink(tx, f.sink.id, { config: { user_key: 'member_id' } }),
      );
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'TICKET-1' });
    const [row] = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    const id = row?.deliveryId as string;
    expect(await deliverSink(t.db, f.ws, id, f.runtime)).toEqual({
      status: 'noop',
      reason: 'awaiting admin confirmation',
    });
    return { ...f, id, userId };
  }

  it.each(['verified_email', 'custom_field:product_id'])(
    'holds the previously reserved %s after switching to member_id',
    async (userKey) => {
      const f = await heldErasure(userKey, true);
      expect(f.calls).toHaveLength(0);
      const held = await t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { heldErasures: true }));
      expect(held.deliveries[0]?.deletion?.confirmation?.userIds).toEqual([f.userId]);
    },
  );

  it.each(['verified_email', 'custom_field:product_id'])(
    'holds %s erasures indefinitely with exact IDs, blocking retries, repairs and later sends',
    async (userKey) => {
      const f = await heldErasure(userKey);
      const held = await t.db.tenant(f.ws, (tx) =>
        listSinkDeliveries(tx, { sinkId: f.sink.id, heldErasures: true }),
      );
      expect(held.total).toBe(1);
      expect(held.deliveries[0]).toMatchObject({
        id: f.id,
        status: 'pending',
        attempts: 0,
        lastError: 'awaiting_admin_confirmation',
        deletion: {
          state: 'awaiting_admin_confirmation',
          userIds: [f.userId],
          confirmation: { userIds: [f.userId] },
        },
        hint: 'Confirming asks Amplitude to delete everything it holds for this user ID, including your own product data that Datum never sent. Close instead if you only want Datum to stop sending.',
      });
      expect(await t.db.tenant(f.ws, (tx) => sinkCounts(tx))).toMatchObject({
        pending: 1,
        heldForReconnect: { erasures: 1 },
      });
      // An inherited final attempt must not let the retry sweeper expire approval.
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ attempts: 6 })
          .where(eq(schema.sinkDeliveries.id, f.id)),
      );
      expect(
        await t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx, 200, new Date('2100-01-01'))),
      ).toEqual([]);
      expect(
        (await t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { heldErasures: true }))).total,
      ).toBe(1);
      await expect(
        t.db.tenant(f.ws, (tx) =>
          retrySinkDelivery(tx, f.id, { actor: { type: 'operator', id: 'test' } }),
        ),
      ).rejects.toThrow(/only a failed/);
      await t.db.tenant(f.ws, (tx) =>
        updateSink(tx, f.sink.id, { enabled: false, config: { user_key: 'member_id' } }),
      );
      expect(await deliverSink(t.db, f.ws, f.id, f.runtime)).toMatchObject({ status: 'noop' });
      expect(f.calls).toEqual([]);
      expect(
        await verifySink(t.db, f.ws, f.sink.id, {
          ...f.runtime,
          amplitudeFetch: async (url, init) =>
            init?.method === 'GET'
              ? Response.json([])
              : (f.runtime.amplitudeFetch as typeof fetch)(url, init),
        }),
      ).toMatchObject({ ok: true });
      expect(
        await t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx, 200, new Date('2100-01-01'))),
      ).toEqual([]);
      expect(await deliverSink(t.db, f.ws, f.id, f.runtime)).toMatchObject({ status: 'noop' });
      // Another live member holding this same sticky ID is also fenced out.
      await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: true }));
      await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, true));
      const other = await member(f.ws, f.connection.id);
      await t.db.tenant(f.ws, (tx) =>
        tx.insert(schema.sinkDeliveries).values({
          sinkId: f.sink.id,
          memberId: other.memberId,
          eventId: randomUUID(),
          action: 'upsert',
          status: 'sent',
          attempts: 1,
          farId: f.userId,
        }),
      );
      const [later] = await enqueue({ ...f, ...other }, 'member.updated');
      expect(await deliverSink(t.db, f.ws, later?.deliveryId as string, f.runtime)).toMatchObject({
        status: 'skipped',
        reason: expect.stringContaining('erasure request'),
      });
      expect(f.calls).toEqual([]);
    },
  );

  it('confirms once with an audit reason and requests deletion exactly once', async () => {
    const f = await heldErasure();
    await t.db.tenant(f.ws, async (tx) => {
      await deleteSink(tx, f.sink.id);
      await tx
        .update(schema.sinkDeliveries)
        .set({ attempts: 6 })
        .where(eq(schema.sinkDeliveries.id, f.id));
    });
    const options = {
      actor: { type: 'operator' as const, id: 'admin' },
      action: 'confirm_vendor_deletion' as const,
      confirm: true,
      reason: ' TICKET-2 ',
    };
    const preview = await t.db.tenant(f.ws, (tx) =>
      closeHeldSinkErasure(tx, f.id, { ...options, confirm: false }),
    );
    expect(preview.status).toBe('preview');
    expect(preview.delivery.deletion?.confirmation?.userIds).toEqual([f.userId]);
    expect(f.calls).toEqual([]);
    await expect(
      t.db.tenant(f.ws, (tx) => closeHeldSinkErasure(tx, f.id, { ...options, reason: ' ' })),
    ).rejects.toThrow(/reason/);
    const results = await Promise.all([
      t.db.tenant(f.ws, (tx) => closeHeldSinkErasure(tx, f.id, options)),
      t.db.tenant(f.ws, (tx) => closeHeldSinkErasure(tx, f.id, options)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['already_confirmed', 'confirmed']);
    expect(await deliverSink(t.db, f.ws, f.id, f.runtime)).toMatchObject({ status: 'sent' });
    expect(await deliverSink(t.db, f.ws, f.id, f.runtime)).toMatchObject({ status: 'noop' });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.body.user_ids).toEqual([f.userId]);
    const [stored] = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, f.id)),
    );
    expect(stored?.deletion).toMatchObject({
      state: 'requested',
      userIds: [f.userId],
      vendorStatus: 'staging',
      confirmation: { userIds: [f.userId], confirmedAt: expect.any(String) },
    });
    expect((await t.db.tenant(f.ws, (tx) => closeHeldSinkErasure(tx, f.id, options))).status).toBe(
      'already_confirmed',
    );
    const audit = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'sink.erasure_confirmed')),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.after).toMatchObject({
      reason: 'TICKET-2',
      action: 'confirm_vendor_deletion',
    });
    expect(JSON.stringify(audit)).not.toContain(f.userId);
  });

  it('preserves accepted chunks when an older partial erasure first needs approval', async () => {
    const f = await heldErasure();
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.sinkDeliveries).values({
        sinkId: f.sink.id,
        memberId: f.memberId,
        eventId: randomUUID(),
        action: 'upsert',
        status: 'sent',
        attempts: 1,
        farId: 'previous@example.com',
      });
      await tx
        .update(schema.sinkDeliveries)
        .set({
          nextAttemptAt: null,
          lastError: null,
          deletion: {
            state: 'requested',
            userIds: [f.userId],
            day: '2026-12-01',
            vendorStatus: 'staging',
          },
        })
        .where(eq(schema.sinkDeliveries.id, f.id));
    });
    expect(await deliverSink(t.db, f.ws, f.id, f.runtime)).toMatchObject({
      status: 'noop',
      reason: 'awaiting admin confirmation',
    });
    const held = await t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { heldErasures: true }));
    expect(held.deliveries[0]?.deletion?.userIds).toEqual([f.userId]);
    expect(held.deliveries[0]?.deletion?.confirmation?.userIds.sort()).toEqual(
      [f.userId, 'previous@example.com'].sort(),
    );
    await t.db.tenant(f.ws, (tx) =>
      closeHeldSinkErasure(tx, f.id, {
        actor: { type: 'operator', id: 'admin' },
        action: 'confirm_vendor_deletion',
        confirm: true,
        reason: 'TICKET-PARTIAL',
      }),
    );
    expect(await deliverSink(t.db, f.ws, f.id, f.runtime)).toMatchObject({ status: 'sent' });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.body.user_ids).toEqual(['previous@example.com']);
  });

  it('closes a confirmation hold without a vendor call, audits the reason and cannot then confirm', async () => {
    const f = await heldErasure('custom_field:product_id');
    const options = {
      actor: { type: 'operator' as const, id: 'admin' },
      confirm: true,
      reason: 'TICKET-3: stop sending only',
    };
    expect((await t.db.tenant(f.ws, (tx) => closeHeldSinkErasure(tx, f.id, options))).status).toBe(
      'closed',
    );
    expect((await t.db.tenant(f.ws, (tx) => closeHeldSinkErasure(tx, f.id, options))).status).toBe(
      'already_closed',
    );
    await expect(
      t.db.tenant(f.ws, (tx) =>
        closeHeldSinkErasure(tx, f.id, { ...options, action: 'confirm_vendor_deletion' }),
      ),
    ).rejects.toThrow(/awaiting admin confirmation/);
    expect(await deliverSink(t.db, f.ws, f.id, f.runtime)).toMatchObject({ status: 'noop' });
    expect(f.calls).toEqual([]);
    const audit = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'sink.erasure_closed')),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.after).toMatchObject({ reason: options.reason, vendorDeletionSent: false });
  });

  it.each(['member_id', 'custom_field:product_id'])(
    'persists %s erasure chunks and resumes after the per-connection privacy budget',
    async (userKey) => {
      const f = await fixture();
      await identify(f);
      await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { config: { user_key: userKey } }));
      await t.db.tenant(f.ws, (tx) =>
        tx.insert(schema.sinkDeliveries).values(
          Array.from({ length: 200 }, (_, i) => ({
            sinkId: f.sink.id,
            eventId: randomUUID(),
            memberId: f.memberId,
            action: 'upsert',
            status: 'sent',
            attempts: 1,
            farId: `historical-${i}`,
          })),
        ),
      );
      await redactMember(t.db, f.ws, {
        memberId: f.memberId,
        reason: 'test all historical analytics IDs',
      });
      const rows = await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
      expect(rows).toHaveLength(1);
      const id = rows[0]?.deliveryId as string;
      // Every batch here includes legacy product IDs, under either current key setting.
      expect(await deliverSink(t.db, f.ws, id, f.runtime)).toMatchObject({
        status: 'noop',
        reason: 'awaiting admin confirmation',
      });
      await t.db.tenant(f.ws, (tx) =>
        closeHeldSinkErasure(tx, id, {
          actor: { type: 'operator', id: 'admin' },
          action: 'confirm_vendor_deletion',
          confirm: true,
          reason: 'TICKET-CHUNKS',
        }),
      );
      let now = Date.now();
      f.runtime.now = () => new Date(now);
      const rejected: string[][] = [];
      for (const expected of [100, 200]) {
        expect(await deliverSink(t.db, f.ws, id, { ...f.runtime })).toMatchObject({
          status: 'retry_after',
          seconds: 1,
        });
        const [stored] = await t.db.tenant(f.ws, (tx) =>
          tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
        );
        expect(stored?.status).toBe('pending');
        expect(stored?.attempts).toBe(0);
        expect(stored?.deletion?.userIds).toHaveLength(expected);
        expect(stored?.deletion?.confirmation?.confirmedAt).toBeDefined();
        if (expected === 100) {
          now += 2000;
          expect(
            await deliverSink(t.db, f.ws, id, {
              ...f.runtime,
              amplitudeFetch: async (_url, init) => {
                rejected.push(JSON.parse(String(init?.body)).user_ids);
                return Response.json({ error: 'private@example.org' }, { status: 400 });
              },
            }),
          ).toMatchObject({ status: 'retry_after', seconds: 86400, sweepWakes: true });
          const [held] = await t.db.tenant(f.ws, (tx) =>
            tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
          );
          expect(held).toMatchObject({
            status: 'pending',
            attempts: 0,
            deletion: stored?.deletion,
          });
          expect(held?.lastError).not.toContain('private@example.org');
          expect(rejected[0]).toHaveLength(100);
          expect(rejected[0]?.some((value) => stored?.deletion?.userIds.includes(value))).toBe(
            false,
          );
          now += 86400000 - 2000;
        }
        const count = f.calls.length;
        expect(await deliverSink(t.db, f.ws, id, { ...f.runtime })).toMatchObject({
          status: 'retry_after',
        });
        expect(f.calls).toHaveLength(count);
        now += 2000;
      }
      expect(await deliverSink(t.db, f.ws, id, { ...f.runtime })).toMatchObject({ status: 'sent' });
      const calls = f.calls.filter((c) => c.path.includes('/deletions/'));
      expect(calls.map((c) => (c.body.user_ids as string[]).length)).toEqual([100, 100, 1]);
      expect(rejected).toEqual([calls[1]?.body.user_ids]);
      expect(new Set(calls.flatMap((c) => c.body.user_ids as string[])).size).toBe(201);
      const [stored] = await t.db.tenant(f.ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
      );
      expect(stored?.deletion?.userIds).toHaveLength(201);
      expect(stored?.deletion?.state).toBe('requested');
      expect(stored?.deletion?.confirmation?.confirmedAt).toBeDefined();
    },
  );

  it.each([401, 403])(
    'holds credential refusal %s and resumes the same event after verify without leaking secrets',
    async (status) => {
      const f = await fixture();
      await identify(f);
      const id = await activity(f);
      const [delivery] = await enqueue(f, 'activity.created', { activity_id: id });
      if (!delivery) throw new Error('missing event delivery');
      const log = vi.fn();
      f.runtime.log = log;
      const secrets = [
        'test-api-key',
        'test-secret-key',
        Buffer.from('test-api-key:test-secret-key').toString('base64'),
      ];
      f.runtime.amplitudeFetch = async () =>
        Response.json({ error: secrets.join(' ') }, { status });
      expect(await deliverSink(t.db, f.ws, delivery.deliveryId, f.runtime)).toMatchObject({
        status: 'retry_after',
      });
      const [stored] = await t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.id, delivery.deliveryId)),
      );
      expect(stored).toMatchObject({ status: 'pending', attempts: 0 });
      expect(stored?.lastError).toContain('credentials');
      for (const secret of secrets) {
        expect(stored?.lastError).not.toContain(secret);
        expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
      }
      f.runtime.amplitudeFetch = async (_url, init) =>
        Response.json(init?.method === 'GET' ? [] : { code: 200 });
      expect(await verifySink(t.db, f.ws, f.sink.id, f.runtime)).toMatchObject({ ok: true });
      expect(await deliverSink(t.db, f.ws, delivery.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    },
  );

  it('erases every sticky ID in merged membership history, including at a disabled sink', async () => {
    const f = await fixture();
    const other = await member(f.ws, f.connection.id);
    await identify(f);
    await identify({ ...f, ...other });
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, { memberId: f.memberId, otherMemberId: other.memberId }),
    );
    const survivor = merged.memberId;
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: false }));
    await redactMember(t.db, f.ws, { memberId: survivor, reason: 'test merged erasure' });
    const rows = await enqueue(f, 'member.redacted', {
      member_id: survivor,
      identity_ids: [f.identityId, other.identityId],
    });
    expect(rows).toHaveLength(2);
    let tick = Date.now();
    f.runtime.now = () => new Date(tick);
    for (const row of rows) {
      tick += 2000;
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    }
    expect(
      f.calls
        .filter((c) => c.path.includes('/deletions/'))
        .flatMap((c) => c.body.user_ids)
        .sort(),
    ).toEqual([f.memberId, other.memberId].sort());
  });

  it('identifies segment names on entry/departure and tracks transitions only when enabled', async () => {
    const f = await fixture();
    const segmentId = randomUUID();
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.segments).values({ id: segmentId, name: 'Champions' });
      await tx.insert(schema.segmentMemberships).values({ segmentId, memberId: f.memberId });
    });
    for (const row of await enqueue(f, 'segment.member_entered', { segment_id: segmentId }))
      await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.body.identification).toMatchObject([
      { user_properties: { $set: { ocmgr_segments: ['Champions'] } } },
    ]);
    await t.db.tenant(f.ws, async (tx) => {
      await updateSink(tx, f.sink.id, { config: { user_key: 'member_id', segment_events: true } });
      await tx
        .update(schema.segmentMemberships)
        .set({ leftAt: new Date() })
        .where(eq(schema.segmentMemberships.segmentId, segmentId));
    });
    for (const row of await enqueue(f, 'segment.member_left', {
      segment_id: segmentId,
      occurred_at: '2000-01-01T00:00:00Z',
    }))
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    expect(f.calls[1]?.body.identification).toMatchObject([
      { user_properties: { $set: { ocmgr_segments: [] } } },
    ]);
    expect(f.calls[2]?.body.events).toMatchObject([
      {
        event_type: 'Community: Segment Left',
        event_properties: { 'Community Segment': 'Champions', segment_id: segmentId },
        time: Date.parse('2000-01-01T00:00:00Z'),
      },
    ]);
  });

  it('rechecks the segment-event opt-in before sending a queued transition', async () => {
    const f = await fixture({ user_key: 'member_id', segment_events: true });
    const rows = await enqueue(f, 'segment.member_entered', { segment_id: randomUUID() });
    expect(rows).toHaveLength(2);
    await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, { config: { user_key: 'member_id', segment_events: false } }),
    );
    for (const row of rows) await deliverSink(t.db, f.ws, row.deliveryId, f.runtime);
    expect(f.calls.map((call) => call.path)).toEqual(['/identify']);
  });

  it('limits previously sent members outside the audience to their selected segment departure', async () => {
    const f = await fixture({ user_key: 'member_id', segment_events: true });
    await identify(f);
    const audience = randomUUID();
    const unrelated = randomUUID();
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.segments).values([
        { id: audience, name: 'Audience' },
        { id: unrelated, name: 'Other' },
      ]);
      await tx
        .insert(schema.segmentMemberships)
        .values({ segmentId: unrelated, memberId: f.memberId });
    });
    async function leave(segmentId: string) {
      return t.db.tenant(f.ws, async (tx) => {
        const event = {
          eventId: randomUUID(),
          topic: 'segment.member_left',
          payload: { member_id: f.memberId, segment_id: segmentId },
        };
        await tx
          .insert(schema.outboundEvents)
          .values({ id: event.eventId, topic: event.topic, payload: event.payload });
        return enqueueSinkDeliveries(tx, event);
      });
    }
    // Queued under the old, broad audience, then revalidated against the current one.
    const queued = await leave(unrelated);
    expect(queued).toHaveLength(2);
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { filter: { segmentId: audience } }));
    for (const row of queued)
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'noop',
      });
    expect(await leave(unrelated)).toEqual([]);
    expect(f.calls).toHaveLength(1);

    const cleanup = await leave(audience);
    expect(cleanup).toHaveLength(2);
    for (const row of cleanup)
      expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
    expect(f.calls[1]?.body.identification).toEqual([
      {
        user_id: f.memberId,
        user_properties: { $set: { ocmgr_member_id: f.memberId, ocmgr_segments: [] } },
      },
    ]);
    expect(f.calls[2]?.body.events).toMatchObject([
      {
        event_type: 'Community: Segment Left',
        event_properties: { segment_id: audience, 'Community Segment': 'Audience' },
      },
    ]);
  });

  it('backfills group identifies between users and events and carries groups only with the add-on enabled', async () => {
    const f = await fixture({ user_key: 'member_id', groups: true });
    const organisationId = randomUUID();
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.organisations).values({
        id: organisationId,
        key: 'domain:acme.io',
        kind: 'email_domain',
        name: 'Acme',
        domain: 'acme.io',
        memberCount: 1,
      });
      await tx.insert(schema.organisationMembers).values({ organisationId, memberId: f.memberId });
      expect((await previewSinkBackfill(tx, f.sink.id)).groups).toBe(0);
      // A one-person organisation's name is personal data (ADR 0031's second
      // amendment), so its group is only sent with this on.
      await setEventsIncludePersonalData(tx, true);
    });
    await activity(f);
    expect(await t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).toEqual({
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      users: 1,
      events: 1,
      groups: 1,
    });
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    let done = false;
    for (let i = 0; i < 12 && !done; i++) {
      const page = await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id));
      for (const row of page.deliveries)
        expect(await deliverSink(t.db, f.ws, row.id, f.runtime)).toMatchObject({ status: 'sent' });
      done = page.done;
    }
    expect(done).toBe(true);
    expect(f.calls.map((c) => c.path)).toEqual(['/identify', '/groupidentify', '/batch']);
    // Switching off personal data still requires a clearing update for the prior copy.
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, false);
      expect((await previewSinkBackfill(tx, f.sink.id)).groups).toBe(1);
      await setEventsIncludePersonalData(tx, true);
    });
    expect(f.calls[1]?.body.identification).toMatchObject([
      {
        group_type: 'ocmgr_organisation',
        group_value: organisationId,
        group_properties: { $set: { name: 'Acme', domain: 'acme.io', members: 1 } },
      },
    ]);
    expect(f.calls[2]?.body.events).toMatchObject([
      { event_type: 'Community: Issue Opened', groups: { ocmgr_organisation: [organisationId] } },
    ]);
    await expect(
      t.db.tenant(f.ws, (tx) =>
        updateSink(tx, f.sink.id, { config: { user_key: 'member_id', group_type: 'other' } }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, false);
      await updateSink(tx, f.sink.id, { enabled: false });
    });
    const [cleanup] = await enqueue(f, 'organisation.dissolved', {
      organisation_id: organisationId,
    });
    if (!cleanup) throw new Error('Expected a group dissolution delivery');
    expect(await deliverSink(t.db, f.ws, cleanup.deliveryId, f.runtime)).toMatchObject({
      status: 'sent',
    });
    expect(f.calls.at(-1)?.body.identification).toEqual([
      {
        group_type: 'ocmgr_organisation',
        group_value: organisationId,
        group_properties: { $set: { members: 0 }, $unset: { name: '-', domain: '-' } },
      },
    ]);
  });

  it.each(['archived', 'unsubscribed', 'already pruned'])(
    'keeps a month-old group cleanup reachable for an %s analytics sink',
    async (mode) => {
      const f = await fixture({ user_key: 'member_id', groups: true });
      const group = randomUUID();
      const created = new Date(Date.now() - 40 * 86400000);
      const dissolved = new Date(Date.now() - 31 * 86400000);
      await t.db.tenant(f.ws, async (tx) => {
        await tx
          .update(schema.sinks)
          .set({ createdAt: created })
          .where(eq(schema.sinks.id, f.sink.id));
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: f.sink.id,
          eventId: randomUUID(),
          subjectKind: 'organisation',
          organisationId: group,
          action: 'upsert',
          status: 'sent',
          createdAt: created,
          sentAt: created,
        });
        if (mode === 'unsubscribed')
          await updateSink(tx, f.sink.id, { topics: ['activity.created'] });
        else await deleteSink(tx, f.sink.id);
        await tx.insert(schema.outboundEvents).values({
          topic: 'organisation.dissolved',
          payload: { organisation_id: group },
          createdAt: dissolved,
        });
      });
      let swept: { deliveryId: string; action: string; organisationId?: string | null }[];
      if (mode === 'already pruned') {
        await t.db.tenant(f.ws, (tx) =>
          tx
            .update(schema.sinks)
            .set({ receiptsPrunedThrough: new Date() })
            .where(eq(schema.sinks.id, f.sink.id)),
        );
        expect(await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx))).toEqual([]);
        const migration = (await readdir(MIGRATIONS_FOLDER)).find((file) =>
          file.endsWith('_recover_analytics_group_cleanups.sql'),
        );
        if (!migration) throw new Error('Missing analytics group cleanup migration');
        const repair = await readFile(join(MIGRATIONS_FOLDER, migration), 'utf8');
        await t.pool.query(repair);
        await t.pool.query(repair);
        swept = await t.db.tenant(f.ws, (tx) =>
          tx
            .select({
              organisationId: schema.sinkDeliveries.organisationId,
              action: schema.sinkDeliveries.action,
              deliveryId: schema.sinkDeliveries.id,
            })
            .from(schema.sinkDeliveries)
            .where(eq(schema.sinkDeliveries.action, 'dissolve')),
        );
      } else {
        await pruneSinkReceipts(t.db, f.ws);
        swept = await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
      }
      expect(swept).toMatchObject([{ organisationId: group, action: 'dissolve' }]);
      const [cleanup] = swept;
      if (!cleanup) throw new Error('Missing group cleanup');
      expect(await deliverSink(t.db, f.ws, cleanup.deliveryId, f.runtime)).toMatchObject({
        status: 'sent',
      });
      expect(f.calls[0]?.body.identification).toMatchObject([
        {
          group_value: group,
          group_properties: { $set: { members: 0 }, $unset: { name: '-', domain: '-' } },
        },
      ]);
      expect(await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx))).toEqual([]);
    },
  );

  it('recovers hidden analytics groups without clearing reversed aliases or exclusions', async () => {
    const f = await fixture({ user_key: 'member_id', groups: true });
    const before = new Date(Date.now() - 40 * 86400000);
    const dissolved = new Date(Date.now() - 35 * 86400000);
    const expected: string[] = [];
    await t.db.tenant(f.ws, async (tx) => {
      for (const kind of ['alias', 'exclusion']) {
        for (const reversed of [false, true]) {
          const group = randomUUID();
          const key = `domain:${group}.example`;
          await tx.insert(schema.organisations).values({
            id: group,
            key,
            kind: 'email_domain',
            name: 'Example',
            memberCount: 0,
          });
          if (kind === 'alias')
            await tx.insert(schema.organisationAliases).values({
              canonicalKey: 'domain:canonical.example',
              aliasKey: key,
              createdAt: dissolved,
              removedAt: reversed ? new Date() : null,
            });
          else
            await tx.insert(schema.organisationExclusions).values({
              key,
              excludedByType: 'user',
              excludedAt: dissolved,
              endedAt: reversed ? new Date() : null,
            });
          await tx.insert(schema.sinkDeliveries).values({
            sinkId: f.sink.id,
            eventId: randomUUID(),
            subjectKind: 'organisation',
            organisationId: group,
            action: 'upsert',
            status: 'sent',
            sentAt: before,
            createdAt: before,
          });
          await tx.insert(schema.outboundEvents).values({
            topic: 'organisation.dissolved',
            payload: { organisation_id: group },
            createdAt: dissolved,
          });
          if (!reversed) expected.push(group);
        }
      }
      await deleteSink(tx, f.sink.id);
      await tx
        .update(schema.sinks)
        .set({ createdAt: before, receiptsPrunedThrough: new Date() })
        .where(eq(schema.sinks.id, f.sink.id));
    });
    const migration = (await readdir(MIGRATIONS_FOLDER)).find((file) =>
      file.endsWith('_recover_hidden_analytics_groups.sql'),
    );
    if (!migration) throw new Error('Missing hidden analytics group cleanup migration');
    const repair = await readFile(join(MIGRATIONS_FOLDER, migration), 'utf8');
    await t.pool.query(repair);
    await t.pool.query(repair);
    const rows = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.action, 'dissolve')),
    );
    expect(rows.map((row) => row.organisationId).sort()).toEqual(expected.sort());
    for (const row of rows) {
      expect(await deliverSink(t.db, f.ws, row.id, f.runtime)).toMatchObject({ status: 'sent' });
      expect(f.calls.at(-1)?.body.identification).toMatchObject([
        {
          group_value: row.organisationId,
          group_properties: { $set: { members: 0 }, $unset: { name: '-', domain: '-' } },
        },
      ]);
    }
  });

  it('keeps microsecond activity cursors exact so a full page cannot repeat forever', async () => {
    const f = await fixture();
    const id = await activity(f);
    // Activity rows are append-only. Insert the precise timestamp, not an UPDATE.
    const microId = randomUUID();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.activityEvents).values({
        id: microId,
        connectionId: f.connection.id,
        identityId: f.identityId,
        externalId: microId,
        type: 'github.issue_opened',
        occurredAt: sql`'2020-01-01 00:00:00.123456+00'::timestamptz`,
      }),
    );
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    let done = false;
    const seen: string[] = [];
    for (let i = 0; i < 12 && !done; i++) {
      const page = await t.db.tenant(f.ws, (tx) =>
        backfillSinkPage(tx, f.sink.id, { pageSize: 1 }),
      );
      for (const row of page.deliveries) {
        await deliverSink(t.db, f.ws, row.id, f.runtime);
        const [d] = await t.db.tenant(f.ws, (tx) =>
          tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, row.id)),
        );
        if (d?.activityId) seen.push(d.activityId);
      }
      done = page.done;
    }
    expect(done).toBe(true);
    expect(seen).toEqual([id, microId]);
  });

  it('recovers an interrupted backfill page past older live writes, then releases those writes', async () => {
    const f = await fixture();
    // Opposite sequence and UUID order, as can happen within one bulk insert.
    const ids = Array.from({ length: 201 }, () => randomUUID())
      .sort()
      .reverse();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values(
        ids.map((id, i) => ({
          id,
          sinkId: f.sink.id,
          eventId: randomUUID(),
          memberId: f.memberId,
          subjectKind: 'member' as const,
          action: 'upsert' as const,
          // Live writes can have a null sequence and must remain deliverable.
          usageBackfill: i % 2 === 0 ? null : false,
          createdAt: new Date('2020-01-01T00:00:00Z'),
        })),
      ),
    );
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    const step = () => t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id));
    const first = await step();
    expect(first.deliveries).toHaveLength(1);
    // The worker stopped after creating the delivery but before dispatch.
    expect(await step()).toMatchObject({ waitSeconds: 30, deliveries: [] });
    const recover = () =>
      t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx, 200, new Date('2100-01-01')));
    const due = await recover();
    expect(due.map((row) => row.id)).toEqual(first.deliveries.map((row) => row.id));
    for (const row of due)
      expect(await deliverSink(t.db, f.ws, row.id, f.runtime)).toMatchObject({ status: 'sent' });
    expect(await step()).toMatchObject({ done: false }); // users to groups
    expect(await step()).toMatchObject({ done: false }); // groups to events
    expect(await step()).toMatchObject({ done: false }); // events to reconciliation
    expect(await step()).toMatchObject({ done: true });
    const resumed = await recover();
    // Recovery admits only the dependency head, leaving its followers for later.
    expect(resumed.map((row) => row.id)).toEqual(ids.slice(0, 1));
    const [head] = resumed;
    if (!head) throw new Error('Missing recovered live delivery');
    expect(await deliverSink(t.db, f.ws, head.id, f.runtime)).toMatchObject({ status: 'sent' });
  });

  it('settles a live write when its interrupted backfill is disabled', async () => {
    const f = await fixture();
    const [live] = await enqueue(f, 'member.created');
    if (!live) throw new Error('Missing live delivery');
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    expect(await deliverSink(t.db, f.ws, live.deliveryId, f.runtime)).toMatchObject({
      status: 'retry_after',
    });
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: false }));
    const due = await t.db.tenant(f.ws, (tx) =>
      recoverSinkDeliveries(tx, 200, new Date('2100-01-01')),
    );
    expect(due.map((row) => row.id)).toEqual([live.deliveryId]);
    await deliverSink(t.db, f.ws, live.deliveryId, f.runtime);
    const [row] = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, live.deliveryId)),
    );
    expect(row?.status).toBe('skipped');
    expect(f.calls).toHaveLength(0);
  });

  it('recovers a lower sequence from overlapping transactions and passes deferred subjects', async () => {
    const f = await fixture();
    const values = (memberId: string) => ({
      sinkId: f.sink.id,
      memberId,
      action: 'upsert' as const,
      eventId: randomUUID(),
    });
    const head = await t.db.tenant(f.ws, async (olderTx) => {
      // The older transaction inserts last. Its rows have the earlier
      // created_at but must wait for the sequence assigned by the second writer.
      const [first] = await t.db.tenant(f.ws, (newerTx) =>
        newerTx.insert(schema.sinkDeliveries).values(values(f.memberId)).returning(),
      );
      if (!first) throw new Error('Missing head delivery');
      await olderTx
        .insert(schema.sinkDeliveries)
        .values(Array.from({ length: 200 }, () => values(f.memberId)));
      return first;
    });
    const other = await member(f.ws, f.connection.id);
    const [independent] = await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values(values(other.memberId)).returning(),
    );
    if (!independent) throw new Error('Missing independent delivery');
    const later = new Date(Date.now() + 60_000);
    const recover = () => t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx, 200, later));
    expect((await recover()).map((row) => row.id)).toContain(head.id);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({
          nextAttemptAt: new Date(later.getTime() + 3_600_000),
        })
        .where(eq(schema.sinkDeliveries.id, head.id)),
    );
    expect((await recover()).map((row) => row.id)).toEqual([independent.id]);
    const [cleanup] = await t.db.tenant(f.ws, (tx) =>
      tx
        .insert(schema.sinkDeliveries)
        .values({ ...values(f.memberId), action: 'redact' })
        .returning(),
    );
    if (!cleanup) throw new Error('Missing erasure');
    expect((await recover()).map((row) => row.id)).toEqual([independent.id, cleanup.id]);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ leasedUntil: new Date(later.getTime() + 60_000) })
        .where(eq(schema.sinkDeliveries.id, head.id)),
    );
    expect((await recover()).map((row) => row.id)).toEqual([independent.id]);
  });

  it('persists user rate limits and does not spend attempts while waiting', async () => {
    const f = await fixture();
    const now = new Date();
    f.runtime.now = () => now;
    f.runtime.amplitudeFetch = async () => Response.json({}, { status: 429 });
    const rows = await enqueue(f, 'member.created');
    expect(await deliverSink(t.db, f.ws, rows[0]?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'retry_after',
      seconds: 30,
    });
    const [row] = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(row?.nextAttemptAt?.getTime()).toBe(now.getTime() + 30_000);
    expect(row?.attempts).toBe(0);
    expect(await deliverSink(t.db, f.ws, rows[0]?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'retry_after',
      seconds: 30,
    });
  });

  /*
   * The user ID of a delivery is settled before its first call, and a wait for
   * the rate limit gives the attempt back. During a wrong merge that ID is the
   * address of the other person.
   */
  it('does not send somebody else under the address of an erased person after a wait', async () => {
    const f = await fixture();
    const by = { type: 'user' as const, id: 'tester' };
    const tick = () => new Promise((r) => setTimeout(r, 150));
    const bea = await member(f.ws, f.connection.id);
    const theirs = { ...f, ...bea };
    await activity(theirs, '2020-01-02T00:00:00Z');
    await t.db.tenant(f.ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      await updateSink(tx, f.sink.id, { config: { user_key: 'verified_email' } });
      const [run] = await tx
        .insert(schema.ingestRuns)
        .values({ connectionId: f.connection.id, kind: 'poll' })
        .returning();
      await tx.insert(schema.observations).values({
        identityId: f.identityId,
        ingestRunId: run?.id as string,
        field: 'email',
        value: 'ada@example.com',
        valueNorm: 'ada@example.com',
        verified: true,
        observedAt: new Date(),
      });
    });
    await tick();
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.memberId,
        otherMemberId: bea.memberId,
        reason: 'looked the same',
        actor: by,
      }),
    );
    expect(merged.memberId).toBe(bea.memberId);
    await tick();
    const { amplitudeFetch } = f.runtime;
    if (!amplitudeFetch) throw new Error('Missing vendor');
    const now = new Date();
    f.runtime.now = () => now;
    let refused = '';
    f.runtime.amplitudeFetch = async (_input, init) => {
      refused = decodeURIComponent(String(init?.body));
      return Response.json({}, { status: 429 });
    };
    const [waiting] = await enqueue(theirs, 'member.updated');
    expect(await deliverSink(t.db, f.ws, waiting?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'retry_after',
    });
    expect(refused).toContain('ada@example.com');
    f.runtime.amplitudeFetch = amplitudeFetch;
    await t.db.tenant(f.ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    await tick();
    const ada = await t.db.tenant(f.ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, f.identityId));
      return row?.memberId as string;
    });
    expect(ada).not.toBe(bea.memberId);
    await redactMember(t.db, f.ws, { memberId: ada, reason: 'erasure request' });
    const cleanups = await enqueue(
      { ...f, memberId: ada as typeof f.memberId },
      'member.redacted',
      {
        identity_ids: [f.identityId],
      },
    );
    f.runtime.now = () => new Date(now.getTime() + 60_000);
    expect(cleanups).toEqual([]);
    await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, { config: { user_key: 'member_id' } }),
    );
    expect(await deliverSink(t.db, f.ws, waiting?.deliveryId as string, f.runtime)).toMatchObject({
      status: 'sent',
      farId: bea.memberId,
    });
    expect(JSON.stringify(f.calls)).not.toContain('ada@example.com');
    const kept = await t.db.tenant(f.ws, (tx) =>
      tx.select({ farId: schema.sinkDeliveries.farId }).from(schema.sinkDeliveries),
    );
    expect(kept).toEqual([{ farId: bea.memberId }]);
  });

  it('frees a delivery that an older version left under the address of an erased person', async () => {
    const { f, theirs } = await bystander();
    const [waiting] = await enqueue(theirs, 'member.updated');
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ farId: 'ada@example.com' })
        .where(eq(schema.sinkDeliveries.id, waiting?.deliveryId as string)),
    );
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'erasure request' });
    await enqueue(f, 'member.redacted', { identity_ids: [f.identityId] });
    const ids = await t.db.tenant(f.ws, (tx) =>
      tx.select({ farId: schema.sinkDeliveries.farId }).from(schema.sinkDeliveries),
    );
    expect(ids.map((row) => row.farId)).not.toContain('ada@example.com');
    // The ID that did go out is still theirs.
    expect(ids.map((row) => row.farId)).toContain(theirs.memberId);
  });

  it('keeps the user ID of an attempt that may have gone out', async () => {
    const f = await fixture();
    f.runtime.amplitudeFetch = async () => Response.json({}, { status: 500 });
    const [row] = await enqueue(f, 'member.updated');
    await deliverSink(t.db, f.ws, row?.deliveryId as string, f.runtime);
    const [kept] = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(kept).toMatchObject({ farId: f.memberId, attempts: 1 });
  });

  it.each([true, false])(
    'clears an erased person’s tag from somebody else’s user, never deleting it (sink on: %s)',
    async (enabled) => {
      const f = await fixture();
      const by = { type: 'user' as const, id: 'tester' };
      const tick = () => new Promise((r) => setTimeout(r, 150));
      const bea = await member(f.ws, f.connection.id);
      const theirs = { ...f, ...bea };
      await activity(theirs, '2020-01-02T00:00:00Z');
      await tick();
      const merged = await t.db.tenant(f.ws, (tx) =>
        mergeMembers(tx, {
          memberId: f.memberId,
          otherMemberId: bea.memberId,
          reason: 'looked the same',
          actor: by,
        }),
      );
      expect(merged.memberId).toBe(bea.memberId);
      await tick();
      await t.db.tenant(f.ws, async (tx) => {
        await setEventsIncludePersonalData(tx, true);
        await createTag(tx, { name: 'about Ada' });
        await tagMember(tx, { memberId: bea.memberId, tag: 'about Ada', actor: by });
      });
      await tick();
      await t.db.tenant(f.ws, (tx) =>
        unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
      );
      await tick();
      await identify(theirs);
      expect(JSON.stringify(f.calls.at(-1)?.body)).toContain('about Ada');
      // A product's own ID can look like an address that Datum does not know.
      await sentAs(f.ws, bea.memberId, 'bea@customer');
      const [ada] = await t.db.tenant(f.ws, (tx) =>
        tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, f.identityId)),
      );
      const erased = { ...f, memberId: ada?.memberId as typeof f.memberId };
      await redactMember(t.db, f.ws, { memberId: erased.memberId, reason: 'erasure request' });
      if (!enabled) await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: false }));
      const before = f.calls.length;
      const rows = await enqueue(erased, 'member.redacted', { identity_ids: [f.identityId] });
      expect(rows).toHaveLength(enabled ? 2 : 1);
      for (const row of rows)
        expect(await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).toMatchObject({
          status: 'sent',
        });
      const after = f.calls.slice(before);
      expect(after.every((call) => call.path === '/identify')).toBe(true);
      expect(after[0]?.body.identification).toMatchObject([
        { user_id: 'bea@customer', user_properties: { $set: { ocmgr_tags: [] } } },
      ]);
      expect(JSON.stringify(after)).not.toContain('about Ada');
    },
  );

  it('re-arms skipped activity rows on backfill without duplicating sent or superseded events', async () => {
    const f = await fixture();
    const refused = await activity(f, '2020-01-01T00:00:00Z');
    const sent = await activity(f, '2020-01-02T00:00:00Z');
    const superseded = await activity(f, '2020-01-03T00:00:00Z');
    for (const id of [refused, sent, superseded]) {
      // The event also queues an identify for the member; take the activity row.
      await enqueue(f, 'activity.created', { activity_id: id });
      const [row] = await t.db.tenant(f.ws, (tx) =>
        tx
          .select({ deliveryId: schema.sinkDeliveries.id })
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.activityId, id)),
      );
      if (!row) throw new Error('Missing delivery');
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({
            status: id === sent ? 'sent' : 'skipped',
            attempts: 1,
            usageBackfill: false,
            nextAttemptAt: new Date('2099-01-01'),
            lastError: id === superseded ? 'superseded by redact delivery old' : 'vendor refusal',
          })
          .where(eq(schema.sinkDeliveries.id, row.deliveryId)),
      );
    }
    expect(await t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).toMatchObject({
      events: 1,
    });
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id, { restart: true }));
    const activities: string[] = [];
    let done = false;
    for (let i = 0; i < 10 && !done; i++) {
      const page = await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id));
      for (const delivery of page.deliveries) {
        const [row] = await t.db.tenant(f.ws, (tx) =>
          tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, delivery.id)),
        );
        if (row?.activityId) {
          activities.push(row.activityId);
          expect(row).toMatchObject({
            status: 'pending',
            attempts: 0,
            lastError: null,
            nextAttemptAt: null,
            leasedUntil: null,
            usageBackfill: true,
          });
        }
        expect(await deliverSink(t.db, f.ws, delivery.id, f.runtime)).toMatchObject({
          status: 'sent',
        });
      }
      done = page.done;
    }
    expect(done).toBe(true);
    expect(activities).toEqual([refused]);
    const rows = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(rows.filter((row) => row.activityId)).toHaveLength(3);
    expect(rows.find((row) => row.activityId === superseded)?.status).toBe('skipped');
    // The reset kept the evidence that the refused row may have reached the vendor.
    const requeued = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'sink.delivery_requeued')),
    );
    expect(requeued.map((e) => e.after)).toEqual([{ action: 'upsert', attempts: 1 }]);
  });

  it('identifies somebody who joins the audience after the users phase, before their history', async () => {
    const f = await fixture();
    const mine = await activity(f, '2020-01-01T00:00:00Z');
    const other = await member(f.ws, f.connection.id);
    const theirs = await activity({ ...f, ...other }, '2020-01-02T00:00:00Z');
    const tag = await t.db.tenant(f.ws, async (tx) => {
      const created = await createTag(tx, { name: 'team' });
      await tagMember(tx, { memberId: other.memberId, tag: created.id });
      return created.id;
    });
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    const order: string[] = [];
    let done = false;
    for (let i = 0; i < 10 && !done; i++) {
      const page = await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id));
      for (const d of page.deliveries) {
        expect(await deliverSink(t.db, f.ws, d.id, f.runtime)).toMatchObject({ status: 'sent' });
        const [row] = await t.db.tenant(f.ws, (tx) =>
          tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
        );
        order.push(row?.activityId ?? `identify ${row?.memberId}`);
      }
      // The users phase has passed; now they are no longer staff.
      if (page.cursor?.includes('groups')) {
        await t.db.tenant(f.ws, (tx) => untagMember(tx, { memberId: other.memberId, tag }));
        // The live sweep's identify waits until the backfill finishes.
        expect(await enqueue({ ...f, ...other }, 'member.updated')).toMatchObject([
          { usageBackfill: false },
        ]);
      }
      done = page.done;
    }
    expect(done).toBe(true);
    expect(order).toHaveLength(4);
    expect(order[0]).toBe(`identify ${f.memberId}`);
    expect(order).toContain(mine);
    expect(order).toContain(`identify ${other.memberId}`);
    expect(order.indexOf(theirs)).toBeGreaterThan(order.indexOf(`identify ${other.memberId}`));
  });

  it('tries a new identify after both a skipped users page and a skipped late identify', async () => {
    const f = await fixture();
    await activity(f);
    await activity(f, '2020-01-02');
    const tag = await t.db.tenant(f.ws, (tx) => createTag(tx, { name: 'team' }));
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    const step = () => t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id, { pageSize: 1 }));
    const skip = async (page: Awaited<ReturnType<typeof step>>) => {
      await t.db.tenant(f.ws, (tx) => tagMember(tx, { memberId: f.memberId, tag: tag.id }));
      for (const d of page.deliveries)
        expect(await deliverSink(t.db, f.ws, d.id, f.runtime)).toMatchObject({ status: 'skipped' });
      await t.db.tenant(f.ws, (tx) => untagMember(tx, { memberId: f.memberId, tag: tag.id }));
    };
    await skip(await step());
    await step(); // users to groups
    const start = await step(); // groups to events
    const first = await step();
    expect(first.deliveries).toHaveLength(2);
    await skip(first);
    // Replaying the same cursor can rearm the activity, but cannot mint a new identify.
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ backfillCursor: start.cursor })
        .where(eq(schema.sinks.id, f.sink.id)),
    );
    const replay = await step();
    expect(replay.deliveries).toEqual(first.deliveries.slice(1));
    await skip(replay);
    const second = await step();
    expect(second.deliveries).toHaveLength(2);
    for (const d of second.deliveries)
      expect(await deliverSink(t.db, f.ws, d.id, f.runtime)).toMatchObject({ status: 'sent' });
    expect(f.calls.map((c) => c.path)).toEqual(['/identify', '/batch']);
  });

  it('does not repeat a refused identify on every page', async () => {
    const f = await fixture();
    for (let i = 1; i <= 3; i++) await activity(f, `2020-01-0${i}`);
    const refused = vi.fn(async () => Response.json({}, { status: 400 }));
    await t.db.tenant(f.ws, async (tx) => {
      await backfillSink(tx, f.sink.id);
      await tx.execute(sql`update sinks set backfill_cursor='{"phase":"events"}'`);
    });
    let done = false;
    for (let i = 0; i < 12 && !done; i++) {
      const page = await t.db.tenant(f.ws, (tx) =>
        backfillSinkPage(tx, f.sink.id, { pageSize: 1 }),
      );
      for (const d of page.deliveries)
        await deliverSink(t.db, f.ws, d.id, { ...f.runtime, amplitudeFetch: refused });
      done = page.done;
    }
    expect(done).toBe(true);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'identifies a late test participant before join and result (rearm %s)',
    async (rearm) => {
      const f = await fixture({ user_key: 'member_id', outcome_tests: rearm });
      await t.db.tenant(f.ws, async (tx) => {
        const plan = await saveOutcome(
          tx,
          saveOutcomeInput.parse({
            name: 'Welcome',
            state: 'draft',
            request_key: randomUUID(),
            definition: {
              start: 'activity',
              startActivity: 'post',
              goal: 'contribution',
              hours: 24,
            },
          }),
        );
        await tx.execute(sql`update outcome_plans set state='active',since=now()-interval '9 days',
        definition=definition||'{"groups":[{},{}],"change":20,"people":40}'::jsonb where id=${plan.id}`);
        await tx.execute(sql`select enrol_outcome_for_holder(p,${f.memberId}::uuid,gen_random_uuid(),null,null,now()-interval '2 days',${f.memberId}::uuid)
        from outcome_plans p where p.id=${plan.id}`);
        await tx.execute(sql`update outcome_cases set state='missed'`);
        if (rearm) {
          expect((await sweepTestEntries(tx)).created).toHaveLength(3);
          await tx.execute(
            sql`update sink_deliveries set status='skipped' where analytics_event is not null`,
          );
        } else {
          await updateSink(tx, f.sink.id, {
            config: { user_key: 'member_id', outcome_tests: true },
          });
        }
        await backfillSink(tx, f.sink.id);
        await tx.execute(sql`update sinks set backfill_cursor='{"phase":"tests"}'`);
      });
      const page = await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id));
      const rows = await t.db.tenant(f.ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.usageBackfill, true))
          .orderBy(schema.sinkDeliveries.sequence),
      );
      expect(rows.map((r) => r.analyticsEvent?.type)).toEqual([
        undefined,
        'Community: Test joined',
        'Community: Test result',
      ]);
      expect(page.deliveries.map((d) => d.id)).toEqual(rows.map((r) => r.id));
      for (const d of page.deliveries)
        expect(await deliverSink(t.db, f.ws, d.id, f.runtime)).toMatchObject({ status: 'sent' });
    },
  );

  it('advances over empty reconcile windows and resumes after the last match on full pages', async () => {
    const f = await fixture();
    const other = { ...f, ...(await member(f.ws, f.connection.id)) };
    const mine = await activity(f, '2020-01-03');
    const skipped = await activity(other, '2020-01-01');
    const missed = await activity(other, '2020-01-02');
    await enqueue(other, 'activity.created', { activity_id: skipped });
    const tag = await t.db.tenant(f.ws, async (tx) => {
      await tx
        .update(schema.sinkDeliveries)
        .set({ status: 'skipped' })
        .where(eq(schema.sinkDeliveries.activityId, skipped));
      const team = await createTag(tx, { name: 'team' });
      await tagMember(tx, { memberId: other.memberId, tag: team.id });
      await backfillSink(tx, f.sink.id);
      return team.id;
    });
    // Ten keys after the creation cutoff fill the first window. The next
    // window has both the skipped and missing activity behind the events cursor.
    for (let day = 1; day < 10; day++) await activity(other, `2019-01-0${day}`);
    const imported = await activity(other, '2019-01-10');
    const reconciled: [string, number][] = [];
    const sent: string[] = [];
    let done = false;
    for (let i = 0; i < 14 && !done; i++) {
      const page = await t.db.tenant(f.ws, (tx) =>
        backfillSinkPage(tx, f.sink.id, { pageSize: 1 }),
      );
      const cursor = page.cursor && JSON.parse(page.cursor);
      if (cursor?.phase === 'reconcile' && cursor.id) {
        expect(cursor.through.id).toBe(mine);
        expect(page.deliveries.length).toBeLessThanOrEqual(1);
        reconciled.push([cursor.id, page.deliveries.length]);
        if (reconciled.length === 1) await activity(other, '2020-01-04'); // Must not extend the pass.
      }
      const activities = [];
      for (const d of page.deliveries) {
        const [row] = await t.db.tenant(f.ws, (tx) =>
          tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
        );
        expect(await deliverSink(t.db, f.ws, d.id, f.runtime)).toMatchObject({ status: 'sent' });
        if (row?.activityId) {
          activities.push(row.activityId);
          expect(row.eventId).toBe(
            deterministicId('analytics-activity', f.sink.id, row.activityId),
          );
        }
        sent.push(row?.activityId ?? row?.memberId ?? '');
      }
      expect(activities.length).toBeLessThanOrEqual(1);
      if (activities.includes(mine))
        await t.db.tenant(f.ws, (tx) => untagMember(tx, { memberId: other.memberId, tag }));
      done = page.done;
    }
    expect(done).toBe(true);
    expect(reconciled).toEqual([
      [imported, 0], // All ten excluded keys in one job.
      [imported, 1], // The late identify fills the page without consuming either match.
      [skipped, 1],
      [missed, 1],
      [mine, 0], // Already delivered in the events phase.
    ]);
    expect(sent).toEqual([f.memberId, mine, other.memberId, skipped, missed]);
  });

  it('previews without mutations and backfills silent activities oldest first after all identifies, free of usage', async () => {
    const f = await fixture();
    const newer = await activity(f, '2022-01-01T00:00:00Z');
    const older = await activity(f, '2020-01-01T00:00:00Z');
    expect(await t.db.tenant(f.ws, (tx) => previewSinkBackfill(tx, f.sink.id))).toEqual({
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      users: 1,
      events: 2,
      groups: 0,
    });
    expect(await t.db.tenant(f.ws, (tx) => tx.select().from(schema.sinkDeliveries))).toEqual([]);
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    const order: string[] = [];
    let done = false;
    for (let i = 0; i < 12 && !done; i++) {
      const page = await t.db.tenant(f.ws, (tx) =>
        backfillSinkPage(tx, f.sink.id, { pageSize: 1 }),
      );
      for (const d of page.deliveries) {
        const [row] = await t.db.tenant(f.ws, (tx) =>
          tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, d.id)),
        );
        expect(row?.usageBackfill).toBe(true);
        order.push(row?.activityId ?? 'identify');
        expect(await deliverSink(t.db, f.ws, d.id, f.runtime)).toMatchObject({ status: 'sent' });
      }
      done = page.done;
    }
    expect(done).toBe(true);
    expect(order).toEqual(['identify', older, newer]);
    expect(f.calls.map((c) => c.path)).toEqual(['/identify', '/batch', '/batch']);
    const usage = await t.db.tenant(f.ws, (tx) =>
      countUsageDay(tx, new Date().toISOString().slice(0, 10)),
    );
    expect(usage.find((u) => u.metric === 'events_out')?.count).toBe(0);
    expect(usage.find((u) => u.metric === 'events_out_backfill')?.count).toBe(3);
  });

  it.each([
    ['no filter', undefined],
    ['a member filter', { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } }],
  ])(
    'K3: a group cleanup goes out when a second sink on the connection has %s',
    async (_l, filter) => {
      const f = await fixture({ user_key: 'member_id', groups: true });
      const organisationId = randomUUID();
      await t.db.tenant(f.ws, async (tx) => {
        await tx.insert(schema.organisations).values({
          id: organisationId,
          key: 'domain:acme.io',
          kind: 'email_domain',
          name: 'Acme',
          domain: 'acme.io',
          memberCount: 1,
        });
        await tx
          .insert(schema.organisationMembers)
          .values({ organisationId, memberId: f.memberId });
        await setEventsIncludePersonalData(tx, true);
        await tagMember(tx, { memberId: f.memberId, tag: 'champion' });
        const second = await createSink(tx, {
          name: 'Champions',
          mapping: 'amplitude',
          connectionId: f.connection.id,
          config: { user_key: 'member_id', groups: true },
          ...(filter ? { filter } : {}),
        } as never);
        await tx
          .update(schema.sinks)
          .set({ verifiedAt: new Date() })
          .where(eq(schema.sinks.id, second.id));
        await updateSink(tx, second.id, { enabled: true });
      });
      const send = async (topic: string) => {
        const out: string[] = [];
        for (const row of await enqueue(f, topic, { organisation_id: organisationId }))
          out.push((await deliverSink(t.db, f.ws, row.deliveryId, f.runtime)).status);
        return out;
      };
      expect(await send('organisation.updated')).toEqual(['sent', 'sent']);
      await t.db.tenant(f.ws, async (tx) => {
        await tx
          .delete(schema.organisationMembers)
          .where(eq(schema.organisationMembers.organisationId, organisationId));
        await tx.delete(schema.organisations).where(eq(schema.organisations.id, organisationId));
      });
      expect(await send('organisation.dissolved')).toEqual(['sent', 'sent']);
    },
  );

  it.each([
    ['writes group type', 'ocmgr_organisation', 'skipped'],
    ['writes group type', 'employers', 'sent'],
    ['has a filter that names a deleted tag, and writes', 'ocmgr_organisation', 'retry_after'],
  ])(
    'K3: an old group cleanup beside a replacement that %s %s is %s',
    async (_l, group_type, expected) => {
      const f = await fixture({ user_key: 'member_id', groups: true });
      const organisationId = randomUUID();
      await t.db.tenant(f.ws, async (tx) => {
        await tx.insert(schema.organisations).values({
          id: organisationId,
          key: 'domain:acme.io',
          kind: 'email_domain',
          name: 'Acme',
          domain: 'acme.io',
          memberCount: 1,
        });
        await tx
          .insert(schema.organisationMembers)
          .values({ organisationId, memberId: f.memberId });
        await setEventsIncludePersonalData(tx, true);
      });
      const next = async (topic: string) => {
        const [row] = await enqueue(f, topic, { organisation_id: organisationId });
        if (!row) throw new Error('missing delivery');
        return row.deliveryId;
      };
      const send = async (id: string) => (await deliverSink(t.db, f.ws, id, f.runtime)).status;
      expect(await send(await next('organisation.updated'))).toBe('sent');
      const cleanup = await next('organisation.dissolved');
      await t.db.tenant(f.ws, async (tx) => {
        await deleteSink(tx, f.sink.id);
        const second = await createSink(tx, {
          name: 'Next',
          mapping: 'amplitude',
          connectionId: f.connection.id,
          config: { user_key: 'member_id', groups: true, group_type },
        } as never);
        await tx
          .update(schema.sinks)
          .set({ verifiedAt: new Date() })
          .where(eq(schema.sinks.id, second.id));
        await updateSink(tx, second.id, { enabled: true });
      });
      expect(await send(await next('organisation.updated'))).toBe('sent');
      if (expected === 'retry_after')
        await t.db.tenant(f.ws, (tx) =>
          tx
            .update(schema.sinks)
            .set({
              filter: { filter: { field: 'contact.tags', op: 'any_of', value: ['gone'] } } as never,
            })
            .where(eq(schema.sinks.name, 'Next')),
        );
      expect(await send(cleanup)).toBe(expected);
      const [row] = await t.db.tenant(f.ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, cleanup)),
      );
      if (expected === 'retry_after')
        expect(row).toMatchObject({
          status: 'pending',
          lastError: expect.stringContaining('Correct the filter of the sink "Next"'),
        });
    },
  );
});
