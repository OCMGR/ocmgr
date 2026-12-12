/**
 * Boundary cases for `merge_members` and staff-free counts.
 *
 * - `merge_members` refuses a member named twice, a member in another
 *   workspace (NOT_FOUND through RLS, never a link across tenants), and an
 *   erased member; two ids that already lead to one member write nothing.
 * - An organisation row's growth and ninety-day activity leave staff out when
 *   `team: false`, not only its headcount.
 * - Erasure clears a status left on a closed filter membership, not only on
 *   the open one.
 */
import type { ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  createRoutingRule,
  createSegment,
  ingest,
  listOrganisations,
  MemberNotFoundError,
  MergeMembersConflictError,
  MergeMembersInputError,
  mergeMembers,
  RequestRefusedError,
  rebuildOrganisations,
  recomputeProfiles,
  redactMember,
  setSegmentMemberStatus,
  setWorkspaceSettings,
  tagMember,
  untagMember,
} from '../src/index.js';

const DAY = 86_400_000;
const ago = (days: number): string => new Date(Date.now() - days * DAY).toISOString();
const actor = { type: 'user' as const, id: 'reviewer@lattice.com' };

async function seedPeople(
  t: TestDatabase,
  ws: string,
  source: 'slack' | 'github',
  rows: readonly (readonly [string, ObservationField, string, boolean?])[],
): Promise<{ members: Map<string, string>; identities: Map<string, string>; connection: string }> {
  return t.db.tenant(ws, async (tx) => {
    const connection = await seedConnection(tx, source);
    const run = await seedIngestRun(tx, connection);
    await ingest(tx, {
      connectionId: connection,
      ingestRunId: run,
      fragments: rows.map(([externalId, field, value, verified]) => ({
        source,
        connectionId: connection,
        externalId,
        field,
        value,
        observedAt: ago(3),
        verified: verified === true,
        ingestRunId: run,
      })),
      activities: [],
    });
    const found = await tx.execute<{ id: string; external_id: string; member_id: string }>(
      sql`select id, external_id, member_id from identities where connection_id = ${connection}::uuid`,
    );
    await recomputeProfiles(
      tx,
      found.rows.map((r) => r.member_id),
    );
    return {
      members: new Map(found.rows.map((r) => [r.external_id, r.member_id])),
      identities: new Map(found.rows.map((r) => [r.external_id, r.id])),
      connection,
    };
  });
}

