/** Ground-truth links isolate refresh from matcher recall. */
import { randomUUID } from 'node:crypto';
import type { SegmentFilter } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  evaluateSegmentsFor,
  getSegment,
  INLINE_MEMBER_LIMIT,
  materialiseSegment,
  segmentJobs,
  updateSegment,
} from '@ocmgr/engine';
import type { JobContext } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generate } from '../../../fixtures/src/generate.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import {
  create_segment,
  list_segments,
  preview_segment,
  refresh_segment,
  segment_status,
} from '../src/tools/segments.js';

const FILTERS: [string, SegmentFilter][] = [
  ['Cross-platform regulars', { field: 'contact.identity_count', op: 'gte', value: 3 }],
  ['GitHub members', { field: 'contact.sources', op: 'any_of', value: ['github'] }],
  ['Community', { field: 'contact.is_team', op: 'is', value: false }],
];

describe.skipIf(databaseUrl() === null)('segment refresh against fixture 2000, seed 7', () => {
  let t: TestDatabase;
  let workspaceId: string;
  let ids: string[];
  const expectedCounts = new Map<string, number>();
  let ctx: ReturnType<typeof directContext>;
  beforeAll(async () => {
    t = await freshDatabase();
    workspaceId = await seedWorkspace(t.system);
    ctx = directContext({ db: t.db, workspaceId, writeEnabled: true });
    const fixture = generate({ humans: 2000, seed: 7, noise: 'medium' });
    const members = new Map([...new Set(fixture.truth.values())].map((h) => [h, randomUUID()]));
    ids = [...members.values()];
    const community = new Set(ids.slice(21));
    const accounts = new Map<string, string[]>();
    for (const identity of fixture.identities) {
      const member = members.get(fixture.truth.get(identity.id) as string) as string;
      const sources = accounts.get(member) ?? [];
      sources.push(identity.sourceKind);
      accounts.set(member, sources);
    }
    expectedCounts.set(
      'Cross-platform regulars',
      [...accounts].filter(([id, sources]) => community.has(id) && sources.length >= 3).length,
    );
    expectedCounts.set(
      'GitHub members',
      [...accounts].filter(([id, sources]) => community.has(id) && sources.includes('github'))
        .length,
    );
    expectedCounts.set('Community', community.size);
    const connections = new Map(fixture.identities.map((i) => [i.connectionId, randomUUID()]));
    const kinds = new Map(fixture.identities.map((i) => [i.connectionId, i.sourceKind]));
    await t.db.tenant(workspaceId, async (tx) => {
      await tx.insert(schema.connections).values(
        [...connections].map(([id, uuid]) => ({
          id: uuid,
          kind: kinds.get(id) as (typeof schema.SOURCE_KINDS)[number],
          name: id,
        })),
      );
      for (let n = 0; n < ids.length; n += 500)
        await tx.insert(schema.members).values(ids.slice(n, n + 500).map((id) => ({ id })));
      for (let n = 0; n < fixture.identities.length; n += 500)
        await tx.insert(schema.identities).values(
          fixture.identities.slice(n, n + 500).map((i) => ({
            connectionId: connections.get(i.connectionId) as string,
            sourceKind: i.sourceKind,
            externalId: i.externalId,
            memberId: members.get(fixture.truth.get(i.id) as string) as string,
            firstSeen: i.firstSeen ? new Date(i.firstSeen) : null,
            lastSeen: i.lastSeen ? new Date(i.lastSeen) : null,
          })),
        );
      // A matched graph retains its former holders. The inline bound counts
      // all members, including these, not just the active community.
      await tx.execute(
        sql`insert into members(status, merged_into) select 'tombstone', ${ids[0]}::uuid from generate_series(1, ${INLINE_MEMBER_LIMIT})`,
      );
      const [team] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!team) throw Error('missing team tag');
      await tx
        .insert(schema.memberTags)
        .values(ids.slice(0, 20).map((memberId) => ({ memberId, tagId: team.id })));
      // An erased active holder is excluded by both paths, independently of status.
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'member.redacted',
        subjects: { memberId: ids[20] },
      });
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(FILTERS)('preview_segment agrees with a complete refresh: %s', async (name, filter) => {
    const preview = await preview_segment.handler(ctx, { filter });
    expect(preview.count).toBe(expectedCounts.get(name));
    expect(preview.count).toBeGreaterThan(300);
    const created = await create_segment.handler(ctx, { name, definition: { filter } });
    // The bounded materialiser defers above the inline limit; an explicit
    // refresh must walk all pages instead.
    expect(await ctx.run((tx) => materialiseSegment(tx, created.id))).toBeNull();
    await ctx.run((tx) => evaluateSegmentsFor(tx, ids.slice(0, 300)));
    const partial = await segment_status.handler(ctx, { segment: created.id });
    expect(partial.memberCount).toBeGreaterThan(0);
    expect(partial.memberCount).toBeLessThan(preview.count);
    expect(partial.evaluatedAt).toBeUndefined();
    expect(partial.refresh).toMatchObject({ inProgress: true, pagesDone: 0 });
    expect(partial.refresh.queuedAt).toEqual(expect.any(String));
    const refreshed = refresh_segment.output.parse(
      await refresh_segment.handler(ctx, { segment: created.id }),
    );
    expect(refreshed).toMatchObject({ status: 'walked', memberCount: preview.count });
    const status = segment_status.output.parse(
      await segment_status.handler(ctx, { segment: created.id }),
    );
    expect(status.memberCount).toBe(preview.count);
    expect(status.evaluatedAt).toBe(refreshed.evaluatedAt);
    expect(status.refresh).toMatchObject({ inProgress: false, queuedAt: null });
    expect(status.refresh.pagesDone).toBeGreaterThan(1);
    expect(JSON.stringify(status.refresh)).not.toContain(ids[0]);
    const again = await refresh_segment.handler(ctx, { segment: created.id });
    expect(again).toMatchObject({ entered: 0, left: 0, memberCount: preview.count });
  });

  it('commits page progress, resumes after a lost continuation, and stamps only the final page', async () => {
    const filter = FILTERS[0]?.[1] as SegmentFilter;
    const preview = await preview_segment.handler(ctx, { filter });
    const created = await create_segment.handler(ctx, { name: 'Paged', definition: { filter } });
    const jobs = segmentJobs();
    const enqueue = vi.fn(async () => null);
    const jobCtx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: jobs.refresh.name,
      now: () => new Date(),
      log: () => {},
      enqueue,
    };
    const payload = { workspaceId, segmentId: created.id };
    await jobs.refresh.run(payload, jobCtx);
    const partial = await segment_status.handler(ctx, { segment: created.id });
    expect(partial.refresh).toMatchObject({ inProgress: true, pagesDone: 1 });
    expect(partial.evaluatedAt).toBeUndefined();
    expect(enqueue).toHaveBeenCalledWith(jobs.refresh, payload);
    expect((await ctx.run((tx) => getSegment(tx, created.id))).refresh).toEqual(partial.refresh);
    expect(
      (await list_segments.handler(ctx, {})).segments.find((s) => s.id === created.id)?.refresh,
    ).toEqual(partial.refresh);
    // A fresh job payload has no cursor; the segment retains it across crashes.
    for (let n = 0; n < 10; n++) {
      await jobs.refresh.run(payload, jobCtx);
      const status = await segment_status.handler(ctx, { segment: created.id });
      if (!status.refresh.inProgress) {
        expect(status.memberCount).toBe(preview.count);
        expect(status.evaluatedAt).toEqual(expect.any(String));
        expect(status.refresh.pagesDone).toBeGreaterThan(1);
        const sent = enqueue.mock.calls.length;
        await jobs.refresh.run(payload, jobCtx);
        expect(enqueue.mock.calls.length).toBe(sent);
        const duplicate = await segment_status.handler(ctx, { segment: created.id });
        expect(duplicate.refresh).toEqual(status.refresh);
        expect(duplicate.evaluatedAt).toBe(status.evaluatedAt);
        return;
      }
    }
    throw Error('refresh did not complete');
  });

  it('restarts a paged walk after the saved filter changes and isolates tenant progress', async () => {
    const created = await create_segment.handler(ctx, {
      name: 'Changed mid-walk',
      definition: { filter: FILTERS[0]?.[1] as SegmentFilter },
    });
    const jobs = segmentJobs();
    const payload = { workspaceId, segmentId: created.id };
    const jobCtx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: jobs.refresh.name,
      now: () => new Date(),
      log: () => {},
      enqueue: async () => null,
    };
    await jobs.refresh.run(payload, jobCtx);
    const filter = FILTERS[1]?.[1] as SegmentFilter;
    await ctx.run((tx) => updateSegment(tx, { segment: created.id, definition: { filter } }));
    expect((await segment_status.handler(ctx, { segment: created.id })).refresh.pagesDone).toBe(0);
    const other = directContext({
      db: t.db,
      workspaceId: await seedWorkspace(t.system),
      writeEnabled: true,
    });
    await expect(segment_status.handler(other, { segment: created.id })).rejects.toThrow();
    expect((await list_segments.handler(other, {})).segments).toEqual([]);
    const expected = await preview_segment.handler(ctx, { filter });
    for (let n = 0; n < 10; n++) {
      await jobs.refresh.run(payload, jobCtx);
      const status = await segment_status.handler(ctx, { segment: created.id });
      if (!status.refresh.inProgress) {
        expect(status.memberCount).toBe(expected.count);
        return;
      }
    }
    throw Error('changed filter refresh did not complete');
  });
});
