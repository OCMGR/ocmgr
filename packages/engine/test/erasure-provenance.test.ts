/**
 * Manual, API and enrichment facts are attributed by the write-time rule on
 * every member an erasure windows, not only on a twin's holder (ADR 0016).
 *
 * A fact typed in by hand, pushed by an API client or returned by an
 * enrichment provider is an observation on a provenance identity the member
 * carries (`fragments.ts`). Written while that member held the erased
 * person's accounts — the survivor of a wrong merge, before the merge was
 * undone — it may be about the person, and nothing records which. So it goes
 * with the person, wherever the identity carrying it sits now; one written
 * before the merge or after the undo stays. Both directions: the person whose
 * account was split off, and the person who kept the surviving id.
 */
import { randomBytes } from 'node:crypto';
import { lockWorkspace, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { addIdentityFragments } from '../src/fragments.js';
import { createGatewayServer, gatewayServerRow } from '../src/gateway.js';
import { ephemeralValue, storeEphemeralReferences } from '../src/gateway-ephemeral.js';
import { mergeMembers } from '../src/merge-members.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';

const by = { type: 'user' as const, id: 'tester' };
/** A clock tick between phases, wide enough for the app and database clocks to disagree. */
const tick = () => new Promise((r) => setTimeout(r, 150));
const SOURCES = ['manual', 'api:clay', 'enrichment:pdl'] as const;

describe.skipIf(databaseUrl() === null)('erasure of provenance facts on windowed members', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /** One fact from each provenance source on `memberId`, every value saying `label`. */
  async function facts(ws: string, memberId: string, label: string) {
    await t.db.tenant(ws, (tx) =>
      addIdentityFragments(
        tx,
        SOURCES.map((source) => ({
          memberId,
          source,
          field: 'title' as const,
          value: `${label} via ${source}`,
          actor: by,
        })),
      ),
    );
  }

  /** Every provenance value still held, by the member its identity is on now. */
  async function provenanceValues(ws: string, memberId: string) {
    return t.db.tenant(ws, async (tx) =>
      (
        await tx.execute<{ value: string }>(sql`
          select o.value from observations o
          join identities i on i.id = o.identity_id
          join connections c on c.id = i.connection_id
          where i.member_id = ${memberId}::uuid and o.value is not null
            and (c.name = 'manual' or c.name like 'api:%' or c.name like 'enrichment:%')
          order by o.value
        `)
      ).rows.map((r) => r.value),
    );
  }

  async function profileText(ws: string, memberId: string) {
    return t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, memberId));
      return JSON.stringify(row?.attrs ?? {});
    });
  }

  /** Every event about `memberId`, as a destination would still be sent it. */
  const eventText = (ws: string, memberId: string) =>
    t.db.tenant(ws, async (tx) =>
      JSON.stringify(
        await tx
          .select({ payload: schema.outboundEvents.payload })
          .from(schema.outboundEvents)
          .where(sql`${schema.outboundEvents.payload}->>'member_id' = ${memberId}`),
      ),
    );

  const memberOf = (ws: string, identityId: string) =>
    t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, identityId));
      return row?.memberId as string;
    });

  const expectAll = (values: string[], label: string) =>
    expect(values).toEqual(expect.arrayContaining(SOURCES.map((s) => `${label} via ${s}`)));
  const expectNone = (values: string[], label: string) =>
    expect(values.filter((v) => v.startsWith(`${label} via`))).toEqual([]);

  /**
   * Ada (less active) wrongly merged into Bea and the merge undone, with
   * facts from each source written before the merge, during it and after the
   * undo. `firstFacts` decides whose provenance identities are the older:
   * a fact written on a member goes onto its oldest provenance identity of
   * that source, so during the merge the window's facts land on the identities
   * of whoever was written first — and those leave with that person's account
   * at the undo.
   */
  async function wrongMergeUndone(firstFacts: 'ada' | 'bea', windowLabel = 'window') {
    const ws = await seedWorkspace(t.system);
    const { ada, bea } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await seedIngestRun(tx, connection);
      const bea = await seedIdentity(tx, connection, { activity: 5 });
      const ada = await seedIdentity(tx, connection, { activity: 1 });
      await recomputeProfiles(tx, [ada.memberId, bea.memberId]);
      return { ada, bea };
    });
    const order = firstFacts === 'ada' ? [ada, bea] : [bea, ada];
    for (const who of order) await facts(ws, who.memberId, `before ${who === ada ? 'ada' : 'bea'}`);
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
    await facts(ws, bea.memberId, windowLabel);
    await tick();
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    await tick();
    const adaNow = await memberOf(ws, ada.id);
    expect(adaNow).not.toBe(ada.memberId);
    expect(await memberOf(ws, bea.id)).toBe(bea.memberId);
    await facts(ws, bea.memberId, 'after bea');
    await facts(ws, adaNow, 'after ada');
    await t.db.tenant(ws, (tx) => recomputeProfiles(tx, [bea.memberId, adaNow]));
    await tick();
    return { ws, b: bea.memberId, adaNow };
  }

  it('erasing the person split off nulls the facts the other id received during the merge', async () => {
    const label = 'contact window@example.test';
    const { ws, b, adaNow } = await wrongMergeUndone('bea', label);
    await facts(ws, b, 'contact outside@example.test');
    await t.db.tenant(ws, async (tx) => {
      const gateway = await createGatewayServer(
        tx,
        { slug: 'contacts', display_name: 'Contacts', url: 'https://contacts.example/mcp' },
        by,
      );
      await storeEphemeralReferences(tx, await gatewayServerRow(tx, gateway.id), [
        { kind: 'email', value: 'window+vendor@example.test' },
        { kind: 'email', value: 'outside@example.test' },
      ]);
    });
    // The window's facts landed on Bea's own provenance identities and stayed.
    expectAll(await provenanceValues(ws, b), label);
    await redactMember(t.db, ws, { memberId: adaNow, reason: 'erasure request' });
    const kept = await provenanceValues(ws, b);
    expectNone(kept, label);
    expectAll(kept, 'before bea');
    expectAll(kept, 'after bea');
    expect(await profileText(ws, b)).not.toContain(label);
    expect(await eventText(ws, b)).not.toContain(label);
    await t.db.tenant(ws, async (tx) => {
      const refs = await tx.select().from(schema.ephemeralRefs);
      expect(refs).toHaveLength(1);
      const [bystander] = refs;
      if (!bystander) throw new Error('Missing bystander reference');
      expect(await ephemeralValue(tx, bystander)).toBe('outside@example.test');
    });
  });

  it('erasing the person who kept the id nulls the window’s facts that left with the other', async () => {
    const { ws, b, adaNow } = await wrongMergeUndone('ada');
    // The window's facts landed on Ada's provenance identities and left with her account.
    expectAll(await provenanceValues(ws, adaNow), 'window');
    expectNone(await provenanceValues(ws, b), 'window');
    await redactMember(t.db, ws, { memberId: b, reason: 'erasure request' });
    const kept = await provenanceValues(ws, adaNow);
    expectNone(kept, 'window');
    expectAll(kept, 'before ada');
    expectAll(kept, 'after ada');
    expect(await profileText(ws, adaNow)).not.toContain('window via');
    expect(await eventText(ws, adaNow)).not.toContain('window via');
    expect(await profileText(ws, adaNow)).toContain('via');
  });

  it('a member that never held the person’s accounts keeps every fact', async () => {
    const { ws, b, adaNow } = await wrongMergeUndone('bea');
    const other = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      return seedIdentity(tx, connection, { activity: 1 });
    });
    await facts(ws, other.memberId, 'bystander');
    await redactMember(t.db, ws, { memberId: adaNow, reason: 'erasure request' });
    expectAll(await provenanceValues(ws, other.memberId), 'bystander');
    expectAll(await provenanceValues(ws, b), 'before bea');
  });

  /*
   * A correction can leave the person it was typed on without any account
   * going with it: somebody removes its link, and the fact is a member of its
   * own. The erasure empties the fact there, so that member's profile, which
   * was built from it, has to be built again. An erasure that stopped between
   * its two transactions has already emptied it, and the re-run finds no value
   * to say which member that was.
   */
  for (const interrupted of [false, true])
    it(`rebuilds the member a correction was split off to (interrupted first: ${interrupted})`, async () => {
      const ws = await seedWorkspace(t.system);
      const ada = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        await seedIngestRun(tx, connection);
        const ada = await seedIdentity(tx, connection, { activity: 1 });
        await recomputeProfiles(tx, [ada.memberId]);
        return ada;
      });
      await facts(ws, ada.memberId, 'typed');
      await tick();
      const carriers = await t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx.execute<{ id: string; link: string }>(sql`
            select i.id, l.id as link from identities i
            join connections c on c.id = i.connection_id
            join links l on l.removed_at is null and i.id in (l.a_identity_id, l.b_identity_id)
            where i.member_id = ${ada.memberId}::uuid and c.name = 'manual'`)
          ).rows,
      );
      expect(carriers).toHaveLength(1);
      const [carrier] = carriers;
      if (!carrier) throw new Error('Missing carrier');
      await t.db.tenant(ws, (tx) =>
        unmergeLink(tx, carrier.link, { by, reason: 'typed on the wrong one', allowPinned: true }),
      );
      const holder = await memberOf(ws, carrier.id);
      expect(holder).not.toBe(ada.memberId);
      expect(await profileText(ws, holder)).toContain('typed via manual');
      expect(await eventText(ws, holder)).toContain('typed via manual');
      await tick();
      const erase = (db: TestDatabase['db']) =>
        redactMember(db, ws, { memberId: ada.memberId, reason: 'erasure request' });
      if (interrupted) {
        await expect(
          erase({
            ...t.db,
            redactor: async (workspaceId, run) => {
              await t.db.redactor(workspaceId, run);
              throw new Error('stopped between the two');
            },
          }),
        ).rejects.toThrow('stopped between the two');
        expect(await profileText(ws, holder)).toBe('{}');
      }
      await erase(t.db);
      expect(await provenanceValues(ws, holder)).toEqual([]);
      expect(await profileText(ws, holder)).not.toContain('typed via');
      expect(await eventText(ws, holder)).not.toContain('typed via');
    });

  /** Until `n` transactions wait on an advisory lock, read from outside the tenant pool. */
  async function queued(n: number) {
    for (let i = 0; i < 400; i += 1) {
      const { rows } = await t.superuser.query<{ n: number }>(
        `select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`,
      );
      if ((rows[0]?.n ?? 0) >= n) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`fewer than ${n} transactions queued on the graph lock`);
  }

  /*
   * A fact is dated by its observation's `created_at`, a write stamp.
   * A fragment write takes the graph lock after starting its transaction:
   * using `now()` would date a write queued behind a merge before the
   * window opens, leaving it on the survivor after undo and erasure.
   * `prior` decides whether the survivor already has provenance identities
   * for the queued facts; without them the facts mint identities that a
   * link in the same transaction moves.
   */
  for (const prior of [true, false])
    it(`erases facts written while queued behind the merge (survivor had provenance identities: ${prior})`, async () => {
      const ws = await seedWorkspace(t.system);
      const { ada, bea } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        await seedIngestRun(tx, connection);
        const bea = await seedIdentity(tx, connection, { activity: 5 });
        const ada = await seedIdentity(tx, connection, { activity: 1 });
        await recomputeProfiles(tx, [ada.memberId, bea.memberId]);
        return { ada, bea };
      });
      if (prior) await facts(ws, bea.memberId, 'before bea');
      await tick();
      let locked!: () => void;
      const holding = new Promise<void>((r) => {
        locked = r;
      });
      const page = t.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx);
        locked();
        await new Promise((r) => setTimeout(r, 300));
      });
      await holding;
      const job = t.db.tenant(ws, (tx) =>
        mergeMembers(tx, {
          memberId: ada.memberId,
          otherMemberId: bea.memberId,
          reason: 'x',
          actor: by,
        }),
      );
      await queued(1);
      const writing = facts(ws, ada.memberId, 'window');
      await queued(2);
      const [, merged] = await Promise.all([page, job, writing]);
      await tick();
      await t.db.tenant(ws, (tx) =>
        unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
      );
      await tick();
      const adaNow = await memberOf(ws, ada.id);
      const before = [
        ...(await provenanceValues(ws, bea.memberId)),
        ...(await provenanceValues(ws, adaNow)),
      ];
      expectAll(before, 'window');
      await redactMember(t.db, ws, { memberId: adaNow, reason: 'erasure request' });
      const kept = await provenanceValues(ws, bea.memberId);
      expectNone(kept, 'window');
      if (prior) expectAll(kept, 'before bea');
    });
});
