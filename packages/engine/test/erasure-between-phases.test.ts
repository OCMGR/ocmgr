/**
 * What happens between an erasure's two transactions.
 *
 * The first transaction decides which rows on other member ids are the
 * erased person's, by (member, key, write stamp); the second removes them.
 * Each case below runs a write in the gap between the two, deterministically
 * (the redactor's transaction returns, the write commits, then the second
 * transaction runs):
 *
 * - a merge carries a decided row onto another member: it must still go;
 * - a decided row is removed and a merge carries somebody else's row of the
 *   same key and the same stamp onto that member: that row must stay;
 * - a status written on a twin's holder, whose window was still open: the
 *   window closed at the erasure, so the status is about the live member.
 */
import type { TenantDb } from '@ocmgr/db';
import { SKEW_MS, schema } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { setCustomField, tagMember, untagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { setSegmentMemberStatus } from '../src/notes.js';
import { redactMember } from '../src/redact.js';
import { createSegment } from '../src/segments.js';
import { unmergeLink } from '../src/unmerge.js';

const by = { type: 'user' as const, id: 'tester' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

describe.skipIf(databaseUrl() === null)('writes between an erasure’s two transactions', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  const databaseClock = async (): Promise<number> =>
    (
      await t.superuser.query<{ ms: number }>(
        'select extract(epoch from clock_timestamp())::float8 * 1000 as ms',
      )
    ).rows[0]?.ms as number;

  /**
   * Return once both clocks that stamp rows are more than `gap` past every
   * stamp written so far.
   *
   * The phases below must land more than `SKEW_MS` apart, or the erasure
   * rightly counts a row near a merge for both sides of it. Merges and splits
   * stamp their windows with this process's clock and label, note and value
   * writes with the database's; the two can disagree on a Docker VM. Read
   * both clocks and wait until both are past the later stamp by the gap,
   * so whichever clock stamps the next phase is far enough from whichever
   * stamped the last.
   */
  async function clocksPast(gap: number): Promise<void> {
    const target = Math.max(Date.now(), await databaseClock()) + gap + 1;
    while (Date.now() <= target) await sleep(target - Date.now() + 1);
    for (let db = await databaseClock(); db <= target; db = await databaseClock())
      await sleep(target - db + 1);
  }
  const nextPhase = () => clocksPast(SKEW_MS);

  /** `t.db`, running `between` after the redactor's transaction commits. */
  const withGap = (between: () => Promise<void>): TenantDb => ({
    ...t.db,
    redactor: async (workspaceId, run) => {
      const result = await t.db.redactor(workspaceId, run);
      await between();
      return result;
    },
  });

  const tagsOf = (ws: string, memberId: string) =>
    t.db.tenant(ws, async (tx) =>
      (
        await tx.execute<{ name: string }>(sql`
          select t.name from member_tags mt join tags t on t.id = mt.tag_id
          where mt.member_id = ${memberId}::uuid order by t.name`)
      ).rows.map((r) => r.name),
    );

  /**
   * Ada merged into Bea, a tag `during` written on Bea's id inside that
   * window, and the merge undone (Bea, the more active, keeps her id). Ada's
   * erasure decides `during` is hers. Cat and Dee are bystanders.
   */
  async function decided() {
    const ws = await seedWorkspace(t.system);
    const p = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const ada = await seedIdentity(tx, connection, { activity: 1, externalId: 'ada' });
      const bea = await seedIdentity(tx, connection, { activity: 5, externalId: 'bea' });
      const cat = await seedIdentity(tx, connection, { activity: 10, externalId: 'cat' });
      const dee = await seedIdentity(tx, connection, { activity: 1, externalId: 'dee' });
      const eve = await seedIdentity(tx, connection, { activity: 20, externalId: 'eve' });
      await tagMember(tx, { memberId: bea.memberId, tag: 'before' });
      return { ada, bea, cat, dee, eve };
    });
    await nextPhase();
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: p.ada.memberId,
        otherMemberId: p.bea.memberId,
        reason: 'looked the same',
        actor: by,
      }),
    );
    expect(merged.memberId).toBe(p.bea.memberId);
    await nextPhase();
    // One tag row on Bea's id, and one on Dee's with exactly the same write
    // stamp, as retained bulk writes stamped by transaction start can have.
    await t.db.tenant(ws, async (tx) => {
      await tagMember(tx, { memberId: p.bea.memberId, tag: 'during' });
      await setCustomField(tx, { memberId: p.bea.memberId, field: 'plan', value: 'gold' });
      await tagMember(tx, { memberId: p.dee.memberId, tag: 'during' });
      await tx.execute(sql`
        update member_tags set created_at = (
          select created_at from member_tags where member_id = ${p.bea.memberId}::uuid
            and tag_id = (select id from tags where name = 'during'))
        where member_id = ${p.dee.memberId}::uuid`);
    });
    await nextPhase();
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    const adaNow = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, p.ada.id));
      return row?.memberId as string;
    });
    expect(adaNow).not.toBe(p.bea.memberId);
    await nextPhase();
    return { ws, adaNow, ...p };
  }

  it('a decided row a merge carries onto another member between the two still goes', async () => {
    const f = await decided();
    const db = withGap(async () => {
      // Bea, the less active, is merged into Cat, taking her tags with her.
      const merged = await t.db.tenant(f.ws, (tx) =>
        mergeMembers(tx, {
          memberId: f.bea.memberId,
          otherMemberId: f.cat.memberId,
          reason: 'same person',
          actor: by,
        }),
      );
      expect(merged.memberId).toBe(f.cat.memberId);
    });
    await redactMember(db, f.ws, { memberId: f.adaNow, reason: 'erasure request' });
    // Bea's own tag came with her; Ada's copies did not survive the move.
    expect(await tagsOf(f.ws, f.cat.memberId)).toEqual(['before']);
    const values = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ value: schema.memberCustomValues.value })
        .from(schema.memberCustomValues)
        .where(eq(schema.memberCustomValues.memberId, f.cat.memberId)),
    );
    expect(values).toEqual([]);
  });

  /*
   * The decided row goes two hops in the gap, neither onto a member the
   * first transaction knew of: Bea into Cat, then Cat into Eve. The second
   * hop names only Cat, so it is found by following the first.
   */
  it('a decided row carried twice between the two still goes', async () => {
    const f = await decided();
    const db = withGap(async () => {
      for (const [loser, survivor] of [
        [f.bea.memberId, f.cat.memberId],
        [f.cat.memberId, f.eve.memberId],
      ] as const) {
        const merged = await t.db.tenant(f.ws, (tx) =>
          mergeMembers(tx, {
            memberId: loser,
            otherMemberId: survivor,
            reason: 'same person',
            actor: by,
          }),
        );
        expect(merged.memberId).toBe(survivor);
        // The two hops at distinct instants on both clocks.
        await clocksPast(20);
      }
    });
    await redactMember(db, f.ws, { memberId: f.adaNow, reason: 'erasure request' });
    expect(await tagsOf(f.ws, f.eve.memberId)).toEqual(['before']);
    const values = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ value: schema.memberCustomValues.value })
        .from(schema.memberCustomValues)
        .where(eq(schema.memberCustomValues.memberId, f.eve.memberId)),
    );
    expect(values).toEqual([]);
  });

  it('somebody else’s row carried onto a decided key between the two stays', async () => {
    const f = await decided();
    const db = withGap(async () => {
      await t.db.tenant(f.ws, async (tx) => {
        // The decided row is removed by hand…
        await untagMember(tx, { memberId: f.bea.memberId, tag: 'during' });
        // …and Dee, tagged with the same stamp, is merged into Bea.
        const merged = await mergeMembers(tx, {
          memberId: f.dee.memberId,
          otherMemberId: f.bea.memberId,
          reason: 'same person',
          actor: by,
        });
        expect(merged.memberId).toBe(f.bea.memberId);
      });
    });
    await redactMember(db, f.ws, { memberId: f.adaNow, reason: 'erasure request' });
    // Dee's tag, carried onto Bea after Ada's was removed, is Dee's.
    expect(await tagsOf(f.ws, f.bea.memberId)).toEqual(['before', 'during']);
  });

  it('a status set on a twin’s holder between the two is about the live member', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const ids: string[] = [];
      for (const config of [{}, { org: 'acme' }]) {
        const id = await seedConnection(tx, 'github');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'github', ...config } })
          .where(eq(schema.connections.id, id));
        ids.push(id);
      }
      const slack = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack' } })
        .where(eq(schema.connections.id, slack));
      const page = async (connectionId: string, source: 'github' | 'slack', externalId: string) => {
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const result = await ingest(tx, {
          connectionId,
          ingestRunId,
          activities: [],
          fragments: [
            {
              source,
              connectionId,
              ingestRunId,
              externalId,
              field: 'name',
              value: `${externalId} name`,
              verified: false,
              observedAt: new Date().toISOString(),
            },
          ],
        });
        const id = result.touchedIdentityIds[0] as string;
        const [row] = await tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, id));
        return { id, memberId: row?.memberId as string };
      };
      const ada = await page(ids[0] as string, 'github', 'X');
      const twin = await page(ids[1] as string, 'github', 'X');
      const bea = await page(slack, 'slack', 'U1');
      await tagMember(tx, { memberId: bea.memberId, tag: 'early' });
      await tx.insert(schema.activityEvents).values(
        Array.from({ length: 3 }, (_, i) => ({
          connectionId: slack,
          externalId: `bea-${i}`,
          identityId: bea.id,
          type: 'message',
          occurredAt: new Date(),
        })),
      );
      return { ada, twin, bea };
    });
    await nextPhase();
    const holder = await t.db.tenant(ws, async (tx) => {
      const merged = await mergeMembers(tx, {
        memberId: f.twin.memberId,
        otherMemberId: f.bea.memberId,
        reason: 'the matcher said so',
        actor: by,
      });
      await createSegment(tx, {
        name: 'Early',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['early'] } },
      });
      return merged.memberId;
    });
    expect(holder).toBe(f.bea.memberId);
    await nextPhase();
    const db = withGap(async () => {
      // The second transaction queues behind somebody; a person sets a
      // status on the holder in the meantime.
      await nextPhase();
      await t.db.tenant(ws, (tx) =>
        setSegmentMemberStatus(tx, { segment: 'Early', memberId: holder, status: 'contacted' }, by),
      );
    });
    const erased = await redactMember(db, ws, { memberId: f.ada.memberId, reason: 'erasure' });
    expect(erased.twins).toEqual([{ identityId: f.twin.id, memberId: holder }]);
    expect(erased.tombstoned).toEqual([]);
    const [membership] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ status: schema.segmentMemberships.status })
        .from(schema.segmentMemberships)
        .where(
          and(
            eq(schema.segmentMemberships.memberId, holder),
            sql`${schema.segmentMemberships.leftAt} is null`,
          ),
        ),
    );
    expect(membership?.status).toBe('contacted');
  });
});
