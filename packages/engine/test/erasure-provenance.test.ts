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
import { setSegmentMemberStatus } from '../src/notes.js';
import { withholdPersonalOrganisations } from '../src/organisation-privacy.js';
import { organisationsForMember, refreshOrganisationsFor } from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { refreshSegment } from '../src/segment-membership.js';
import { createSegment } from '../src/segments.js';
import { renderSinkSubject } from '../src/sinks-render.js';
import { setWorkspaceSettings } from '../src/team.js';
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
  async function splitCorrection(field: 'title' | 'email', value: string) {
    const ws = await seedWorkspace(t.system);
    const ada = await person(ws, 1);
    await typed(ws, ada.memberId, value, field);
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
    await tick();
    return { ws, ada, holder };
  }

  const person = (ws: string, activity: number) =>
    t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await seedIngestRun(tx, connection);
      const seeded = await seedIdentity(tx, connection, { activity });
      await recomputeProfiles(tx, [seeded.memberId]);
      return seeded;
    });

  /** One fact typed by hand, and the profile it makes. */
  const typed = (ws: string, memberId: string, value: string, field: 'title' | 'email' = 'title') =>
    t.db.tenant(ws, async (tx) => {
      await addIdentityFragments(tx, [{ memberId, source: 'manual', field, value, actor: by }]);
      await recomputeProfiles(tx, [memberId]);
    });

  const erase = (ws: string, memberId: string, stopped = false) => {
    const erased = redactMember(
      stopped
        ? {
            ...t.db,
            redactor: async (workspaceId, run) => {
              await t.db.redactor(workspaceId, run);
              throw new Error('stopped between the two');
            },
          }
        : t.db,
      ws,
      { memberId, reason: 'erasure request' },
    );
    return stopped ? expect(erased).rejects.toThrow('stopped between the two') : erased;
  };

  for (const interrupted of [false, true])
    it(`rebuilds the member a correction was split off to (interrupted first: ${interrupted})`, async () => {
      const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
      expect(await profileText(ws, holder)).toContain('typed by hand');
      expect(await eventText(ws, holder)).toContain('typed by hand');
      if (interrupted) {
        await erase(ws, ada.memberId, true);
        expect(await profileText(ws, holder)).toBe('{}');
      }
      await erase(ws, ada.memberId);
      expect(await provenanceValues(ws, holder)).toEqual([]);
      expect(await profileText(ws, holder)).not.toContain('typed by hand');
      expect(await eventText(ws, holder)).not.toContain('typed by hand');
    });

  it('clears the old value a later correction on the split-off member replaced', async () => {
    const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
    await typed(ws, holder, 'their own title');
    await tick();
    await typed(ws, holder, 'their next title');
    const corrections = () =>
      t.db.tenant(ws, async (tx) =>
        JSON.stringify(
          await tx
            .select({ before: schema.auditEvents.before, after: schema.auditEvents.after })
            .from(schema.auditEvents)
            .where(eq(schema.auditEvents.action, 'profile.corrected')),
        ),
      );
    expect(await corrections()).toContain('typed by hand');
    await erase(ws, ada.memberId);
    expect(await corrections()).not.toContain('typed by hand');
    expect(await corrections()).toContain('"before":{"value":"their own title"}');
    expect(await profileText(ws, holder)).toContain('their next title');
  });

  for (const around of ['', '\t', '\u00a0', '\r\n '])
    it(`clears the correction itself when it was typed just after the split (inside ${JSON.stringify(around)})`, async () => {
      const ws = await seedWorkspace(t.system);
      const ada = await person(ws, 1);
      await typed(ws, ada.memberId, 'typed by hand');
      await tick();
      const [carrier] = await t.db.tenant(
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
      if (!carrier) throw new Error('Missing carrier');
      await t.db.tenant(ws, async (tx) => {
        await unmergeLink(tx, carrier.link, {
          by,
          reason: 'typed on the wrong one',
          allowPinned: true,
        });
        // At the same moment, as far as anybody can tell afterwards.
        const [now] = await tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, carrier.id));
        const memberId = now?.memberId as string;
        expect(memberId).not.toBe(ada.memberId);
        await addIdentityFragments(tx, [
          {
            memberId,
            source: 'manual',
            field: 'title',
            value: `${around}typed at once${around}`,
            actor: by,
          },
        ]);
      });
      // However long a busy machine took between the two.
      const c = await t.superuser.connect();
      try {
        await c.query('begin; set local session_replication_role = replica');
        const at = `(select max(created_at) + interval '1 millisecond' from audit_events
          where workspace_id = $1 and action in ('member.split', 'identity.split'))`;
        const { rowCount } = await c.query(
          `update observations set observed_at = ${at}, created_at = ${at}
           where workspace_id = $1 and value = 'typed at once'`,
          [ws],
        );
        expect(rowCount).toBe(1);
        await c.query(
          `update audit_events set created_at = ${at}
           where workspace_id = $1 and action = 'profile.corrected'
             and after::text like '%typed at once%'`,
          [ws],
        );
        await c.query('commit');
      } finally {
        c.release();
      }
      await tick();
      const holder = await memberOf(ws, carrier.id);
      await erase(ws, ada.memberId);
      const { rows } = await t.db.tenant(ws, (tx) =>
        tx.execute<{ held: boolean; quoted: boolean }>(sql`select
        exists (select 1 from observations o where o.identity_id = ${carrier.id}::uuid
          and o.value = 'typed at once') as held,
        exists (select 1 from audit_events a where a.after::text like '%typed at once%') as quoted`),
      );
      // Emptied as the erased person's, and then nowhere else either.
      expect(rows).toEqual([{ held: false, quoted: false }]);
      expect(await profileText(ws, holder)).not.toContain('typed at once');
    });

  it('clears a correction typed with white space, and leaves the same words typed later', async () => {
    const { ws, ada, holder } = await splitCorrection('title', '\u00a0\tDirector\n');
    // Hers, by hand, on the same account and with the same words.
    await typed(ws, holder, 'Engineer');
    await tick();
    await typed(ws, holder, 'Director');
    await tick();
    await erase(ws, ada.memberId);
    const { rows } = await t.db.tenant(ws, (tx) =>
      tx.execute<{ before: string | null; after: string | null }>(sql`
        select a.before ->> 'value' as before, a.after ->> 'value' as after from audit_events a
        where a.action = 'profile.corrected' order by a.created_at`),
    );
    expect(rows).toEqual([
      { before: null, after: null },
      { before: null, after: 'Engineer' },
      { before: 'Engineer', after: 'Director' },
    ]);
    expect(await profileText(ws, holder)).toContain('Director');
  });

  it('keeps colleagues in their company’s segments throughout', async () => {
    const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
    const cat = await person(ws, 1);
    for (const [memberId, address] of [
      [ada.memberId, 'ada@colleagues.example'],
      [holder, 'hal@colleagues.example'],
      [cat.memberId, 'cat@colleagues.example'],
    ] as const)
      await typed(ws, memberId, address, 'email');
    await tick();
    const colleagues = [holder, cat.memberId].sort();
    await t.db.tenant(ws, async (tx) => {
      for (const [name, filter] of [
        ['By name', { field: 'organisation.domain', op: 'is', value: 'colleagues.example' }],
        ['By size', { field: 'organisation.member_count', op: 'gte', value: 1 }],
      ] as const)
        await createSegment(tx, { name, definition: { filter } });
    });
    const spans = () =>
      t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx.execute<{ member: string; left: boolean }>(sql`
            select s.name, m.member_id as member, m.left_at is not null as left
            from segment_memberships m join segments s on s.id = m.segment_id
            where m.member_id = any(${sql.param(colleagues)}::uuid[])
            order by s.name, m.member_id, m.entered_at`)
          ).rows,
      );
    const before = await spans();
    expect(before).toHaveLength(4);
    await erase(ws, ada.memberId);
    // Nobody left and came back: the same four stays, all still open.
    expect(await spans()).toEqual(before);
  });

  it('leaves a later correction alone when the emptied fact had no audit row of its own', async () => {
    const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
    // The fact without the row, as the avatar check writes one.
    await t.superuser.query('set session_replication_role = replica');
    await t.superuser.query(`delete from audit_events where action = 'profile.corrected'`);
    await t.superuser.query('set session_replication_role = default');
    await typed(ws, holder, 'their own title');
    await erase(ws, ada.memberId);
    const { rows } = await t.db.tenant(ws, (tx) =>
      tx.execute<{ before: string | null; after: string | null }>(sql`
        select a.before ->> 'value' as before, a.after ->> 'value' as after from audit_events a
        where a.action = 'profile.corrected'`),
    );
    expect(rows).toEqual([{ before: null, after: 'their own title' }]);
  });

  it('keeps the segment and the status of somebody who once held the person’s facts', async () => {
    const { ws, ada, holder } = await splitCorrection('email', 'ada@held.example');
    await typed(ws, holder, 'Engineer');
    await tick();
    const segment = await t.db.tenant(ws, async (tx) => {
      const created = await createSegment(tx, {
        name: 'Engineers',
        definition: { filter: { field: 'contact.title', op: 'is', value: 'Engineer' } },
      });
      await setSegmentMemberStatus(tx, {
        segment: created.id,
        memberId: holder,
        status: 'contacted',
      });
      return created.id;
    });
    const spans = () =>
      t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx.execute(sql`
              select id, status, left_at from segment_memberships
              where segment_id = ${segment}::uuid and member_id = ${holder}::uuid`)
          ).rows,
      );
    const before = await spans();
    expect(before).toMatchObject([{ status: 'contacted', left_at: null }]);
    await erase(ws, ada.memberId);
    expect(await spans()).toEqual(before);
  });

  it('leaves what the split-off member was given after an earlier erasure', async () => {
    const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
    await erase(ws, ada.memberId);
    await tick();
    await typed(ws, holder, 'their own title');
    await tick();
    const cy = await person(ws, 1);
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: holder,
        otherMemberId: cy.memberId,
        reason: 'looked the same',
        actor: by,
      }),
    );
    await tick();
    await typed(ws, merged.memberId, 'title of both');
    await tick();
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged.linkId as string, { by, reason: 'two people', allowPinned: true }),
    );
    await tick();
    const all = () =>
      t.db.tenant(ws, async (tx) =>
        JSON.stringify(
          await tx.select({ payload: schema.outboundEvents.payload }).from(schema.outboundEvents),
        ),
      );
    expect(await all()).toContain('their own title');
    expect(await all()).toContain('title of both');
    await erase(ws, await memberOf(ws, cy.id));
    expect(await all()).toContain('their own title');
    expect(await all()).not.toContain('title of both');
  });

  it('a re-run leaves what the holder was given after the first run decided', async () => {
    const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
    await erase(ws, ada.memberId, true);
    await tick();
    const bea = await person(ws, 5);
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: holder,
        otherMemberId: bea.memberId,
        reason: 'the same person',
        actor: by,
      }),
    );
    await typed(ws, merged.memberId, 'their own title');
    await tick();
    expect(await eventText(ws, merged.memberId)).toContain('their own title');
    await erase(ws, ada.memberId);
    expect(await eventText(ws, merged.memberId)).toContain('their own title');
    expect(await profileText(ws, merged.memberId)).toContain('their own title');
  });

  /** The carrier of a split-off fact, moved on to somebody it was never about. */
  const movedOn = (ws: string, holder: string, to: string, wait = 0) =>
    t.db.tenant(ws, async (tx) => {
      return mergeMembers(tx, {
        memberId: holder,
        otherMemberId: to,
        reason: 'the same person',
        actor: by,
        now: new Date(Date.now() - wait),
      });
    });

  it('clears the last event of a member that a slow merge ended', async () => {
    const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
    await t.db.tenant(ws, async (tx) => {
      const { id } = await createSegment(tx, {
        name: 'One account',
        definition: { filter: { field: 'contact.identity_count', op: 'lte', value: 1 } },
      });
      await refreshSegment(tx, id);
    });
    await tick();
    const bea = await person(ws, 5);
    await new Promise((r) => setTimeout(r, 500));
    // The audit row is dated when the merge began, the event when it is written.
    await movedOn(ws, holder, bea.memberId, 300);
    const left = await t.db.tenant(ws, (tx) =>
      tx
        .select({ payload: schema.outboundEvents.payload })
        .from(schema.outboundEvents)
        .where(sql`${schema.outboundEvents.payload} ? 'segments_left'`),
    );
    expect(JSON.stringify(left)).toContain(holder);
    expect(JSON.stringify(left)).toContain('typed by hand');
    await tick();
    await erase(ws, ada.memberId);
    expect(await eventText(ws, holder)).not.toContain('typed by hand');
  });

  it('leaves what somebody was sent before the fact reached them', async () => {
    const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
    const bea = await person(ws, 5);
    await typed(ws, bea.memberId, 'their own title');
    expect(await eventText(ws, bea.memberId)).toContain('their own title');
    await tick();
    const merged = await movedOn(ws, holder, bea.memberId);
    expect(merged.memberId).toBe(bea.memberId);
    await tick();
    await erase(ws, ada.memberId);
    expect(await eventText(ws, bea.memberId)).toContain('their own title');
    expect(await eventText(ws, bea.memberId)).not.toContain('typed by hand');
  });

  it('a re-run leaves what the holder itself was given after the first run decided', async () => {
    const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
    const windows = async () =>
      (
        await t.db.tenant(ws, (tx) =>
          tx.execute<{ n: number }>(sql`
            select coalesce(sum(jsonb_array_length(after->'factWindows')), 0)::int as n
            from audit_events where action = 'member.redacted'`),
        )
      ).rows[0]?.n;
    await erase(ws, ada.memberId, true);
    const first = await windows();
    await tick();
    await typed(ws, holder, 'their own title');
    await tick();
    for (let n = 0; n < 3; n++) await erase(ws, ada.memberId, true);
    await erase(ws, ada.memberId);
    expect(await eventText(ws, holder)).toContain('their own title');
    expect(await eventText(ws, holder)).not.toContain('typed by hand');
    expect(first).toBeGreaterThan(0);
    expect(await windows()).toBe(first);
  });

  it('names an organisation again once the notice of a finished erasure has expired', async () => {
    const { ws, ada, holder } = await splitCorrection('title', 'typed by hand');
    await erase(ws, ada.memberId);
    const announced = () =>
      t.db.tenant(ws, async (tx) => {
        const [event] = await withholdPersonalOrganisations(tx, [
          {
            topic: 'organisation.updated',
            data: { organisation_id: organisation, name: 'Holder Ltd' },
          },
        ]);
        return event?.data;
      });
    await t.db.tenant(ws, (tx) =>
      setWorkspaceSettings(tx, { eventsIncludePersonalData: true, actor: by }),
    );
    // Its own transaction: saving the settings holds the workspace's fence.
    await typed(ws, holder, 'holder@holder-company.test', 'email');
    const organisation = await t.db.tenant(ws, async (tx) => {
      await refreshOrganisationsFor(tx, [holder]);
      return (await organisationsForMember(tx, holder))[0]?.id as string;
    });
    expect(await announced()).toHaveProperty('name');
    // What 91 days do: the notice goes, the audit row stays.
    await t.superuser.query('set session_replication_role = replica');
    await t.superuser.query(
      `delete from outbound_events where workspace_id = $1 and topic = 'member.redacted'`,
      [ws],
    );
    expect(await announced()).not.toHaveProperty('name');
    await t.superuser.query(
      `update audit_events set created_at = created_at - interval '91 days'
       where workspace_id = $1 and action = 'member.redacted'`,
      [ws],
    );
    await t.superuser.query('set session_replication_role = default');
    expect(await announced()).toHaveProperty('name');
  });

  it('holds back the organisation a typed address made, and never announces it', async () => {
    const { ws, ada, holder } = await splitCorrection('email', 'ada@lovelace-family.test');
    await t.db.tenant(ws, async (tx) => {
      await setWorkspaceSettings(tx, { eventsIncludePersonalData: true, actor: by });
      await refreshOrganisationsFor(tx, [holder]);
      expect((await organisationsForMember(tx, holder)).map((o) => o.key)).toContain(
        'domain:lovelace-family.test',
      );
    });
    await tick();
    await erase(ws, ada.memberId, true);
    await t.db.tenant(ws, async (tx) => {
      expect(JSON.stringify((await renderSinkSubject(tx, holder)) ?? {})).not.toContain('lovelace');
      expect(
        (await tx.execute(sql`select * from analytics_private.organisations_pending_erasure`)).rows,
      ).toHaveLength(1);
    });
    await erase(ws, ada.memberId);
    await t.db.tenant(ws, async (tx) => {
      expect(await organisationsForMember(tx, holder)).toEqual([]);
      expect(
        (await tx.execute(sql`select * from analytics_private.organisations_pending_erasure`)).rows,
      ).toEqual([]);
      const events = await tx
        .select({ topic: schema.outboundEvents.topic, payload: schema.outboundEvents.payload })
        .from(schema.outboundEvents);
      expect(events.map((e) => e.topic)).toContain('organisation.dissolved');
      expect(JSON.stringify(events)).not.toContain('lovelace');
    });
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
