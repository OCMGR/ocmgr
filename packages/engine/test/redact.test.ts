/**
 * Erasure (ADR 0016): the values go, the structure stays, and it cannot be
 * undone.
 *
 * The three things worth asserting are the three things that make this the only
 * destructive path we are willing to have. It really erases (no observation
 * value, no golden record, no activity payload, no blocking key survives). It
 * really keeps the graph (member, identities, links, audit rows and the *shape*
 * of the activity are all still there, so "why were these joined?" still has an
 * answer). And it is really final — writing a value back over a redacted
 * observation is refused by the database, not by a convention.
 */
import { randomUUID } from 'node:crypto';
import type { ObservationField } from '@ocmgr/core';
import { link, schema } from '@ocmgr/db';
import { listEvents, recordEvent } from '@ocmgr/events';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  ingest,
  MemberNotFoundError,
  rebuildKeys,
  recomputeProfiles,
  searchMembers,
} from '../src/index.js';
import { redactMember } from '../src/redact.js';

const T0 = '2026-09-01T00:00:00.000Z';

describe.skipIf(databaseUrl() === null)('redactMember', () => {
  let t: TestDatabase;
  let ws: string;
  let connectionId: string;
  let memberId: string;
  let identityIds: string[];
  let bystanderMemberId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      connectionId = await seedConnection(tx, 'github');
      const runId = await seedIngestRun(tx, connectionId);
      const fragment = (externalId: string, field: ObservationField, value: string) => ({
        source: 'github' as const,
        connectionId,
        externalId,
        field,
        value,
        verified: field === 'email',
        observedAt: T0,
        ingestRunId: runId,
      });
      await ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: [
          fragment('erased', 'name', 'Dana Scully'),
          fragment('erased', 'email', 'dana@example.com'),
          fragment('erased', 'handle', 'dscully'),
          fragment('erased', 'company', 'The Bureau'),
          fragment('second', 'name', 'Dana Scully'),
          fragment('second', 'email', 'dana@example.com'),
          fragment('bystander', 'name', 'Fox Mulder'),
          fragment('bystander', 'email', 'fox@example.com'),
        ],
        activities: [
          {
            source: 'github',
            connectionId,
            externalId: 'act-1',
            identityExternalId: 'erased',
            type: 'comment',
            occurredAt: T0,
            ref: 'https://example.com/1',
            payload: { title: 'a title nobody should keep' },
            ingestRunId: runId,
          },
          {
            source: 'github',
            connectionId,
            externalId: 'act-2',
            identityExternalId: 'bystander',
            type: 'comment',
            occurredAt: T0,
            payload: { title: 'not this person' },
            ingestRunId: runId,
          },
        ],
      });
      const rows = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities);
      const by = new Map(rows.map((r) => [r.externalId, r.id]));
      const a = by.get('erased') as string;
      const b = by.get('second') as string;
      await rebuildKeys(tx, 'all');
      await link(tx, a, b, {
        confidence: 0.99,
        method: 'deterministic:verified_email',
        createdBy: { type: 'system' },
      });
      await recomputeProfiles(tx, 'all');
      const [survivor] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, a));
      memberId = survivor?.memberId as string;
      identityIds = [a, b];
      const [other] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, by.get('bystander') as string));
      bystanderMemberId = other?.memberId as string;
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('nulls every value the member had, and says how many', async () => {
    const event = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.updated',
        data: { member_id: memberId, changed: ['profile'], profile: { name: 'Private name' } },
      }),
    );
    const result = await redactMember(t.db, ws, {
      memberId,
      reason: 'erasure request, ticket 4412',
      actor: { type: 'api', id: 'compat' },
    });
    const events = await t.db.tenant(ws, (tx) => listEvents(tx));
    const erased = events.events.find((row) => row.id === event.id);
    expect(erased?.payload).toMatchObject({ member_id: memberId, redacted_at: expect.any(String) });
    expect(erased?.payload).not.toHaveProperty('profile');
    expect(result.memberId).toBe(memberId);
    expect(result.identities).toBe(2);
    expect(result.observations).toBeGreaterThanOrEqual(6);
    expect(result.activityEvents).toBe(1);
    expect(result.blockingKeys).toBeGreaterThan(0);
    expect(result.profileCleared).toBe(true);

    const state = await t.db.tenant(ws, async (tx) => {
      const obs = await tx
        .select({
          value: schema.observations.value,
          valueNorm: schema.observations.valueNorm,
          redactedAt: schema.observations.redactedAt,
          identityId: schema.observations.identityId,
        })
        .from(schema.observations);
      const acts = await tx
        .select({
          id: schema.activityEvents.id,
          type: schema.activityEvents.type,
          ref: schema.activityEvents.ref,
          payload: schema.activityEvents.payload,
          identityId: schema.activityEvents.identityId,
        })
        .from(schema.activityEvents);
      const keys = await tx.select().from(schema.identityKeys);
      const profile = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, memberId));
      return { obs, acts, keys, profile };
    });

    const mine = state.obs.filter((o) => identityIds.includes(o.identityId));
    expect(mine.length).toBeGreaterThan(0);
    for (const o of mine) {
      expect(o.value).toBeNull();
      expect(o.valueNorm).toBeNull();
      expect(o.redactedAt).not.toBeNull();
    }
    expect(state.profile[0]?.attrs).toEqual({});
    expect(state.keys.filter((k) => identityIds.includes(k.identityId))).toEqual([]);

    // The activity keeps its id, time and a vocabulary type; source-chosen
    // kinds and refs become equality-preserving surrogates.
    const act = state.acts.find((a) => identityIds.includes(a.identityId));
    expect(act?.type).toBe('comment');
    expect(act?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
    expect(act?.payload).toBeNull();
  });

  it('leaves everyone else untouched', async () => {
    const other = await t.db.tenant(ws, async (tx) => {
      const obs = await tx
        .select({ value: schema.observations.value })
        .from(schema.observations)
        .innerJoin(schema.identities, eq(schema.identities.id, schema.observations.identityId))
        .where(eq(schema.identities.memberId, bystanderMemberId));
      const profile = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, bystanderMemberId));
      return { obs, profile };
    });
    expect(other.obs.every((o) => o.value !== null)).toBe(true);
    expect(other.profile[0]?.attrs).toMatchObject({ name: 'Fox Mulder' });
  });

  it('keeps the member, its identities, its links and the audit trail', async () => {
    const kept = await t.db.tenant(ws, async (tx) => {
      const member = await tx
        .select({ status: schema.members.status })
        .from(schema.members)
        .where(eq(schema.members.id, memberId));
      const ids = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.memberId, memberId));
      const links = await tx.select().from(schema.links);
      const audit = await tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.redacted'));
      return { member, ids, links, audit };
    });
    expect(kept.member[0]?.status).toBe('active');
    expect(kept.ids.map((i) => i.externalId).sort()).toEqual(['erased', 'second']);
    expect(kept.links).toHaveLength(1);
    expect(kept.links[0]?.removedAt).toBeNull();
    expect(kept.links[0]?.method).toBe('deterministic:verified_email');
    expect(kept.audit).toHaveLength(1);
    expect(kept.audit[0]?.reason).toBe('erasure request, ticket 4412');
    expect(kept.audit[0]?.actorType).toBe('api');
    // The audit row records counts, never the values it erased.
    expect(JSON.stringify(kept.audit[0]?.after)).not.toContain('Scully');
  });

  it('is idempotent: a second call erases nothing new', async () => {
    const again = await redactMember(t.db, ws, { memberId, reason: 'retry' });
    expect(again.observations).toBe(0);
    expect(again.activityEvents).toBe(0);
    expect(again.blockingKeys).toBe(0);
  });

  it('is final: a value cannot be written back over a redacted observation', async () => {
    const [target] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.observations.id })
        .from(schema.observations)
        .where(sql`${schema.observations.redactedAt} is not null`)
        .limit(1),
    );
    // Even as the redactor, the one role the append-only trigger lets through.
    await expectDbError(
      t.db.redactor(ws, (tx) =>
        tx
          .update(schema.observations)
          .set({ value: 'Dana Scully' })
          .where(eq(schema.observations.id, target?.id as string)),
      ),
      /redacted on|cannot be restored/,
    );
  });

  it('the app role cannot redact at all: the trigger, not a convention', async () => {
    const [target] = await t.db.tenant(ws, (tx) =>
      tx.select({ id: schema.observations.id }).from(schema.observations).limit(1),
    );
    await expectDbError(
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.observations)
          .set({ value: null })
          .where(eq(schema.observations.id, target?.id as string)),
      ),
      /permission denied|append-only/,
    );
  });

  it('refuses an id that is not a member of this workspace', async () => {
    await expect(
      redactMember(t.db, ws, { memberId: randomUUID(), reason: 'nobody' }),
    ).rejects.toBeInstanceOf(MemberNotFoundError);
  });
});

