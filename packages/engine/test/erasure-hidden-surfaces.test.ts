/**
 * An erased member is hidden wherever a tombstoned holder is (ADR 0016).
 *
 * Both are left out of every list, search, headline count, export and feed,
 * so nameless members and their valueless activity do not remain visible.
 * A read by id still answers, so an operator can see the erasure.
 */
import type { ObservationField } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { notErasureTombstoneSql } from '../src/erasedGuard.js';
import { exportMemberPages } from '../src/exports.js';
import { ingest } from '../src/ingest.js';
import { rebuildKeys } from '../src/keys.js';
import { listMemberIds, listMembers } from '../src/members-list.js';
import { mergeMembers } from '../src/merge-members.js';
import { recomputeProfiles } from '../src/profiles.js';
import { communityPulse } from '../src/pulse.js';
import { activityTotals, getMember, listActivity, searchMembers } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { exportMembers, stats } from '../src/stats.js';
import { activityCountsJoin, memberActivityCounts } from '../src/v2-queries.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

type Kind = 'github' | 'slack';

describe.skipIf(databaseUrl() === null)('erased members are hidden from lists and counts', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  async function configured(tx: TenantTx, kind: Kind, config: Record<string, unknown> = {}) {
    const id = await seedConnection(tx, kind);
    await tx
      .update(schema.connections)
      .set({ config: { connector: kind, ...config } })
      .where(eq(schema.connections.id, id));
    return id;
  }

  /** One page about `externalId`, with `activities` titled events; its identity. */
  async function person(
    tx: TenantTx,
    connectionId: string,
    source: Kind,
    externalId: string,
    fields: Partial<Record<ObservationField, string>>,
    activities: number,
  ) {
    const ingestRunId = await seedIngestRun(tx, connectionId);
    const observedAt = new Date().toISOString();
    await ingest(tx, {
      connectionId,
      ingestRunId,
      fragments: Object.entries(fields).map(([field, value]) => ({
        source,
        connectionId,
        ingestRunId,
        externalId,
        field: field as ObservationField,
        value: value as string,
        verified: field === 'email' || field === 'github_org',
        observedAt,
      })),
      activities: Array.from({ length: activities }, (_, i) => ({
        source,
        connectionId,
        ingestRunId,
        externalId: `${externalId}-act-${i}`,
        identityExternalId: externalId,
        type: 'comment',
        occurredAt: observedAt,
        payload: { title: `a title by ${externalId}` },
      })),
    });
    const [row] = await tx
      .select({ id: schema.identities.id, memberId: schema.identities.memberId })
      .from(schema.identities)
      .where(
        and(
          eq(schema.identities.connectionId, connectionId),
          eq(schema.identities.externalId, externalId),
        ),
      );
    return row as { id: string; memberId: string };
  }

  /**
   * Ada (GitHub, two events), her same account read by a second GitHub
   * connection onto Bea's member (a twin, one event), Bea (Slack, one event)
   * and Cy (GitHub, one event).
   */
  async function community() {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await configured(tx, 'github');
      const second = await configured(tx, 'github', { org: 'acme' });
      const slack = await configured(tx, 'slack');
      const ada = await person(tx, first, 'github', 'X', { name: 'Ada Lovelace' }, 2);
      const twin = await person(
        tx,
        second,
        'github',
        'X',
        { name: 'Ada Lovelace', github_org: 'acme' },
        1,
      );
      const bea = await person(tx, slack, 'slack', 'U1', { name: 'Bea Bystander' }, 1);
      const cy = await person(tx, first, 'github', 'C', { name: 'Cy Bystander' }, 1);
      // The matcher wrongly put the twin and Bea's account on one member.
      const merged = await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: bea.memberId,
        reason: 'looked the same',
        actor: { type: 'user', id: 'tester' },
      });
      await rebuildKeys(tx, 'all');
      await recomputeProfiles(tx, 'all');
      const holder = merged.memberId;
      return {
        ada,
        twin: { ...twin, memberId: holder },
        bea: { ...bea, memberId: holder },
        cy,
      };
    });
    return { ws, ...f };
  }

  it('leaves the erased member out of every list, search, count, export and feed', async () => {
    const f = await community();
    const read = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(f.ws, fn);
    const before = {
      stats: await read((tx) => stats(tx)),
      pulse: await read((tx) => communityPulse(tx)),
      totals: await read((tx) => activityTotals(tx)),
      search: await read((tx) => searchMembers(tx, {})),
    };
    expect(before.search.total).toBe(3);
    expect(before.totals.total).toBe(5);

    const erased = await redactMember(t.db, f.ws, { memberId: f.ada.memberId, reason: 'erasure' });
    // Bea holds a real account of her own, so she is not tombstoned.
    expect(erased.twins).toEqual([{ identityId: f.twin.id, memberId: f.bea.memberId }]);
    expect(erased.tombstoned).toEqual([]);

    await read(async (tx) => {
      const live = [f.bea.memberId, f.cy.memberId].sort();
      expect((await listMembers(tx, { limit: 100 })).members.map((m) => m.memberId).sort()).toEqual(
        live,
      );
      expect((await listMemberIds(tx)).sort()).toEqual(live);
      // By source: Bea's member still holds the twin's (valueless) GitHub account.
      expect((await listMemberIds(tx, { source: 'github' })).sort()).toEqual(live);
      const search = await searchMembers(tx, {});
      expect(search.members.map((m) => m.memberId).sort()).toEqual(live);
      expect(search.total).toBe(2);
      expect((await searchMembers(tx, { source: 'github' })).total).toBe(2);
      expect((await exportMembers(tx)).map((m) => m.memberId).sort()).toEqual(live);
      const after = await stats(tx);
      expect(after.members.community).toBe(before.stats.members.community - 1);
      expect(after.members.active).toBe(before.stats.members.active - 1);
      expect(after.members.bySource.github).toBe(
        (before.stats.members.bySource.github as number) - 1,
      );
      expect(after.members.bySource.slack).toBe(before.stats.members.bySource.slack);
      expect((await communityPulse(tx)).activeMembers).toBe(before.pulse.activeMembers - 1);
      // The feed: neither Ada's events nor her twin's, under Bea's name.
      const feed = await listActivity(tx, { limit: 50, include: ['actor'] });
      expect(feed.events.map((e) => e.memberId).sort()).toEqual(live);
      expect(feed.events.map((e) => e.identityId)).not.toContain(f.twin.id);
      expect(feed.events.every((e) => e.actorName !== undefined)).toBe(true);
      expect(await activityTotals(tx)).toMatchObject({ total: 2 });
      // The pulse counts what the feed shows: the twin's event must not make
      // Bea active after erasure.
      const pulse = await communityPulse(tx);
      expect(pulse.events).toBe(2);
      expect(pulse.recentEvents).toHaveLength(2);
      // `/api/v2`'s activity counts, by the page and by the sort's join, agree
      // with the recent activities beside them: Bea's own event only.
      expect((await memberActivityCounts(tx, [f.bea.memberId])).get(f.bea.memberId)).toMatchObject({
        activityCountAll: 1,
      });
      const [joined] = (
        await tx.execute<{ n: number }>(sql`
          select ac."activityCountAll" as n from ${schema.members} m ${activityCountsJoin}
          where m.id = ${f.bea.memberId}::uuid`)
      ).rows;
      expect(joined?.n).toBe(1);
      const view = await getMember(tx, f.ada.memberId);
      expect(view.memberId).toBe(f.ada.memberId);
      expect(view).toMatchObject({ activityCount: 0, contributionCount: 0 });
      // The erasure marker lets the page explain the record.
      expect(Date.parse(view.erasedAt as string)).not.toBeNaN();
      expect((await getMember(tx, f.bea.memberId)).erasedAt).toBeUndefined();
    });
    const pages: string[] = [];
    for await (const page of exportMemberPages((fn) => read(fn)))
      pages.push(...page.map((m) => m.memberId));
    expect(pages.sort()).toEqual([f.bea.memberId, f.cy.memberId].sort());
  });

  it('leaves an erased member out of the people holding more than one account', async () => {
    const ws = await seedWorkspace(t.system);
    const dee = await t.db.tenant(ws, async (tx) => {
      const github = await configured(tx, 'github');
      const slack = await configured(tx, 'slack');
      const a = await person(tx, github, 'github', 'D', { name: 'Dee Example' }, 1);
      const b = await person(tx, slack, 'slack', 'UD', { name: 'Dee Example' }, 1);
      const merged = await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'same person',
        actor: { type: 'user', id: 'tester' },
      });
      return merged.memberId;
    });
    expect((await t.db.tenant(ws, (tx) => stats(tx))).members.multiIdentity).toBe(1);
    await redactMember(t.db, ws, { memberId: dee, reason: 'erasure' });
    const after = await t.db.tenant(ws, (tx) => stats(tx));
    expect(after.members.active).toBe(0);
    expect(after.members.multiIdentity).toBe(0);
  });

  /**
   * A workspace with tens of thousands of erasures. The feed receives the
   * erased ids as one array, not one bind parameter each: Postgres takes at
   * most 65,535 parameters, and 40,000 erased members with a twin each is
   * 80,000. The member filter hashes the erased ids rather than comparing
   * every member with every one of them.
   */
  it('reads the feed and the member counts with 40,000 erasures', async () => {
    const f = await community();
    await redactMember(t.db, f.ws, { memberId: f.ada.memberId, reason: 'erasure' });
    await t.superuser.query(
      `insert into audit_events (workspace_id, action, actor_type, subjects)
       select $1, 'member.redacted', 'user',
         jsonb_build_object('memberId', gen_random_uuid()::text,
           'twinIdentityIds', jsonb_build_array(gen_random_uuid()::text))
       from generate_series(1, 40000)`,
      [f.ws],
    );
    await t.db.tenant(f.ws, async (tx) => {
      const live = [f.bea.memberId, f.cy.memberId].sort();
      const feed = await listActivity(tx, { limit: 50 });
      expect(feed.events.map((e) => e.memberId).sort()).toEqual(live);
      expect(await activityTotals(tx)).toMatchObject({ total: 2 });
      expect((await searchMembers(tx, {})).total).toBe(2);
      if (benchmark) {
        const plan = (
          await tx.execute<{ 'QUERY PLAN': string }>(
            sql`explain select count(*) from members m where ${notErasureTombstoneSql(sql`m.id`)}`,
          )
        ).rows
          .map((r) => r['QUERY PLAN'])
          .join('\n');
        expect(plan).toContain('hashed SubPlan');
      }
    });
  });
});
