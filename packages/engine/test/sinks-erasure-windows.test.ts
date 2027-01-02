/**
 * CRM copies under a still-active member id after an undone merge
 * (ADR 0031, ADR 0016).
 *
 * The survivor of a wrong merge keeps its id, and the sink record keyed on
 * that id. Whatever the sink sent under it while it held both people's
 * accounts is a copy of both; whatever it sent before the merge or after the
 * split is one person's. The sweep redacts that record for the erased person
 * exactly when a delivery reached it inside a window `erasureSubjects` gives
 * the id — the same rule `redactMember` erases local rows by.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { recordEvents } from '@ocmgr/events';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { addIdentityFragment } from '../src/fragments.js';
import { addToSegment, createSegment, createTag, deleteTag, tagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { deliverSink } from '../src/sinks/delivery.js';
import { rewriteEventId } from '../src/sinks/member-copies.js';
import { createSink, enqueueSinkDeliveries, sweepSinkEvents, updateSink } from '../src/sinks.js';
import { unmergeLink } from '../src/unmerge.js';
import { halfErased } from './helpers/erasure.js';

const by = { type: 'user' as const, id: 'tester' };
const tick = () => new Promise((r) => setTimeout(r, 150));

describe.skipIf(databaseUrl() === null)('sink erasure windows on a still-active id', () => {
  let t: TestDatabase;
  const hubspot = pieceMapping('hubspot');
  const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `sinks-windows:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /**
   * A (less active) merged into B and the merge undone, with the sink sending
   * a record under B's id `when` it is told to: before the merge, inside the
   * wrong-merge window, and/or after the split.
   */
  async function scenario(when: {
    pre?: boolean;
    window?: boolean;
    post?: boolean;
    /** A tag B has before the merge. */
    before?: string;
    /** What somebody does to the survivor while it holds both. */
    during?: (tx: TenantTx, memberId: string) => Promise<unknown>;
  }) {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'ht-test' },
        },
        connectorFor(),
      ),
    );
    const sink = await t.db.tenant(ws, async (tx) => {
      const created = await createSink(tx, {
        name: 'Everyone → HubSpot',
        mapping: 'hubspot',
        connectionId: connection.id,
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, created.id));
      await updateSink(tx, created.id, { enabled: true });
      return created;
    });
    const { ada, bea } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      return {
        ada: await seedIdentity(tx, source, { activity: 1 }),
        bea: await seedIdentity(tx, source, { activity: 5 }),
      };
    });
    const send = (memberId: string, label: string) =>
      t.db.tenant(ws, (tx) =>
        tx.insert(schema.sinkDeliveries).values({
          sinkId: sink.id,
          eventId: crypto.randomUUID(),
          memberId,
          status: 'sent',
          sentAt: new Date(),
          farId: `far-${memberId}`,
          sentFields: { ocmgr_name: `${label} copy of ${memberId}` },
        }),
      );
    await send(ada.memberId, 'pre');
    if (when.pre) await send(bea.memberId, 'pre');
    const before = when.before;
    if (before !== undefined)
      await t.db.tenant(ws, async (tx) => {
        await createTag(tx, { name: before });
        await tagMember(tx, { memberId: bea.memberId, tag: before, actor: by });
      });
    await tick();
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: ada.memberId,
        otherMemberId: bea.memberId,
        reason: 'looked the same',
        actor: by,
      }),
    );
    expect(merged.memberId).toBe(bea.memberId);
    await tick();
    if (when.window) await send(bea.memberId, 'window');
    await t.db.tenant(ws, async (tx) => when.during?.(tx, bea.memberId));
    await tick();
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    await tick();
    const adaNow = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, ada.id));
      return row?.memberId as string;
    });
    await send(adaNow, 'post');
    if (when.post) await send(bea.memberId, 'post');
    await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    await tick();
    return { ws, sink, adaOld: ada.memberId, adaNow, bea: bea.memberId };
  }

  async function redacted(ws: string, sinkId: string, erase: string) {
    await redactMember(t.db, ws, { memberId: erase, reason: 'erasure request' });
    await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    return t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ memberId: schema.sinkDeliveries.memberId })
        .from(schema.sinkDeliveries)
        .where(
          and(eq(schema.sinkDeliveries.sinkId, sinkId), eq(schema.sinkDeliveries.action, 'redact')),
        );
      return [...new Set(rows.map((r) => r.memberId as string))].sort();
    });
  }

  it('erasing A redacts B’s record when the sink wrote it during the wrong merge', async () => {
    const f = await scenario({ pre: true, window: true, post: true });
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual([f.adaOld, f.adaNow, f.bea].sort());
  });

  it('erasing A leaves B’s record alone when nothing reached it in the window', async () => {
    const f = await scenario({ pre: true, post: true });
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual([f.adaOld, f.adaNow].sort());
  });

  /*
   * The redact blanks the record under B's id for A's sake, including B's own
   * copy. An upsert of B's record follows in delivery order so an inactive
   * member's record does not stay blank indefinitely. It is queued once,
   * however often the erasure event is read.
   */
  async function deliveries(ws: string, sinkId: string, memberId: string) {
    return t.db.tenant(ws, (tx) =>
      tx
        .select({
          id: schema.sinkDeliveries.id,
          action: schema.sinkDeliveries.action,
          eventId: schema.sinkDeliveries.eventId,
          sequence: schema.sinkDeliveries.sequence,
        })
        .from(schema.sinkDeliveries)
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, sinkId),
            eq(schema.sinkDeliveries.memberId, memberId),
          ),
        ),
    );
  }
  async function erasureEvent(ws: string) {
    const [event] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.outboundEvents.id })
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.redacted')),
    );
    return event?.id as string;
  }

  it('erasing A writes B’s own record back after redacting it, in order and once', async () => {
    const f = await scenario({ pre: true, window: true, post: true });
    await redacted(f.ws, f.sink.id, f.adaNow);
    const event = await erasureEvent(f.ws);
    const rows = await deliveries(f.ws, f.sink.id, f.bea);
    const redact = rows.find((r) => r.action === 'redact');
    const rewrite = rows.filter((r) => r.eventId === rewriteEventId(event, f.bea));
    expect(redact).toBeDefined();
    expect(rewrite).toHaveLength(1);
    expect(rewrite[0]?.action).toBe('upsert');
    expect(Number(rewrite[0]?.sequence)).toBeGreaterThan(Number(redact?.sequence));
    // Delivered in order: the upsert waits while the redact ahead of it is pending.
    const outcome = await deliverSink(t.db, f.ws, rewrite[0]?.id as string, {} as never);
    expect(outcome.status).toBe('retry_after');
    // Never for the erased member or the tombstone that died holding A's account.
    for (const id of [f.adaNow, f.adaOld])
      expect(
        (await deliveries(f.ws, f.sink.id, id)).filter(
          (r) => r.eventId === rewriteEventId(event, id),
        ),
      ).toEqual([]);
    // Reading the event again writes nothing new.
    await t.db.tenant(f.ws, async (tx) => {
      const [row] = await tx
        .select({ payload: schema.outboundEvents.payload })
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.id, event));
      const [sink] = await tx.select().from(schema.sinks).where(eq(schema.sinks.id, f.sink.id));
      const again = await enqueueSinkDeliveries(
        tx,
        {
          eventId: event,
          topic: 'member.redacted',
          payload: (row?.payload ?? {}) as Record<string, unknown>,
        },
        sink,
      );
      expect(again).toEqual([]);
    });
    expect(
      (await deliveries(f.ws, f.sink.id, f.bea)).filter(
        (r) => r.eventId === rewriteEventId(event, f.bea),
      ),
    ).toHaveLength(1);
  });

  it('a sink switched off gets the redact and no rewrite', async () => {
    const f = await scenario({ pre: true, window: true, post: true });
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { enabled: false }));
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toContain(f.bea);
    const event = await erasureEvent(f.ws);
    expect(
      (await deliveries(f.ws, f.sink.id, f.bea)).filter(
        (r) => r.eventId === rewriteEventId(event, f.bea),
      ),
    ).toEqual([]);
  });

  it('a sink whose filter no longer selects B gets the redact and no rewrite', async () => {
    const f = await scenario({ pre: true, window: true, post: true });
    await t.db.tenant(f.ws, (tx) => createTag(tx, { name: 'nobody-has-this' }));
    await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, {
        filter: { filter: { field: 'contact.tags', op: 'any_of', value: ['nobody-has-this'] } },
      } as never),
    );
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toContain(f.bea);
    const event = await erasureEvent(f.ws);
    expect(
      (await deliveries(f.ws, f.sink.id, f.bea)).filter(
        (r) => r.eventId === rewriteEventId(event, f.bea),
      ),
    ).toEqual([]);
  });

  it('the rewrite waits behind a redact in backoff, and B erased meanwhile skips it', async () => {
    const f = await scenario({ pre: true, window: true, post: true });
    await redacted(f.ws, f.sink.id, f.adaNow);
    const event = await erasureEvent(f.ws);
    const rows = await deliveries(f.ws, f.sink.id, f.bea);
    const redact = rows.find((r) => r.action === 'redact');
    const rewrite = rows.find((r) => r.eventId === rewriteEventId(event, f.bea));
    // The far side refused the redact once; it is retried in an hour.
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ attempts: 1, nextAttemptAt: new Date(Date.now() + 3_600_000), lastError: 'busy' })
        .where(eq(schema.sinkDeliveries.id, redact?.id as string)),
    );
    const waiting = await deliverSink(t.db, f.ws, rewrite?.id as string, {} as never);
    expect(waiting).toMatchObject({ status: 'retry_after' });
    // The redact lands, superseding B's older pending writes as its delivery
    // does; B is erased before the rewrite is attempted again.
    await t.db.tenant(f.ws, async (tx) => {
      await tx
        .update(schema.sinkDeliveries)
        .set({ status: 'sent', sentAt: new Date(), nextAttemptAt: null })
        .where(eq(schema.sinkDeliveries.id, redact?.id as string));
      await tx
        .update(schema.sinkDeliveries)
        .set({ status: 'skipped' })
        .where(
          and(
            eq(schema.sinkDeliveries.memberId, f.bea),
            eq(schema.sinkDeliveries.status, 'pending'),
            sql`${schema.sinkDeliveries.sequence} < ${redact?.sequence}`,
          ),
        );
    });
    await redactMember(t.db, f.ws, { memberId: f.bea, reason: 'erasure request' });
    const skipped = await deliverSink(t.db, f.ws, rewrite?.id as string, {} as never);
    expect(skipped).not.toMatchObject({ status: 'sent' });
    const [after] = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ status: schema.sinkDeliveries.status })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, rewrite?.id as string)),
    );
    expect(after?.status).toBe('skipped');
  });

  it('erasing B redacts B’s record and none of A’s', async () => {
    const f = await scenario({ pre: true, window: true, post: true });
    expect(await redacted(f.ws, f.sink.id, f.bea)).toEqual([f.bea]);
  });

  type Scenario = Awaited<ReturnType<typeof scenario>>;

  /** A title typed for A, split off to a member of its own. */
  async function splitCorrection(f: Scenario) {
    const fact = await t.db.tenant(f.ws, (tx) =>
      addIdentityFragment(tx, {
        memberId: f.adaNow,
        source: 'manual',
        field: 'title',
        value: 'typed for A',
        actor: by,
      }),
    );
    await tick();
    const link = await t.db.tenant(f.ws, async (tx) =>
      (
        await tx.execute<{ id: string }>(sql`
          select id from links
          where removed_at is null and ${fact.identityId}::uuid in (a_identity_id, b_identity_id)`)
      ).rows.map((row) => row.id),
    );
    expect(link).toHaveLength(1);
    await t.db.tenant(f.ws, (tx) =>
      unmergeLink(tx, link[0] as string, { by, reason: 'not theirs', allowPinned: true }),
    );
    const holder = await t.db.tenant(f.ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, fact.identityId));
      return row?.memberId as string;
    });
    expect(holder).not.toBe(f.adaNow);
    await tick();
    return holder;
  }

  const sent = (f: Scenario, memberId: string, title: string) =>
    t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values({
        sinkId: f.sink.id,
        eventId: crypto.randomUUID(),
        memberId,
        status: 'sent',
        sentAt: new Date(),
        farId: `far-${memberId}`,
        sentFields: { ocmgr_title: title },
      }),
    );

  it('erasing A redacts and rewrites the record of a member A’s correction was split off to', async () => {
    const f = await scenario({ pre: true, post: true });
    const holder = await splitCorrection(f);
    await sent(f, holder, 'typed for A');
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual([f.adaOld, f.adaNow, holder].sort());
    const event = await erasureEvent(f.ws);
    expect(
      (await deliveries(f.ws, f.sink.id, holder)).filter(
        (r) => r.eventId === rewriteEventId(event, holder),
      ),
    ).toHaveLength(1);
  });

  it('erasing A clears what the log of a later merge says of a member A’s correction passed through', async () => {
    const f = await scenario({ pre: true, post: true });
    const holder = await splitCorrection(f);
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, {
        memberId: holder,
        otherMemberId: f.bea,
        reason: 'moved on to the right person',
        actor: by,
      }),
    );
    expect(merged.memberId).toBe(f.bea);
    await tick();
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    // As versions up to 0.11 wrote it: the title, though only the survivor was sent.
    const [log] = await t.db.tenant(f.ws, (tx) =>
      tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: f.sink.id,
          eventId: crypto.randomUUID(),
          memberId: holder,
          action: 'merge',
          status: 'sent',
          sentAt: new Date(),
          sentFields: { jobtitle: 'typed for A' },
        })
        .returning({ id: schema.sinkDeliveries.id }),
    );
    // Nothing was sent of A under that member, so its record is left alone.
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).not.toContain(holder);
    const [after] = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ sent: schema.sinkDeliveries.sentFields })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, log?.id as string)),
    );
    expect(after?.sent).toEqual({});
  });

  for (const kind of ['tag', 'segment'] as const)
    for (const then of ['stays on B', 'moves on with B'] as const)
      it(`erasing A clears a ${kind} written during the wrong merge that ${then}, though first sent after the split`, async () => {
        const f = await scenario({
          during: async (tx, memberId) => {
            if (kind === 'tag') {
              await createTag(tx, { name: 'about A' });
              await tagMember(tx, { memberId, tag: 'about A', actor: by });
            } else {
              const segment = await createSegment(tx, { name: 'about A' });
              await addToSegment(tx, {
                segment: segment.id,
                memberIds: [memberId],
                actor: by,
              });
            }
          },
        });
        const property = `ocmgr_${kind}s`;
        const log = (memberId: string) =>
          t.db.tenant(f.ws, (tx) =>
            tx.insert(schema.sinkDeliveries).values({
              sinkId: f.sink.id,
              eventId: crypto.randomUUID(),
              memberId,
              status: 'sent',
              sentAt: new Date(),
              farId: `far-${memberId}`,
              sentFields: { [property]: 'about A' },
            }),
          );
        const copies = [f.bea];
        if (then === 'stays on B') await log(f.bea);
        else {
          const cleo = await t.db.tenant(f.ws, async (tx) =>
            seedIdentity(tx, await seedConnection(tx), { activity: 9 }),
          );
          await log(f.bea);
          await tick();
          const merged = await t.db.tenant(f.ws, (tx) =>
            mergeMembers(tx, {
              memberId: f.bea,
              otherMemberId: cleo.memberId,
              reason: 'the same person',
              actor: by,
            }),
          );
          expect(merged.memberId).toBe(cleo.memberId);
          await tick();
          await log(cleo.memberId);
          copies.push(cleo.memberId);
        }
        await tick();
        expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual(
          [f.adaOld, f.adaNow, ...copies].sort(),
        );
        const sentFields = await t.db.tenant(f.ws, (tx) =>
          tx.select({ sent: schema.sinkDeliveries.sentFields }).from(schema.sinkDeliveries),
        );
        expect(JSON.stringify(sentFields)).not.toContain('about A');
        // The holder's own record follows, without it.
        const holder = copies.at(-1) as string;
        const event = await erasureEvent(f.ws);
        expect(
          (await deliveries(f.ws, f.sink.id, holder)).filter(
            (r) => r.eventId === rewriteEventId(event, holder),
          ),
        ).toHaveLength(1);
      });

  /** Another member, with this tag of its own or none, and what the sink has of it. */
  const other = (f: Scenario, activity: number, tag?: string) =>
    t.db.tenant(f.ws, async (tx) => {
      const { memberId } = await seedIdentity(tx, await seedConnection(tx), { activity });
      if (tag !== undefined) await tagMember(tx, { memberId, tag, actor: by });
      return memberId;
    });
  const tagged = (f: Scenario, memberId: string) =>
    t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values({
        sinkId: f.sink.id,
        eventId: crypto.randomUUID(),
        memberId,
        status: 'sent',
        sentAt: new Date(),
        farId: `far-${memberId}`,
        sentFields: { ocmgr_tags: 'about A' },
      }),
    );
  const join = async (f: Scenario, from: string, into: string) => {
    await tick();
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, { memberId: from, otherMemberId: into, reason: 'the same', actor: by }),
    );
    expect(merged.memberId).toBe(into);
    await tick();
  };
  const taggedScenario = () =>
    scenario({
      during: async (tx, memberId) => {
        await createTag(tx, { name: 'about A' });
        await tagMember(tx, { memberId, tag: 'about A', actor: by });
      },
    });

  it('erasing A leaves alone what a member sent before B’s tag reached it', async () => {
    const f = await taggedScenario();
    await tagged(f, f.bea);
    const cleo = await other(f, 9);
    await sent(f, cleo, 'their own title');
    await join(f, f.bea, cleo);
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual([f.adaOld, f.adaNow, f.bea].sort());
  });

  it('erasing A leaves alone a member that brought the same tag of its own', async () => {
    const f = await taggedScenario();
    await tagged(f, f.bea);
    const cleo = await other(f, 9);
    const dora = await other(f, 1, 'about A');
    await tagged(f, dora);
    await join(f, f.bea, cleo);
    await join(f, dora, cleo);
    await tagged(f, cleo);
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual(
      [f.adaOld, f.adaNow, f.bea, cleo].sort(),
    );
  });

  it('erasing A clears B’s old record when its tag waits behind the same one of somebody else', async () => {
    const f = await taggedScenario();
    await tagged(f, f.bea);
    const cleo = await other(f, 9, 'about A');
    await join(f, f.bea, cleo);
    await tagged(f, cleo);
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual([f.adaOld, f.adaNow, f.bea].sort());
  });

  it('erasing A leaves B’s record alone for a tag that B had before the merge', async () => {
    const f = await scenario({ pre: true, post: true, before: 'about B' });
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual([f.adaOld, f.adaNow].sort());
  });

  it('leaves the record of that member alone when it was first sent after the erasure decided', async () => {
    const f = await scenario({ pre: true, post: true });
    const holder = await splitCorrection(f);
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    // An older version left it half done, and it is run again later.
    await expect(
      redactMember(halfErased(t.db), f.ws, { memberId: f.adaNow, reason: 'erasure request' }),
    ).rejects.toThrow('stopped between the two');
    await tick();
    await sent(f, holder, 'their own title');
    await tick();
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual([f.adaOld, f.adaNow].sort());
  });

  it('erasing A a second time leaves the record of that member alone', async () => {
    const f = await scenario({ pre: true, post: true });
    const holder = await splitCorrection(f);
    await sent(f, holder, 'typed for A');
    await redacted(f.ws, f.sink.id, f.adaNow);
    const first = (await deliveries(f.ws, f.sink.id, holder)).filter((r) => r.action === 'redact');
    expect(first).toHaveLength(1);
    await tick();
    await redacted(f.ws, f.sink.id, f.adaNow);
    const events = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ id: schema.outboundEvents.id })
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'member.redacted')),
    );
    expect(events).toHaveLength(2);
    expect(
      (await deliveries(f.ws, f.sink.id, holder)).filter((r) => r.action === 'redact'),
    ).toEqual(first);
  });

  it('queues B’s own record behind the redact though the filter names a deleted tag', async () => {
    const f = await scenario({ pre: true, window: true, post: true });
    await t.db.tenant(f.ws, async (tx) => {
      await createTag(tx, { name: 'gone' });
      await updateSink(tx, f.sink.id, {
        filter: { filter: { field: 'contact.tags', op: 'none_of', value: ['gone'] } },
      });
      await deleteTag(tx, { tag: 'gone', actor: by });
    });
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual([f.adaOld, f.adaNow, f.bea].sort());
    const event = await erasureEvent(f.ws);
    expect(
      (await deliveries(f.ws, f.sink.id, f.bea)).filter(
        (r) => r.eventId === rewriteEventId(event, f.bea),
      ),
    ).toHaveLength(1);
  });

  it('a filter naming a deleted tag holds up neither its own erasures nor another sink', async () => {
    const f = await scenario({ pre: true, post: true });
    const other = await t.db.tenant(f.ws, async (tx) => {
      const [original] = await tx
        .select({ connectionId: schema.sinks.connectionId })
        .from(schema.sinks)
        .where(eq(schema.sinks.id, f.sink.id));
      await createTag(tx, { name: 'vip' });
      const created = await createSink(tx, {
        name: 'Second',
        mapping: 'hubspot',
        connectionId: original?.connectionId as string,
        filter: { filter: { field: 'contact.tags', op: 'any_of', value: ['vip'] } },
      });
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, created.id));
      return created.id;
    });
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values({
        sinkId: other,
        eventId: crypto.randomUUID(),
        memberId: f.adaNow,
        status: 'sent',
        sentAt: new Date(),
        farId: 'far-second',
      }),
    );
    await t.db.tenant(f.ws, (tx) => deleteTag(tx, { tag: 'vip', actor: by }));
    const bea = async (sink: string) =>
      (await deliveries(f.ws, sink, f.bea)).filter((r) => r.action === 'upsert').length;
    const before = await bea(f.sink.id);
    await t.db.tenant(f.ws, (tx) =>
      recordEvents(tx, [
        { topic: 'member.updated', data: { member_id: f.bea, changed: ['title'] } },
      ]),
    );
    expect(await redacted(f.ws, f.sink.id, f.adaNow)).toEqual([f.adaOld, f.adaNow].sort());
    expect(
      (await deliveries(f.ws, other, f.adaNow)).filter((r) => r.action === 'redact'),
    ).toHaveLength(1);
    expect(await bea(f.sink.id)).toBeGreaterThan(before);
    // What it missed is read once somebody mends the filter.
    expect(await bea(other)).toBe(0);
    await t.db.tenant(f.ws, (tx) => updateSink(tx, other, { filter: {} }));
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    expect(await bea(other)).toBeGreaterThan(0);
  });
});