/**
 * Erasure must also clear personal data outside observations: pinned profile
 * overrides and evidence strings on review items.
 */
describe.skipIf(databaseUrl() === null)('redactMember reaches past the observations', () => {
  let t: TestDatabase;
  let ws: string;
  let memberId: string;
  const EMAIL = 'ada@erasure.example';
  const NAME = 'Ada Lovelace';

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const runId = await seedIngestRun(tx, connectionId);
      const fragment = (externalId: string, field: ObservationField, value: string) => ({
        source: 'github' as const,
        connectionId,
        externalId,
        field,
        value,
        verified: field === 'email',
        observedAt: T0,
        ingestRunId: runId,
      });
      await ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: [
          fragment('ada', 'name', NAME),
          fragment('ada', 'email', EMAIL),
          fragment('stranger', 'name', 'Someone Else'),
        ],
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      const rows = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities);
      const by = new Map(rows.map((r) => [r.externalId, r.id]));
      const ada = by.get('ada') as string;
      const stranger = by.get('stranger') as string;
      const [m] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, ada));
      memberId = m?.memberId as string;

      // A community manager corrected the name by hand. This is pinned data
      // that wins survivorship, and it is the person's real name.
      await tx.insert(schema.profileOverrides).values({
        memberId,
        field: 'name',
        value: NAME,
        actorType: 'user',
        actorId: 'u1',
      });
      // An open review item whose evidence quotes the address verbatim, which
      // is what the scorer actually writes.
      // `review_items_pair_ordered` wants a < b.
      const [lo, hi] = ada < stranger ? [ada, stranger] : [stranger, ada];
      await tx.insert(schema.reviewItems).values({
        aIdentityId: lo,
        bIdentityId: hi,
        score: 0.7,
        logit: 0.8,
        breakdown: { note: `email ${EMAIL}` },
        evidence: [`verified email ${EMAIL} on github:ada and github:stranger`],
      });
      await recomputeProfiles(tx, 'all');
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('empties and archives the profile override, and counts it', async () => {
    const result = await redactMember(t.db, ws, { memberId, reason: 'erasure' });
    expect(result.profileOverrides).toBe(1);
    expect(result.reviewItems).toBe(1);
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.profileOverrides)
        .where(eq(schema.profileOverrides.memberId, memberId)),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toBe('');
    expect(rows[0]?.removedAt).not.toBeNull();
    // The structure survives: which field a human overrode, and who did it.
    expect(rows[0]?.field).toBe('name');
    expect(rows[0]?.actorId).toBe('u1');
  });

  /**
   * `recomputeProfiles` feeds active overrides to `buildProfile`, so an
   * override left behind would restore the erased name to the golden record
   * and its search vector on the next rebuild.
   */
  it('survives a profile rebuild: the erased name does not come back', async () => {
    await t.db.tenant(ws, (tx) => recomputeProfiles(tx, 'all'));
    const found = await t.db.tenant(ws, async (tx) => {
      const profile = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, memberId));
      const byName = await searchMembers(tx, { query: NAME });
      const byEmail = await searchMembers(tx, { query: EMAIL });
      return { attrs: profile[0]?.attrs, byName, byEmail };
    });
    expect(found.attrs).toEqual({});
    expect(found.byName.members.map((m) => m.memberId)).not.toContain(memberId);
    expect(found.byEmail.members.map((m) => m.memberId)).not.toContain(memberId);
  });

  it('clears the evidence on the open review item and closes it', async () => {
    const items = await t.db.tenant(ws, (tx) => tx.select().from(schema.reviewItems));
    expect(items).toHaveLength(1);
    expect(items[0]?.evidence).toEqual([]);
    expect(items[0]?.breakdown).toEqual({});
    expect(items[0]?.status).toBe('stale');
  });

  /**
   * After an erasure, no column holds the address in clear except the audit
   * trail, which ADR 0016 keeps on purpose: who did what. Erasure also clears
   * the evidence lines in `links.evidence` and `match_decisions.breakdown`.
   */
  it('no table outside the audit trail still holds the address', async () => {
    const KEPT_BY_DESIGN = new Set(['audit_events']);
    const { rows: columns } = await t.superuser.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns
       where table_schema = 'public' and data_type in ('text', 'jsonb', 'character varying', 'ARRAY')`,
    );
    const hits: string[] = [];
    for (const c of columns) {
      if (KEPT_BY_DESIGN.has(c.table_name)) continue;
      const { rows } = await t.superuser.query<{ n: number }>(
        `select count(*)::int as n from "${c.table_name}"
         where "${c.column_name}"::text ilike $1`,
        [`%${EMAIL}%`],
      );
      if ((rows[0]?.n ?? 0) > 0) hits.push(`${c.table_name}.${c.column_name}`);
    }
    expect(hits).toEqual([]);
  });
});