describe.skipIf(databaseUrl() === null)('review: merge_members refuses cleanly', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;
  let people: Map<string, string>;
  let stranger: string;

  const counts = (workspace: string) =>
    t.db.tenant(workspace, async (tx) => {
      const [row] = (
        await tx.execute<{ links: number; audit: number; events: number }>(sql`
          select (select count(*)::int from links) as links,
                 (select count(*)::int from audit_events where action = 'members.merged') as audit,
                 (select count(*)::int from outbound_events where topic = 'member.merged') as events
        `)
      ).rows;
      return row;
    });

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
    people = (
      await seedPeople(t, ws, 'slack', [
        ['UA', 'name', 'Ada One'],
        ['UB', 'name', 'Ada Two'],
        ['UE', 'name', 'Erin Erased'],
        ['UF', 'name', 'Fay Fine'],
      ])
    ).members;
    stranger = (await seedPeople(t, other, 'slack', [['UX', 'name', 'Xan Elsewhere']])).members.get(
      'UX',
    ) as string;
  });

  afterAll(async () => {
    await t?.close();
  });

  it('refuses a member merged with itself, writing nothing', async () => {
    const before = await counts(ws);
    const a = people.get('UA') as string;
    await expect(
      t.db.tenant(ws, (tx) =>
        mergeMembers(tx, { memberId: a, otherMemberId: a, reason: 'myself', actor }),
      ),
    ).rejects.toBeInstanceOf(MergeMembersInputError);
    expect(await counts(ws)).toEqual(before);
  });

  it('cannot see, let alone link, a member in another workspace', async () => {
    const before = await counts(ws);
    await expect(
      t.db.tenant(ws, (tx) =>
        mergeMembers(tx, {
          memberId: people.get('UA') as string,
          otherMemberId: stranger,
          reason: 'across tenants',
          actor,
        }),
      ),
    ).rejects.toBeInstanceOf(MemberNotFoundError);
    expect(await counts(ws)).toEqual(before);
    // And the other workspace is untouched.
    expect(await counts(other)).toEqual({ links: 0, audit: 0, events: 0 });
  });

  it('refuses an erased member, on either side, writing nothing', async () => {
    const erased = people.get('UE') as string;
    await redactMember(t.db, ws, { memberId: erased, reason: 'erasure request 1', actor });
    const before = await counts(ws);
    for (const [x, y] of [
      [people.get('UF') as string, erased],
      [erased, people.get('UF') as string],
    ] as const) {
      await expect(
        t.db.tenant(ws, (tx) =>
          mergeMembers(tx, { memberId: x, otherMemberId: y, reason: 'same', actor }),
        ),
      ).rejects.toThrow(MergeMembersConflictError);
    }
    await expect(
      t.db.tenant(ws, (tx) =>
        mergeMembers(tx, {
          memberId: people.get('UF') as string,
          otherMemberId: erased,
          reason: 'same',
          actor,
        }),
      ),
    ).rejects.toThrow(/erased/);
    expect(await counts(ws)).toEqual(before);
  });

  it('writes nothing for two ids that already lead to one member', async () => {
    const [a, b] = [people.get('UA') as string, people.get('UB') as string];
    const first = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: a, otherMemberId: b, reason: 'one person', actor }),
    );
    expect(first.alreadyMerged).toBe(false);
    const before = await counts(ws);
    // Both orders, and by the merged-away id as well as the survivor's.
    for (const [x, y] of [
      [b, a],
      [a, b],
    ] as const) {
      const again = await t.db.tenant(ws, (tx) =>
        mergeMembers(tx, { memberId: x, otherMemberId: y, reason: 'again', actor }),
      );
      expect(again).toMatchObject({ alreadyMerged: true, auditIds: [], memberId: first.memberId });
      expect(again.linkId).toBeUndefined();
    }
    expect(await counts(ws)).toEqual(before);
  });
});

