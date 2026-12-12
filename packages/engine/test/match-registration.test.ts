/**
 * Per-registration connections link a regular’s registrations automatically
 * (ADR 0008’s amendment) through full and scoped matching.
 *
 * A ten-week webinar regular becomes one member; an assistant booking three
 * colleagues under one address produces review pairs; a role address does
 * not merge. The deterministic:registration_email link can be undone, and
 * a “not the same” assertion prevents relinking. The regular’s Slack account
 * remains subject to the ordinary cross-source gates.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { matchIdentities, rebuildKeys, refreshKeyCounts } from '../src/index.js';
import {
  connectionReadsPerRegistration,
  perRegistrationConnectors,
} from '../src/match-registration.js';
import { mergeMembers } from '../src/merge-members.js';
import { unmergeLink } from '../src/unmerge.js';

interface Account {
  email?: string;
  name?: string;
  verified?: boolean;
}

async function account(
  tx: TenantTx,
  connectionId: string,
  sourceKind: 'generic' | 'slack',
  externalId: string,
  ingestRunId: string,
  a: Account,
): Promise<string> {
  const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
  if (m === undefined) throw new Error('no member row');
  const [i] = await tx
    .insert(schema.identities)
    .values({ connectionId, sourceKind, externalId, memberId: m.id })
    .returning({ id: schema.identities.id });
  if (i === undefined) throw new Error('no identity row');
  const observedAt = new Date();
  const obs = [
    ...(a.email === undefined
      ? []
      : [{ field: 'email' as const, value: a.email, verified: a.verified ?? false }]),
    ...(a.name === undefined ? [] : [{ field: 'name' as const, value: a.name, verified: false }]),
  ];
  if (obs.length > 0) {
    await tx.insert(schema.observations).values(
      obs.map((o) => ({
        identityId: i.id,
        ...o,
        valueNorm: o.value.toLowerCase(),
        observedAt,
        ingestRunId,
      })),
    );
  }
  return i.id;
}

async function zoomConnection(tx: TenantTx, connector = 'piece:zoom'): Promise<string> {
  const id = await seedConnection(tx, 'generic');
  await tx.execute(
    sql`update connections set config = ${JSON.stringify({ connector })}::jsonb where id = ${id}`,
  );
  return id;
}

const members = async (tx: TenantTx, ids: readonly string[]): Promise<Set<string>> => {
  const rows = await tx
    .select({ id: schema.identities.id, memberId: schema.identities.memberId })
    .from(schema.identities);
  return new Set(rows.filter((r) => ids.includes(r.id)).map((r) => r.memberId));
};

const openReviews = async (tx: TenantTx, ids: readonly string[]): Promise<number> => {
  const rows = await tx
    .select({ a: schema.reviewItems.aIdentityId, b: schema.reviewItems.bIdentityId })
    .from(schema.reviewItems)
    .where(eq(schema.reviewItems.status, 'open'));
  return rows.filter((r) => ids.includes(r.a) && ids.includes(r.b)).length;
};

describe('the declaration', () => {
  it('is made by exactly the three reviewed mappings', () => {
    expect(perRegistrationConnectors()).toEqual(['piece:calendly', 'piece:typeform', 'piece:zoom']);
  });

  it('is off for Typeform when a field names the respondent', () => {
    expect(connectionReadsPerRegistration({ connector: 'piece:typeform', form_id: 'abc123' })).toBe(
      true,
    );
    expect(
      connectionReadsPerRegistration({ connector: 'piece:typeform', identity_field: 'member_id' }),
    ).toBe(false);
    expect(
      connectionReadsPerRegistration({
        connector: 'piece:typeform',
        email_field_ref: 'work_email',
      }),
    ).toBe(false);
    expect(connectionReadsPerRegistration({ connector: 'piece:hubspot' })).toBe(false);
    expect(connectionReadsPerRegistration({})).toBe(false);
  });

  it('is off for an all-form Typeform source once a form names its respondent', () => {
    const allForms = { connector: 'piece:typeform', form_mode: 'all' };
    expect(connectionReadsPerRegistration(allForms)).toBe(true);
    // Saved but empty: no form reads an address or a member id, so there is
    // still nothing but response tokens on this connection.
    expect(connectionReadsPerRegistration({ ...allForms, form_overrides: {} })).toBe(true);
    expect(connectionReadsPerRegistration({ ...allForms, form_overrides: { FormAA: {} } })).toBe(
      true,
    );
    expect(
      connectionReadsPerRegistration({
        ...allForms,
        form_overrides: { FormAA: { email_field_ref: 'work_email' } },
      }),
    ).toBe(false);
    expect(
      connectionReadsPerRegistration({
        ...allForms,
        form_overrides: { FormAA: {}, FormBB: { identity_field: 'member_id' } },
      }),
    ).toBe(false);
  });
});

describe.skipIf(databaseUrl() === null)('registration_email through the matcher', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /** A ten-week regular, and their Slack account carrying a verified copy of the address. */
  const seedRegular = async (ws: string) =>
    t.db.tenant(ws, async (tx) => {
      const zoom = await zoomConnection(tx);
      const slack = await seedConnection(tx, 'slack');
      const zr = await seedIngestRun(tx, zoom);
      const sr = await seedIngestRun(tx, slack);
      const weeks: string[] = [];
      for (let w = 0; w < 10; w += 1) {
        weeks.push(
          await account(tx, zoom, 'generic', `registrant:w${w}`, zr, {
            email: 'ada.lovelace@example.org',
            name: 'Ada Lovelace',
          }),
        );
      }
      const slackId = await account(tx, slack, 'slack', 'U1', sr, {
        email: 'ada.lovelace@example.org',
        name: 'Ada Lovelace',
        verified: true,
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      return { weeks, slackId };
    });

  it('makes a ten-week regular one member with no review item (match --all)', async () => {
    const ws = await seedWorkspace(t.system);
    const { weeks, slackId } = await seedRegular(ws);
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(report.links.byMethod['deterministic:registration_email']).toBe(9);
    await t.db.tenant(ws, async (tx) => {
      expect((await members(tx, weeks)).size).toBe(1);
      expect(await openReviews(tx, weeks)).toBe(0);
      // The Slack account is not in it: a registration's address is unverified.
      const [weekMember] = await members(tx, weeks);
      expect(await members(tx, [slackId])).not.toContain(weekMember);
      const methods = await tx
        .select({ method: schema.links.method })
        .from(schema.links)
        .where(isNull(schema.links.removedAt));
      expect(methods.map((m) => m.method)).toEqual(
        Array(9).fill('deterministic:registration_email'),
      );
    });
  });

  it('does the same on the queue’s scoped match, one registration at a time', async () => {
    const ws = await seedWorkspace(t.system);
    const { weeks } = await seedRegular(ws);
    for (const id of weeks) {
      await t.db.tenant(ws, (tx) => matchIdentities(tx, [id]));
    }
    await t.db.tenant(ws, async (tx) => {
      expect((await members(tx, weeks)).size).toBe(1);
      expect(await openReviews(tx, weeks)).toBe(0);
    });
  });

  it('leaves the Slack account exactly as gated as without the declaration', async () => {
    // The same community with the declaration and without it: the Slack ↔
    // registration pairs are decided the same way either way.
    const on = await seedWorkspace(t.system);
    const off = await seedWorkspace(t.system);
    const a = await seedRegular(on);
    const b = await seedRegular(off);
    await t.db.tenant(off, (tx) =>
      tx.execute(sql`update connections set config = '{"connector":"piece:none"}'::jsonb
        where kind = 'generic'`),
    );
    await t.db.tenant(on, (tx) => matchIdentities(tx, 'all'));
    await t.db.tenant(off, (tx) => matchIdentities(tx, 'all'));
    const slackPairs = async (ws: string, slackId: string) =>
      t.db.tenant(ws, async (tx) => {
        const rows = await tx
          .select({
            a: schema.reviewItems.aIdentityId,
            b: schema.reviewItems.bIdentityId,
            score: schema.reviewItems.score,
          })
          .from(schema.reviewItems);
        return rows.filter((r) => r.a === slackId || r.b === slackId).map((r) => r.score);
      });
    const linkedToSlack = async (ws: string, slackId: string) =>
      t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, slackId));
        const rows = await tx
          .select({ id: schema.identities.id })
          .from(schema.identities)
          .where(eq(schema.identities.memberId, row?.memberId as string));
        return rows.length;
      });
    expect(await linkedToSlack(on, a.slackId)).toBe(1);
    expect(await linkedToSlack(off, b.slackId)).toBe(1);
    const onScores = await slackPairs(on, a.slackId);
    const offScores = await slackPairs(off, b.slackId);
    // One card about the regular instead of one per registration; each says the same.
    expect(new Set(onScores)).toEqual(new Set(offScores));
  });

  it('keeps an assistant’s three colleagues apart: three review pairs, no merge', async () => {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const zoom = await zoomConnection(tx, 'piece:calendly');
      const run = await seedIngestRun(tx, zoom);
      const out: string[] = [];
      for (const [n, name] of ['Priya Raman', 'Lena Fischer', 'Tomas Okafor'].entries()) {
        out.push(
          await account(tx, zoom, 'generic', `invitee:${n}`, run, {
            email: 'exec.assistant@corp.example',
            name,
          }),
        );
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      return out;
    });
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(report.links.total).toBe(0);
    await t.db.tenant(ws, async (tx) => {
      expect((await members(tx, ids)).size).toBe(3);
      expect(await openReviews(tx, ids)).toBe(3);
    });
  });

  it.each(['all', 'scoped'] as const)(
    'never auto-merges two all-form override respondents who typed one address (%s)',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const ids = await t.db.tenant(ws, async (tx) => {
        const typeform = await seedConnection(tx, 'generic');
        await tx.execute(
          sql`update connections set config = ${JSON.stringify({
            connector: 'piece:typeform',
            form_mode: 'all',
            form_overrides: {
              FormAA: { identity_field: 'member_id', email_field_ref: 'email' },
              FormBB: { identity_field: 'member_id', email_field_ref: 'email' },
            },
          })}::jsonb where id = ${typeform}`,
        );
        const run = await seedIngestRun(tx, typeform);
        // Two member ids, so two people by the source's own word, and names
        // that agree, so nothing but the declaration keeps the rule away.
        const out = [
          await account(tx, typeform, 'generic', 'form:FormAA:respondent:m1', run, {
            email: 'alex.smith@corp.example',
            name: 'Alex Smith',
          }),
          await account(tx, typeform, 'generic', 'form:FormBB:respondent:m2', run, {
            email: 'alex.smith@corp.example',
            name: 'Alex Smith',
          }),
        ];
        await rebuildKeys(tx, 'all');
        await refreshKeyCounts(tx);
        return out;
      });
      const report = await t.db.tenant(ws, (tx) =>
        matchIdentities(tx, mode === 'all' ? 'all' : ids),
      );
      expect(report.links.byMethod['deterministic:registration_email']).toBeUndefined();
      expect(report.links.total).toBe(0);
      await t.db.tenant(ws, async (tx) => {
        expect((await members(tx, ids)).size).toBe(2);
      });
    },
  );

  it.each(['all', 'scoped'] as const)('keeps a nameless bridge separate (%s)', async (mode) => {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const zoom = await zoomConnection(tx);
      const run = await seedIngestRun(tx, zoom);
      const ids: string[] = [];
      for (const [n, name] of ['Priya Raman', undefined, 'Lena Fischer'].entries()) {
        ids.push(
          await account(tx, zoom, 'generic', `bridge:${n}`, run, {
            email: 'registrant@corp.example',
            ...(name ? { name } : {}),
          }),
        );
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      return ids;
    });
    if (mode === 'all') await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    else for (const id of ids) await t.db.tenant(ws, (tx) => matchIdentities(tx, [id]));
    await t.db.tenant(ws, async (tx) => {
      expect((await members(tx, ids)).size).toBe(3);
      expect(await openReviews(tx, ids)).toBe(3);
    });
  });

  it('checks named registrants outside the scoped blocking neighbourhood', async () => {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const zoom = await zoomConnection(tx);
      const run = await seedIngestRun(tx, zoom);
      const hidden = await account(tx, zoom, 'generic', 'hidden', run, { name: 'Priya Raman' });
      const blank = await account(tx, zoom, 'generic', 'blank', run, {
        email: 'registrant@corp.example',
      });
      const lena = await account(tx, zoom, 'generic', 'lena', run, {
        email: 'registrant@corp.example',
        name: 'Lena Fischer',
      });
      const [a] = await members(tx, [hidden]);
      const [b] = await members(tx, [blank]);
      await mergeMembers(tx, {
        memberId: a as string,
        otherMemberId: b as string,
        reason: 'known registrant',
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      return [hidden, blank, lena];
    });
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, [ids[2] as string]));
    expect(report.identities).toBe(2);
    await t.db.tenant(ws, async (tx) => {
      expect((await members(tx, ids)).size).toBe(2);
      expect(await openReviews(tx, ids)).toBe(1);
    });
  });

  it('never merges on a role address', async () => {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const zoom = await zoomConnection(tx);
      const run = await seedIngestRun(tx, zoom);
      const out: string[] = [];
      for (let w = 0; w < 3; w += 1) {
        out.push(
          await account(tx, zoom, 'generic', `registrant:r${w}`, run, {
            email: 'info@corp.example',
            name: 'Ada Lovelace',
          }),
        );
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      return out;
    });
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(report.links.total).toBe(0);
    await t.db.tenant(ws, async (tx) => {
      expect((await members(tx, ids)).size).toBe(3);
    });
  });

  it('is an ordinary link: unmerged, and the "not the same" it leaves holds', async () => {
    const ws = await seedWorkspace(t.system);
    const { weeks } = await seedRegular(ws);
    await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    const last = weeks[9] as string;
    await t.db.tenant(ws, async (tx) => {
      const [l] = await tx
        .select({ id: schema.links.id })
        .from(schema.links)
        .where(
          and(
            isNull(schema.links.removedAt),
            sql`${last} in (${schema.links.aIdentityId}, ${schema.links.bIdentityId})`,
          ),
        );
      if (l === undefined) throw new Error('no link to the last registration');
      await unmergeLink(tx, l.id, { by: { type: 'user' }, reason: 'a colleague, not Ada' });
    });
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(report.links.byMethod['deterministic:registration_email'] ?? 0).toBe(0);
    await t.db.tenant(ws, async (tx) => {
      expect((await members(tx, weeks)).size).toBe(2);
    });
  });

  it('lets a person merge the regular with their Slack account: one Zoom account, not ten', async () => {
    const ws = await seedWorkspace(t.system);
    const { weeks, slackId } = await seedRegular(ws);
    await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    const merged = await t.db.tenant(ws, async (tx) => {
      const [zoomMember] = await members(tx, weeks);
      const [slackMember] = await members(tx, [slackId]);
      return mergeMembers(tx, {
        memberId: zoomMember as string,
        otherMemberId: slackMember as string,
        reason: 'the same Ada',
        actor: { type: 'user' },
      });
    });
    await t.db.tenant(ws, async (tx) => {
      expect((await members(tx, [...weeks, slackId])).size).toBe(1);
      expect(await members(tx, [slackId])).toContain(merged.memberId);
    });
  });
});
