import { GenericConfig, mapGenericPayload } from '@ocmgr/connector-generic';
import { schema } from '@ocmgr/db';
import { installRegistry } from '@ocmgr/telemetry';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { STOPPED_DELIVERY } from '../src/constants.js';
import {
  type InboundPrepare,
  mergeInboundFetch,
  recordInbound,
  replayInbound,
} from '../src/inbound.js';
import { createTag } from '../src/labels.js';
import { redactMember } from '../src/redact.js';
import { mergeFixture, mergeSnapshot, runMergeJobs } from './inbound-merge-fixture.js';

function gate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
describe.skipIf(databaseUrl() === null)('merged inbound receipts', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function native(n = 2) {
    const f = await mergeFixture(t, n);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'fixture-merge', mapping: 'fixture-mapper' } })
        .where(eq(schema.connections.id, f.connectionId)),
    );
    const prepare: InboundPrepare = async ({ row, runId }) => ({
      page: mapGenericPayload(
        {
          connectionId: f.connectionId,
          ingestRunId: runId,
          config: GenericConfig.parse({}),
          credentials: {},
          now: () => row.observedAt.toISOString(),
        },
        row.payload,
      ),
    });
    return { ...f, prepare };
  }

  it('matches single rows, topics, run counts and exact per-receipt effects with fewer statements', async () => {
    const single = await mergeFixture(t, 8, 2000);
    const merged = await mergeFixture(t, 8, 2000);
    const dispatch = vi.fn(async () => {});
    const a = await runMergeJobs(t, single, 'off');
    const b = await runMergeJobs(t, merged, 'on', { dispatch });
    expect(a.outcomes.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(b.outcomes.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const { receipts: ar, ...as } = await mergeSnapshot(t, single.ws);
    const { receipts: br, ...bs } = await mergeSnapshot(t, merged.ws);
    expect(bs).toEqual(as);
    expect(bs.runs).toHaveLength(8);
    const identities = await t.db.tenant(merged.ws, (tx) => tx.select().from(schema.identities));
    for (const [index, id] of merged.ids.entries()) {
      const receipt = br.find((r) => r.id === id);
      const account = identities.find(
        (i) => i.externalId === (index % 2 === 0 ? `id:person-${index / 2}` : `id:new-${index}`),
      );
      expect(receipt?.effects?.touchedIdentityIds).toEqual([account?.id]);
      expect(receipt?.effects?.activityIds).toHaveLength(2);
      expect(receipt?.effects?.identityIds).toHaveLength(index % 2);
      expect(receipt?.dispatchedAt).not.toBeNull();
    }
    expect(ar.every((r) => r.dispatchedAt)).toBe(true);
    // A wide margin for future semantic checks, but rules out eight single
    // commits masquerading as a batch. The structural assertions prove the path.
    expect(b.statements.length).toBeLessThan(a.statements.length * 0.6);
    // Docker measurement: N=8 used 101 statements (12.625/delivery, displayed
    // as 12.63 by the experiment). Allow ceil(101 * 1.25) = 127 in total.
    expect(b.statements.length).toBeLessThanOrEqual(127);
    expect(b.statements.filter((s) => /insert into "ingest_runs"/.test(s.text))).toHaveLength(1);
    expect(
      b.statements.filter((s) => /insert into "?activity_events"?\s/.test(s.text)),
    ).toHaveLength(1);
  });

  it('marks only the late webhook in a merged batch with an equally old push', async () => {
    // The fixture alternates live deliveries and historical pushes.
    const f = await mergeFixture(t, 2);
    const dispatch = vi.fn(async () => {});
    await runMergeJobs(t, f, 'on', { dispatch }, { now: () => new Date(Date.now() + 7200000) });
    expect(dispatch).toHaveBeenCalledOnce();
    const { runs } = await mergeSnapshot(t, f.ws);
    expect(runs.find((r) => r.kind === 'webhook')?.counts.partialRead).toBe(1);
    expect(runs.find((r) => r.kind === 'push')?.counts).not.toHaveProperty('partialRead');
  });

  it('keeps healthy prepared receipts when a sibling mapper fails', async () => {
    const f = await native(3);
    const prepare = vi.fn<InboundPrepare>(async (input) => {
      if (input.row.id === f.ids[1]) throw new Error('mapping failed');
      return f.prepare(input);
    });
    const dispatch = vi.fn(async () => {});
    const { outcomes } = await runMergeJobs(t, f, 'on', { prepare, dispatch });
    expect(outcomes.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(prepare.mock.calls.map(([p]) => p.row.id)).toEqual(f.ids);
    expect(dispatch).toHaveBeenCalledOnce();
    const snapshot = await mergeSnapshot(t, f.ws);
    expect(snapshot.activityCount).toBe(4);
    expect(snapshot.receipts.find((r) => r.id === f.ids[1])?.status).toBe('failed');
  });

  it('isolates mutable piece stores from sibling preparations and the persisted baseline', async () => {
    const f = await native();
    const siblingValues: unknown[] = [];
    const prepare: InboundPrepare = async (input) => {
      const result = await f.prepare(input);
      if (!input.pieceStore) throw new Error('missing store');
      if (input.row.id === f.ids[0]) input.pieceStore.changed = true;
      else siblingValues.push(input.pieceStore.changed);
      return { page: { ...result.page, pieceStore: input.pieceStore } };
    };
    const done = await mergeInboundFetch(t.db, f.ws, f.ids, {
      deadline: Date.now() + 20_000,
      now: () => new Date(),
      prepare,
      dispatch: async () => {},
    });
    expect(done.size).toBe(0);
    expect(siblingValues).toEqual([undefined]);
    const { outcomes } = await runMergeJobs(t, { ...f, ids: f.ids.slice(0, 1) }, 'off', {
      prepare,
    });
    expect(outcomes[0]?.status).toBe('fulfilled');
    const store = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.pieceStore).where(eq(schema.pieceStore.connectionId, f.connectionId)),
    );
    expect(store).toContainEqual(expect.objectContaining({ key: 'changed', value: true }));
  });

  it('rolls a poison commit back and fails only the poison receipt', async () => {
    const f = await native(3);
    const prepare: InboundPrepare = async (input) => {
      const result = await f.prepare(input);
      if (input.row.id === f.ids[1] && result.page.activities[0])
        result.page.activities[0].occurredAt = 'invalid';
      return result;
    };
    const { outcomes } = await runMergeJobs(t, f, 'on', { prepare });
    expect(outcomes.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    const snapshot = await mergeSnapshot(t, f.ws);
    expect(snapshot.activityCount).toBe(4);
    expect(snapshot.runs).toHaveLength(2);
    expect(snapshot.receipts.find((r) => r.id === f.ids[1])?.status).toBe('failed');
  });

  it('falls back on a busy member and defers only its receipt', async () => {
    const f = await mergeFixture(t, 2);
    const [person] = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'id:person-0')),
    );
    if (!person) throw new Error('missing person');
    const acquired = gate();
    const release = gate();
    const holder = t.db.tenant(f.ws, async (tx) => {
      await tx
        .select()
        .from(schema.members)
        .where(eq(schema.members.id, person.memberId))
        .for('update');
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    const enqueue = vi.fn(async () => null);
    try {
      const result = await runMergeJobs(t, f, 'on', {}, { enqueue });
      expect(result.outcomes.every((r) => r.status === 'fulfilled')).toBe(true);
      const state = await mergeSnapshot(t, f.ws);
      expect(state.receipts.find((r) => r.id === f.ids[0])).toMatchObject({
        status: 'received',
        effects: null,
      });
      expect(state.receipts.find((r) => r.id === f.ids[0])?.nextAttemptAt).not.toBeNull();
      expect(state.receipts.find((r) => r.id === f.ids[1])?.status).toBe('processed');
      expect(enqueue).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await holder;
    }
  });

  it('attributes erasure only to the receipt that named the member, including repeats', async () => {
    const f = await mergeFixture(t, 2);
    await runMergeJobs(t, f, 'on');
    const [person] = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'id:person-0')),
    );
    if (!person) throw new Error('missing person');
    await redactMember(t.db, f.ws, {
      memberId: person.memberId,
      reason: 'Merged receipt attribution',
    });
    const { receipts } = await mergeSnapshot(t, f.ws);
    expect(receipts.find((r) => r.id === f.ids[0])?.payload).toBeNull();
    expect(receipts.find((r) => r.id === f.ids[1])?.payload).not.toBeNull();
  });

  it('counts erased drops on their own run and cleans only that transport', async () => {
    const f = await native();
    const [person] = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'id:person-0')),
    );
    if (!person) throw new Error('missing person');
    // A new opaque native receipt after erasure can still map to the old
    // account. The original standard push has already been redacted.
    await redactMember(t.db, f.ws, { memberId: person.memberId, reason: 'Before merged prepare' });
    const receipt = await t.db.tenant(f.ws, (tx) =>
      recordInbound(tx, {
        connectionId: f.connectionId,
        raw: Buffer.from('{"opaque":"erased-account"}'),
        verified: true,
      }),
    );
    f.ids[0] = receipt.inbound_event_id;
    const prepare: InboundPrepare = async (input) =>
      input.row.id !== f.ids[0]
        ? f.prepare(input)
        : {
            page: {
              fragments: [
                {
                  source: 'generic',
                  connectionId: f.connectionId,
                  externalId: 'id:person-0',
                  field: 'name',
                  value: 'Erased',
                  verified: false,
                  observedAt: input.row.observedAt.toISOString(),
                  ingestRunId: input.runId,
                },
              ],
              activities: [],
            },
          };
    const dispatch = vi.fn(async () => {});
    await runMergeJobs(t, f, 'on', { prepare, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const snapshot = await mergeSnapshot(t, f.ws);
    expect(snapshot.runs.map((r) => r.counts.erasedDropped).sort()).toEqual([0, 1]);
    expect(snapshot.receipts.find((r) => r.id === f.ids[0])?.payload).toBeNull();
    expect(snapshot.receipts.find((r) => r.id === f.ids[1])?.payload).not.toBeNull();
  });

  it('holds every automatic receipt when paused during concurrent preparation', async () => {
    const f = await native();
    const ready = gate();
    const release = gate();
    let calls = 0;
    const prepare: InboundPrepare = async (input) => {
      if (++calls === 2) ready.resolve();
      await release.promise;
      return f.prepare(input);
    };
    const running = runMergeJobs(t, f, 'on', { prepare });
    await ready.promise;
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, f.connectionId)),
    );
    release.resolve();
    expect((await running).outcomes.every((r) => r.status === 'fulfilled')).toBe(true);
    const state = await mergeSnapshot(t, f.ws);
    expect(state.activityCount).toBe(0);
    expect(state.runs).toEqual([]);
    expect(state.receipts.every((r) => r.error === STOPPED_DELIVERY && r.effects === null)).toBe(
      true,
    );
  });

  it('recovers independently after commit when combined dispatch fails', async () => {
    const f = await mergeFixture(t, 2);
    const dispatch = vi.fn(async () => {
      throw new Error('queue unavailable');
    });
    expect(
      (await runMergeJobs(t, f, 'on', { dispatch })).outcomes.every((r) => r.status === 'rejected'),
    ).toBe(true);
    const before = await mergeSnapshot(t, f.ws);
    expect(before.runs).toHaveLength(2);
    expect(before.receipts.every((r) => r.effects && !r.dispatchedAt)).toBe(true);
    expect((await runMergeJobs(t, f, 'on')).outcomes.every((r) => r.status === 'fulfilled')).toBe(
      true,
    );
    const after = await mergeSnapshot(t, f.ws);
    expect(after.activityCount).toBe(before.activityCount);
    expect(after.outboundCount).toBe(before.outboundCount);
    expect(after.runs).toEqual(before.runs);
    expect(after.receipts.every((r) => r.dispatchedAt)).toBe(true);
  });

  it('records a bounded metric reason when a shared account prevents a merge', async () => {
    const f = await native();
    const metric = vi.fn();
    const remove = installRegistry({ record: metric, observe: () => () => {} });
    try {
      const prepare: InboundPrepare = async (input) => {
        const result = await f.prepare(input);
        for (const fragment of result.page.fragments) fragment.externalId = 'same-account';
        for (const activity of result.page.activities) activity.identityExternalId = 'same-account';
        return result;
      };
      await runMergeJobs(t, f, 'on', { prepare });
      expect(metric).toHaveBeenCalledWith('datum.inbound.merge.fallbacks', 1, {
        reason: 'merge_overlap',
      });
    } finally {
      remove();
    }
  });
  it('admits in fetch order without leaking rejected resources, effects or runs into the merge', async () => {
    const f = await native(3);
    const metric = vi.fn();
    const remove = installRegistry({ record: metric, observe: () => () => {} });
    try {
      const prepare = vi.fn<InboundPrepare>(async (input) => {
        const result = await f.prepare(input);
        // Receipts 0 and 1 share an account; receipt 2 shares nothing.
        if (f.ids.indexOf(input.row.id) < 2) {
          for (const fragment of result.page.fragments) fragment.externalId = 'same-account';
          for (const activity of result.page.activities)
            activity.identityExternalId = 'same-account';
        }
        if (input.row.id === f.ids[0] && result.page.fragments[0])
          // This rejected page also names receipt 2's account. Rejection must
          // reserve none of its keys, or receipt 2 would be incorrectly excluded.
          result.page.fragments.push({
            ...result.page.fragments[0],
            externalId: 'id:person-1',
          });
        return result;
      });
      // Deliberately differs from insertion order: receipt 1 must win over 0.
      const fetched = [f.ids[1], f.ids[0], f.ids[2]] as string[];
      const done = await mergeInboundFetch(t.db, f.ws, fetched, {
        deadline: Date.now() + 20_000,
        now: () => new Date(),
        prepare,
        dispatch: async () => {},
      });
      expect([...done].sort()).toEqual([f.ids[1], f.ids[2]].sort());
      expect(
        metric.mock.calls.filter(([name]) => name === 'datum.inbound.merge.fallbacks'),
      ).toEqual([['datum.inbound.merge.fallbacks', 1, { reason: 'merge_overlap' }]]);
      expect(metric).toHaveBeenCalledWith('datum.inbound.merge.size', 2, {});
      const before = await mergeSnapshot(t, f.ws);
      expect(before.runs).toHaveLength(2);
      expect(before.activityCount).toBe(4);
      expect(before.receipts.find((r) => r.id === f.ids[0])).toMatchObject({
        status: 'received',
        ingestRunId: null,
        effects: null,
        dispatchedAt: null,
      });
      const identities = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.identities));
      const external = new Map(identities.map((i) => [i.id, i.externalId]));
      const activities = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.activityEvents));
      for (const index of [1, 2]) {
        const receipt = before.receipts.find((r) => r.id === f.ids[index]);
        expect(receipt?.effects?.touchedIdentityIds?.map((id) => external.get(id))).toEqual([
          index === 1 ? 'same-account' : 'id:person-1',
        ]);
        const own = activities.filter((a) => a.ingestRunId === receipt?.ingestRunId);
        expect(own).toHaveLength(2);
        expect(own.map((a) => a.id).sort()).toEqual(receipt?.effects?.activityIds.slice().sort());
      }
      // The normal coordinator sees recovered admitted receipts and executes
      // only the rejected receipt through process.run/prepare a second time.
      prepare.mockClear();
      const { outcomes } = await runMergeJobs(t, { ...f, ids: fetched }, 'on', { prepare });
      expect(outcomes.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(prepare.mock.calls.map(([input]) => input.row.id)).toEqual([f.ids[0]]);
      const after = await mergeSnapshot(t, f.ws);
      expect(after.runs).toHaveLength(3);
      expect(after.receipts.every((r) => r.effects && r.dispatchedAt)).toBe(true);
      expect(
        metric.mock.calls.filter(([name]) => name === 'datum.inbound.merge.fallbacks'),
      ).toHaveLength(1);
    } finally {
      remove();
    }
  });
  it('keeps replay attribution even when every fact deduplicates', async () => {
    const f = await mergeFixture(t, 2);
    await runMergeJobs(t, f, 'on');
    const before = await mergeSnapshot(t, f.ws);
    const ids: string[] = [];
    for (const id of f.ids)
      ids.push((await t.db.tenant(f.ws, (tx) => replayInbound(tx, id))).inbound_event_id);
    const dispatch = vi.fn(async () => {});
    await runMergeJobs(t, { ...f, ids }, 'on', { dispatch });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const after = await mergeSnapshot(t, f.ws);
    expect(after.activityCount).toBe(before.activityCount);
    expect(after.outboundCount).toBe(before.outboundCount);
    expect(after.runs.filter((r) => r.counts.partialRead)).toHaveLength(ids.length);
    for (const [i, id] of ids.entries()) {
      const original = before.receipts.find((r) => r.id === f.ids[i]);
      const replay = after.receipts.find((r) => r.id === id);
      expect(replay?.effects?.activityIds).toEqual([]);
      expect(replay?.effects?.identityIds).toEqual([]);
      expect(replay?.effects?.touchedIdentityIds).toEqual(original?.effects?.touchedIdentityIds);
    }
  });

  it('keeps label-only attribution, label actors, threads and events per page', async () => {
    const f = await native();
    await t.db.tenant(f.ws, (tx) => createTag(tx, { name: 'participant' }));
    const prepare: InboundPrepare = async (input) => {
      const result = await f.prepare(input);
      const index = f.ids.indexOf(input.row.id);
      const externalId = result.page.fragments[0]?.externalId;
      if (!externalId) throw new Error('missing fragment');
      result.page.labels = [
        { kind: 'tag', externalId, key: 'participant' },
        { kind: 'tag', externalId: `id:person-${10 + index}`, key: 'participant' },
        ...(index === 0 ? [{ kind: 'tag' as const, externalId, key: 'team' }] : []),
      ];
      result.page.threads = [
        {
          threadRef: `thread-${index}`,
          title: 'Thread',
          url: null,
          answeredAt: null,
          answerCount: 0,
          origin: 'site',
          postedAt: '2026-11-01T12:00:00Z',
          rootExternalId: externalId,
          source: 'tightknit',
        },
      ];
      result.page.events = [
        {
          externalId: `event-${index}`,
          threadRef: `event-thread-${index}`,
          title: 'Community event',
          startsAt: '2026-11-01T12:00:00Z',
          endsAt: null,
          timezone: null,
          venue: 'online',
          platform: null,
          url: null,
          status: 'scheduled',
        },
      ];
      return result;
    };
    const dispatch = vi.fn(async () => {});
    await runMergeJobs(t, f, 'on', { prepare, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const snapshot = await mergeSnapshot(t, f.ws);
    await t.db.tenant(f.ws, async (tx) => {
      const identities = await tx.select().from(schema.identities);
      const external = new Map(identities.map((i) => [i.id, i.externalId]));
      for (const [index, id] of f.ids.entries()) {
        const receipt = snapshot.receipts.find((r) => r.id === id);
        expect(receipt?.effects?.touchedIdentityIds?.map((id) => external.get(id)).sort()).toEqual(
          [index === 0 ? 'id:person-0' : 'id:new-1', `id:person-${10 + index}`].sort(),
        );
        const tags = await tx
          .select()
          .from(schema.memberTags)
          .where(eq(schema.memberTags.createdById, receipt?.ingestRunId ?? ''));
        expect(tags).toHaveLength(1);
      }
      expect(await tx.select().from(schema.threadFacts)).toHaveLength(2);
      expect(await tx.select().from(schema.communityEvents)).toHaveLength(2);
    });
    expect(snapshot.runs.map((r) => r.counts.reservedTeamTags ?? 0).sort()).toEqual([0, 1]);
  });

  it('does no prepare or commit after the merge budget has expired', async () => {
    const f = await native();
    const prepare = vi.fn(f.prepare);
    const dispatch = vi.fn(async () => {});
    const done = await mergeInboundFetch(t.db, f.ws, f.ids, {
      deadline: Date.now() - 1,
      now: () => new Date(),
      prepare,
      dispatch,
    });
    expect(done.size).toBe(0);
    expect(prepare).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect((await mergeSnapshot(t, f.ws)).runs).toEqual([]);
    expect(
      (await runMergeJobs(t, f, 'off', { prepare: f.prepare })).outcomes.every(
        (r) => r.status === 'fulfilled',
      ),
    ).toBe(true);
  });
  it('attributes a thread-only root author without assigning another receipt its account', async () => {
    const f = await native();
    const prepare: InboundPrepare = async (input) => {
      const index = f.ids.indexOf(input.row.id);
      return {
        page: {
          fragments: [],
          activities: [],
          threads: [
            {
              threadRef: `only-${index}`,
              title: 'Root',
              url: null,
              answeredAt: null,
              answerCount: 0,
              origin: 'site',
              postedAt: '2026-11-01T12:00:00Z',
              rootExternalId: `id:person-${10 + index}`,
              source: 'tightknit',
            },
          ],
        },
      };
    };
    const dispatch = vi.fn(async () => {});
    await runMergeJobs(t, f, 'on', { prepare, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const identities = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.identities));
    const first = identities.find((i) => i.externalId === 'id:person-10');
    const second = identities.find((i) => i.externalId === 'id:person-11');
    if (!first || !second) throw new Error('missing roots');
    const state = await mergeSnapshot(t, f.ws);
    expect(state.receipts.find((r) => r.id === f.ids[0])?.effects?.touchedIdentityIds).toEqual([
      first.id,
    ]);
    expect(state.receipts.find((r) => r.id === f.ids[1])?.effects?.touchedIdentityIds).toEqual([
      second.id,
    ]);
    await redactMember(t.db, f.ws, { memberId: first.memberId, reason: 'Thread-only receipt' });
    const erased = await mergeSnapshot(t, f.ws);
    expect(erased.receipts.find((r) => r.id === f.ids[0])?.payload).toBeNull();
    expect(erased.receipts.find((r) => r.id === f.ids[1])?.payload).not.toBeNull();
  });
});