describe.skipIf(databaseUrl() === null)('review: organisation rows without staff', () => {
  let t: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const seeded = await seedPeople(t, ws, 'github', [
      ['ana', 'name', 'Ana Community'],
      ['ana', 'email', 'ana@acme.io', true],
      ['ted', 'name', 'Ted Staff'],
      ['ted', 'email', 'ted@acme.io', true],
    ]);
    await t.db.tenant(ws, async (tx) => {
      await tagMember(tx, { memberId: seeded.members.get('ted') as string, tag: 'team' });
      const event = (who: string, externalId: string, daysAgo: number) => ({
        connectionId: seeded.connection,
        externalId,
        identityId: seeded.identities.get(who) as string,
        type: 'issue_opened',
        occurredAt: new Date(Date.now() - daysAgo * DAY),
        ref: 'acme/repo',
        payload: { title: `issue ${externalId}` },
      });
      await tx.insert(schema.activityEvents).values([
        event('ana', 'a1', 2),
        // Staff are busier than the community here, which is the point.
        event('ted', 't1', 2),
        event('ted', 't2', 3),
        event('ted', 't3', 4),
      ]);
      await setWorkspaceSettings(tx, { teamDomains: ['ourcompany.io'] });
      await rebuildOrganisations(tx);
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('counts growth, sources and ninety-day activity over the community alone', async () => {
    const acme = async (team: boolean | undefined) =>
      (
        await t.db.tenant(ws, (tx) => listOrganisations(tx, team === undefined ? {} : { team }))
      ).organisations.find((o) => o.key === 'domain:acme.io');
    const community = await acme(false);
    expect(community).toMatchObject({
      members: 1,
      growth12w: 1,
      activity90d: 1,
      sources: { github: 1 },
    });
    const everybody = await acme(undefined);
    expect(everybody).toMatchObject({
      members: 2,
      growth12w: 2,
      activity90d: 4,
      sources: { github: 2 },
    });
  });
});

describe.skipIf(databaseUrl() === null)('review: erasure and segment statuses', () => {
  let t: TestDatabase;
  let ws: string;
  let people: Map<string, string>;
  let segmentId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    people = (
      await seedPeople(t, ws, 'slack', [
        ['UG', 'name', 'Gil Gone'],
        ['UH', 'name', 'Hal Here'],
      ])
    ).members;
    segmentId = await t.db.tenant(ws, async (tx) => {
      for (const id of people.values()) await tagMember(tx, { memberId: id, tag: 'champion' });
      const segment = await createSegment(tx, {
        name: 'Champions',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
        statuses: [{ key: 'called', label: 'Called', tone: 'healthy' }],
        actor,
      });
      return segment.id;
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  const statusesOf = (memberId: string) =>
    t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx.execute<{ status: string | null; left_at: Date | null }>(
            sql`select status, left_at from segment_memberships where member_id = ${memberId}::uuid`,
          )
        ).rows,
    );

  it('clears a status on a membership that closed before the erasure', async () => {
    const gil = people.get('UG') as string;
    await t.db.tenant(ws, async (tx) => {
      await setSegmentMemberStatus(
        tx,
        { segment: segmentId, memberId: gil, status: 'called' },
        actor,
      );
      // The filter stops matching him: the row closes, the status stays on it as history.
      await untagMember(tx, { memberId: gil, tag: 'champion' });
    });
    const closed = await statusesOf(gil);
    expect(closed.some((r) => r.left_at !== null && r.status === 'called')).toBe(true);

    await redactMember(t.db, ws, { memberId: gil, reason: 'erasure request 2', actor });
    expect((await statusesOf(gil)).every((r) => r.status === null)).toBe(true);
  });
});

describe.skipIf(databaseUrl() === null)('review: Notify me resolves the team only', () => {
  let t: TestDatabase;
  let ws: string;
  let slack: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const seeded = await seedPeople(t, ws, 'slack', [
      ['USTAFF1', 'name', 'Sol Staff'],
      ['USTAFF1', 'email', 'sol@ourcompany.io', true],
      ['UCOMM01', 'name', 'Cora Community'],
      ['UCOMM01', 'email', 'cora@elsewhere.example', true],
    ]);
    slack = seeded.connection;
    await t.db.tenant(ws, async (tx) => {
      await setWorkspaceSettings(tx, { teamDomains: ['ourcompany.io'] });
      await createSegment(tx, { name: 'Watched', actor });
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  const notify = (email: string) =>
    t.db.tenant(ws, (tx) =>
      createRoutingRule(tx, {
        name: `Watched → ${email}`,
        eventTypes: ['segment.entered'],
        filter: { segment: 'Watched' },
        destinationConnectionId: slack,
        destinationUserEmail: email,
        enabled: false,
      }),
    );

  it('makes a DM rule for a team member’s address', async () => {
    const rule = await notify('Sol@OurCompany.io');
    expect(rule.destination).toMatchObject({ kind: 'user', userId: 'USTAFF1' });
  });

  it('refuses a community member’s address exactly as it refuses an unknown one', async () => {
    const community = await notify('cora@elsewhere.example').catch((e: unknown) => e);
    const unknown = await notify('nobody@nowhere.example').catch((e: unknown) => e);
    expect(community).toBeInstanceOf(RequestRefusedError);
    expect(unknown).toBeInstanceOf(RequestRefusedError);
    expect(community).toMatchObject({ code: 'USAGE' });
    expect(unknown).toMatchObject({ code: 'USAGE' });
    // Nothing in the answer tells a caller the address belongs to somebody.
    const shape = (e: unknown, email: string) => (e as Error).message.replace(email, '<address>');
    expect(shape(community, 'cora@elsewhere.example')).toBe(
      shape(unknown, 'nobody@nowhere.example'),
    );
  });
});
