/**
 * Label-bearing ingest pages share the graph fence (ADR 0053).
 *
 * A page that carries tags, segment assignments or custom values used to take
 * the graph fence exclusive, so a CSV or Slack-export import with a label column
 * queued every other ingest in the workspace behind each of its pages. Labels
 * now apply under the held fence: member rows are locked by the page. Creating
 * or changing definitions, including broken-filter markers, throws
 * SegmentDefinitionWrite so the page retries exclusive before definition writes.
 */
import { randomBytes } from 'node:crypto';
import type { IdentityFragment, LabelAssertion } from '@ocmgr/core';
import {
  type GraphFenceMode,
  lockWorkspace,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  createSegment,
  createTag,
  defineCustomField,
  deleteTag,
  redactMember,
  segmentStatus,
} from '../src/index.js';
import { ingest } from '../src/ingest.js';
import { ingestTransaction, SegmentDefinitionWrite } from '../src/ingest-transaction.js';
import { BROKEN_FILTER_AT } from '../src/segment-membership.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe.skipIf(databaseUrl() === null)('label pages under the shared graph fence', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEY', `base64:${randomBytes(32).toString('base64')}`);
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });

  async function setup() {
    const ws = await seedWorkspace(h.system);
    const data = await h.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connectionId);
      return { connectionId, runId };
    });
    return { ws, ...data };
  }

  function labelled(
    p: { connectionId: string; runId: string },
    externalId: string,
    labels: Omit<LabelAssertion, 'externalId'>[],
  ) {
    const fragments: IdentityFragment[] = [
      {
        connectionId: p.connectionId,
        ingestRunId: p.runId,
        source: 'github',
        externalId,
        field: 'handle',
        value: externalId,
        verified: false,
        observedAt: '2026-09-01T00:00:00Z',
      },
    ];
    return {
      connectionId: p.connectionId,
      ingestRunId: p.runId,
      activities: [],
      fragments,
      labels: labels.map((l) => ({ ...l, externalId })),
      deferDerived: true,
    };
  }

  const LABELS: Omit<LabelAssertion, 'externalId'>[] = [
    { kind: 'tag', key: 'champion' },
    { kind: 'segment', key: 'Imported VIPs' },
    { kind: 'custom', key: 'plan', value: 'pro' },
  ];

  async function shared(tx: TenantTx) {
    await tx.execute(sql`set local lock_timeout = '10s'`);
    await lockVault(tx, 'shared');
    await lockWorkspace(tx, 'shared');
  }
  async function pidOf(tx: TenantTx) {
    return (
      (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ?? 0
    );
  }
  async function waiting(pid: number, advisory: boolean) {
    await vi.waitFor(
      async () => {
        const result = await h.superuser.query(
          'select locktype from pg_locks where pid=$1 and not granted',
          [pid],
        );
        expect(result.rows.length).toBeGreaterThan(0);
        expect(result.rows.some((r) => r.locktype === 'advisory')).toBe(advisory);
      },
      { timeout: 5000, interval: 20 },
    );
  }

  async function labelsOf(ws: string) {
    return h.db.tenant(ws, async (tx) => {
      const handles = new Map(
        (
          await tx
            .select({
              memberId: schema.identities.memberId,
              externalId: schema.identities.externalId,
            })
            .from(schema.identities)
        ).map((r) => [r.memberId, r.externalId]),
      );
      const name = (memberId: string) => handles.get(memberId) ?? memberId;
      const tagged = await tx
        .select({ memberId: schema.memberTags.memberId })
        .from(schema.memberTags);
      const segmented = await tx
        .select({ memberId: schema.segmentMemberships.memberId })
        .from(schema.segmentMemberships)
        .where(isNull(schema.segmentMemberships.leftAt));
      const values = await tx
        .select({ memberId: schema.memberCustomValues.memberId })
        .from(schema.memberCustomValues);
      return {
        tags: (await tx.select().from(schema.tags)).length,
        segments: (await tx.select().from(schema.segments)).length,
        fields: (await tx.select().from(schema.customFields)).length,
        tagged: tagged.map((r) => name(r.memberId)).sort(),
        segmented: segmented.map((r) => name(r.memberId)).sort(),
        valued: values.map((r) => name(r.memberId)).sort(),
      };
    });
  }

  it('commits a second member’s labels while the first page is still open', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, async (tx) => {
      await createTag(tx, { name: 'champion', actor: userActor });
      await createSegment(tx, { name: 'Imported VIPs', actor: userActor });
      await defineCustomField(tx, { key: 'plan' });
    });
    const wrote = gate(),
      release = gate();
    const first = h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingest(tx, labelled(p, 'ada', LABELS));
      wrote.release();
      await release.promise;
    });
    try {
      await Promise.race([wrote.promise, first]);
      // Before the first page commits: no fence, no member row, no definition row to wait on.
      await h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        await ingest(tx, labelled(p, 'bob', LABELS));
      });
      release.release();
      await first;
      expect(await labelsOf(p.ws)).toEqual({
        tags: 1,
        segments: 1,
        fields: 1,
        tagged: ['ada', 'bob'],
        segmented: ['ada', 'bob'],
        valued: ['ada', 'bob'],
      });
    } finally {
      release.release();
      await Promise.allSettled([first]);
    }
  });

  it('serializes discovery even when pages request definitions in opposite orders', async () => {
    const p = await setup();
    const attempted = gate();
    let attempts = 0;
    const modes: GraphFenceMode[][] = [[], []];
    const run = (index: number, externalId: string, labels: typeof LABELS) =>
      ingestTransaction(h.db, p.ws, async (tx, mode) => {
        modes[index]?.push(mode);
        await tx.execute(sql`set local lock_timeout = '10s'`);
        await lockVault(tx, 'shared');
        await lockWorkspace(tx, mode);
        if (mode === 'shared') {
          // Both shared transactions start before either can retry exclusive.
          attempts += 1;
          if (attempts === 2) attempted.release();
          await attempted.promise;
        }
        return ingest(tx, labelled(p, externalId, labels));
      });
    await Promise.all([run(0, 'ada', LABELS), run(1, 'bob', [...LABELS].reverse())]);
    expect(modes).toEqual([
      ['shared', 'exclusive'],
      ['shared', 'exclusive'],
    ]);
    expect(await labelsOf(p.ws)).toEqual({
      tags: 1,
      segments: 1,
      fields: 1,
      tagged: ['ada', 'bob'],
      segmented: ['ada', 'bob'],
      valued: ['ada', 'bob'],
    });
  });

  it.each(LABELS)('rolls back shared discovery of a $kind before retrying', async (label) => {
    const p = await setup();
    await expect(
      h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        await ingest(tx, labelled(p, 'ada', [label]));
      }),
    ).rejects.toBeInstanceOf(SegmentDefinitionWrite);
    expect(await labelsOf(p.ws)).toEqual({
      tags: 0,
      segments: 0,
      fields: 0,
      tagged: [],
      segmented: [],
      valued: [],
    });
  });

  it('retries tag revival even without any saved filters', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, async (tx) => {
      await createTag(tx, { name: 'champion' });
      await deleteTag(tx, { tag: 'champion' });
    });
    const modes: GraphFenceMode[] = [];
    await ingestTransaction(h.db, p.ws, async (tx, mode) => {
      modes.push(mode);
      await lockVault(tx, 'shared');
      await lockWorkspace(tx, mode);
      await ingest(tx, labelled(p, 'ada', [{ kind: 'tag', key: 'champion' }]));
    });
    expect(modes).toEqual(['shared', 'exclusive']);
    expect((await labelsOf(p.ws)).tagged).toEqual(['ada']);
  });

  it('retries a custom-field subject upgrade before changing the definition', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, (tx) => defineCustomField(tx, { key: 'plan' }));
    await expect(
      h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        await defineCustomField(tx, { key: 'plan', subject: 'both' });
      }),
    ).rejects.toBeInstanceOf(SegmentDefinitionWrite);
    expect(await h.db.tenant(p.ws, (tx) => tx.select().from(schema.customFields))).toMatchObject([
      { subject: 'member' },
    ]);
    const modes: GraphFenceMode[] = [];
    await ingestTransaction(h.db, p.ws, async (tx, mode) => {
      modes.push(mode);
      await lockWorkspace(tx, mode);
      await defineCustomField(tx, { key: 'plan', subject: 'both' });
    });
    expect(modes).toEqual(['shared', 'exclusive']);
    expect(await h.db.tenant(p.ws, (tx) => tx.select().from(schema.customFields))).toMatchObject([
      { subject: 'both' },
    ]);
  });

  it('skips imported team labels while retaining shared segment membership', async () => {
    const p = await setup();
    const segment = await h.db.tenant(p.ws, async (tx) => {
      await createTag(tx, { name: 'team' });
      return createSegment(tx, { name: 'Everyone' });
    });
    await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      const result = await ingest(
        tx,
        labelled(p, 'ada', [
          { kind: 'segment', key: 'Everyone' },
          { kind: 'tag', key: ' TEAM ' },
        ]),
      );
      expect(result.labels).toMatchObject({ tags: 0, reservedTeamTags: 1 });
    });
    await h.db.tenant(p.ws, async (tx) => {
      expect(await segmentStatus(tx, segment.id)).toMatchObject({
        memberCount: 1,
        teamExcluded: 0,
      });
      expect(await tx.select().from(schema.segmentMemberships)).toMatchObject([
        { kind: 'explicit', leftAt: null },
      ]);
      const [member] = await tx.select().from(schema.members);
      expect(member?.derivedDirtyAt).toBeInstanceOf(Date);
    });
  });

  it('promotes a filter membership to both under the member lock without rewriting its entry', async () => {
    const p = await setup();
    const segment = await h.db.tenant(p.ws, async (tx) => {
      await defineCustomField(tx, { key: 'plan' });
      return createSegment(tx, {
        name: 'Pro',
        definition: { filter: { field: 'contact.custom.plan', op: 'is', value: 'pro' } },
      });
    });
    await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingest(tx, labelled(p, 'ada', [{ kind: 'custom', key: 'plan', value: 'pro' }]));
    });
    const before = await h.db.tenant(p.ws, (tx) => tx.select().from(schema.segmentMemberships));
    expect(before).toMatchObject([{ segmentId: segment.id, kind: 'filter' }]);
    await h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingest(tx, labelled(p, 'ada', [{ kind: 'segment', key: 'Pro' }]));
    });
    const after = await h.db.tenant(p.ws, (tx) => tx.select().from(schema.segmentMemberships));
    expect(after).toMatchObject([
      { id: before[0]?.id, kind: 'both', enteredAt: before[0]?.enteredAt, leftAt: null },
    ]);
  });

  it('still excludes a tag deletion while a label page holds the fence', async () => {
    const p = await setup();
    await h.db.tenant(p.ws, (tx) => createTag(tx, { name: 'champion', actor: userActor }));
    const wrote = gate(),
      release = gate(),
      started = gate();
    let pid = 0;
    const first = h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingest(tx, labelled(p, 'ada', [{ kind: 'tag', key: 'champion' }]));
      wrote.release();
      await release.promise;
    });
    let second: Promise<unknown> | undefined;
    try {
      await Promise.race([wrote.promise, first]);
      second = h.db.tenant(p.ws, async (tx) => {
        pid = await pidOf(tx);
        started.release();
        return deleteTag(tx, { tag: 'champion' });
      });
      await started.promise;
      await waiting(pid, true);
      release.release();
      await Promise.all([first, second]);
      await h.db.tenant(p.ws, async (tx) => {
        const [tag] = await tx.select().from(schema.tags);
        expect(tag?.deletedAt).not.toBeNull();
        expect(await tx.select().from(schema.memberTags)).toHaveLength(0);
      });
    } finally {
      release.release();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
  });

  it.each([false, true])(
    'guards broken-filter markers independently of definition discovery (recover=%s)',
    async (recover) => {
      const p = await setup();
      const segment = await h.db.tenant(p.ws, async (tx) => {
        await createTag(tx, { name: 'champion' });
        const segment = await createSegment(tx, {
          name: 'Champions',
          definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
        });
        // A legacy broken reference, or a valid filter still marked broken.
        await tx
          .update(schema.segments)
          .set(
            recover
              ? { evaluatedAt: BROKEN_FILTER_AT }
              : {
                  definition: { filter: { field: 'contact.custom.missing', op: 'is', value: 'x' } },
                },
          )
          .where(eq(schema.segments.id, segment.id));
        return segment;
      });
      const modes: GraphFenceMode[] = [];
      await ingestTransaction(h.db, p.ws, async (tx, mode) => {
        modes.push(mode);
        await lockVault(tx, 'shared');
        await lockWorkspace(tx, mode);
        await ingest(tx, labelled(p, 'ada', [{ kind: 'tag', key: 'champion' }]));
      });
      expect(modes).toEqual(['shared', 'exclusive']);
      const status = await h.db.tenant(p.ws, (tx) => segmentStatus(tx, segment.id));
      expect(status.broken).toBe(recover ? undefined : true);
      if (recover) expect(status.memberCount).toBe(1);
    },
  );

  it('excludes real erasure and never restores the erased member’s labels on replay', async () => {
    const p = await setup();
    const memberId = await h.db.tenant(p.ws, async (tx) => {
      await createTag(tx, { name: 'champion' });
      await createSegment(tx, { name: 'Imported VIPs' });
      await defineCustomField(tx, { key: 'plan' });
      await ingest(tx, labelled(p, 'ada', []));
      const [identity] = await tx.select().from(schema.identities);
      if (!identity) throw new Error('missing fixture identity');
      return identity.memberId;
    });
    const wrote = gate(),
      release = gate(),
      started = gate();
    let pid = 0;
    const observed: TenantDb = {
      ...h.db,
      erasure: (workspaceId, run, finish) =>
        h.db.erasure(
          workspaceId,
          async (tx) => {
            pid = await pidOf(tx);
            started.release();
            return run(tx);
          },
          finish,
        ),
    };
    const first = h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingest(tx, labelled(p, 'ada', LABELS));
      wrote.release();
      await release.promise;
    });
    let erase: ReturnType<typeof redactMember> | undefined;
    try {
      await Promise.race([wrote.promise, first]);
      erase = redactMember(observed, p.ws, { memberId, reason: 'label fence regression' });
      await Promise.race([started.promise, erase]);
      await waiting(pid, true);
      release.release();
      await Promise.all([first, erase]);
      await h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        const result = await ingest(tx, labelled(p, 'ada', LABELS));
        // The handle fragment and its three label assertions are each dropped.
        expect(result.erasedDropped).toBe(1 + LABELS.length);
      });
      expect(await labelsOf(p.ws)).toEqual({
        tags: 1,
        segments: 1,
        fields: 1,
        tagged: [],
        segmented: [],
        valued: [],
      });
    } finally {
      release.release();
      await Promise.allSettled([first, ...(erase ? [erase] : [])]);
    }
  });

  it('retries exclusive when a revived tag lets a broken filter compile again', async () => {
    const p = await setup();
    const speakers = await h.db.tenant(p.ws, async (tx) => {
      await createTag(tx, { name: 'speaker', actor: userActor });
      return createSegment(tx, {
        name: 'Speakers',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['speaker'] } },
        actor: userActor,
      });
    });
    await h.db.tenant(p.ws, async (tx) => {
      await deleteTag(tx, { tag: 'speaker' });
      // As the first hook to compile it after the deletion would leave it.
      await tx
        .update(schema.segments)
        .set({ evaluatedAt: BROKEN_FILTER_AT })
        .where(eq(schema.segments.id, speakers.id));
    });
    expect(await h.db.tenant(p.ws, (tx) => segmentStatus(tx, speakers.id))).toMatchObject({
      broken: true,
    });

    const modes: GraphFenceMode[] = [];
    await ingestTransaction(h.db, p.ws, async (tx, mode) => {
      modes.push(mode);
      await lockVault(tx, 'shared');
      await lockWorkspace(tx, mode);
      return ingest(tx, labelled(p, 'ada', [{ kind: 'tag', key: 'speaker' }]));
    });
    expect(modes).toEqual(['shared', 'exclusive']);

    await h.db.tenant(p.ws, async (tx) => {
      expect((await segmentStatus(tx, speakers.id)).broken).toBeUndefined();
      const [tag] = await tx.select().from(schema.tags).where(eq(schema.tags.name, 'speaker'));
      expect(tag?.deletedAt).toBeNull();
      const tagged = await tx
        .select()
        .from(schema.memberTags)
        .where(and(eq(schema.memberTags.tagId, tag?.id ?? '')));
      expect(tagged).toHaveLength(1);
    });
  });
});
