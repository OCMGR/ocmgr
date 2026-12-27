import { randomUUID } from 'node:crypto';
import { lockWorkspace, schema } from '@ocmgr/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  actionQuery,
  addToSegment,
  createSegment,
  listActions,
  operationsAccess,
  redactMember,
  reportAction,
  tagMember,
} from '../src/index.js';

const owner = operationsAccess({ type: 'user', id: 'owner' }, true, true);

describe.skipIf(databaseUrl() === null)('community action filters', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  let ws: string;
  let ada: string;
  let grace: string;
  let staff: string;
  let segment: string;
  /** Record name by action id, so an assertion reads as names. */
  let names: Map<string, string>;

  beforeEach(async () => {
    ws = await seedWorkspace(t.system);
    names = new Map();
    await t.db.tenant(ws, async (tx) => {
      // Tags and segments need the exclusive fence before a report shares it.
      await lockWorkspace(tx, 'exclusive');
      const tightknit = await seedConnection(tx, 'generic');
      const slack = await seedConnection(tx, 'generic');
      const github = await seedConnection(tx);
      const people = [
        await seedIdentity(tx, github),
        await seedIdentity(tx, github),
        await seedIdentity(tx, github),
      ].map((p) => p.memberId) as [string, string, string];
      [ada, grace, staff] = people;
      const record = async (
        name: string,
        connection: string,
        member: string | null,
        kind: string,
        day: number,
      ) => {
        const [action] = await tx
          .insert(schema.communityActions)
          .values({
            principal: 'workspace',
            clientId: connection,
            operationKey: name,
            kind,
            state: 'succeeded',
            evidence: 'confirmed',
            occurredAt: new Date(Date.UTC(2026, 10, day, 12)),
          })
          .returning();
        await tx.insert(schema.communityActionSubjects).values({
          actionId: action?.id as string,
          memberId: member,
          role: member ? 'subject' : 'execution',
          occurredAt: new Date(Date.UTC(2026, 10, day, 12)),
        });
        names.set(action?.id as string, name);
      };
      await record('ada 1', tightknit, ada, 'milestone_completed', 1);
      await record('grace 2', tightknit, grace, 'award_given', 2);
      await record('staff 3', tightknit, staff, 'award_given', 3);
      await record('ada 4', tightknit, ada, 'event_registered', 4);
      await record('workflow 5', slack, null, 'slack_workflow', 5);
      const welcome = await reportAction(tx, owner, {
        member_id: ada,
        kind: 'welcome',
        state: 'succeeded',
        operation_key: 'welcome',
        update_id: 'sent',
      });
      names.set(welcome.id, 'ada welcome');
      await tagMember(tx, { memberId: staff, tag: 'team' });
      await tagMember(tx, { memberId: grace, tag: 'Champion' });
      segment = (await createSegment(tx, { name: 'Regulars' })).id;
      await addToSegment(tx, { segment, memberIds: [ada, staff] });
      const [acme] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:acme.example', kind: 'email_domain', name: 'Acme' })
        .returning();
      await tx
        .insert(schema.organisationMembers)
        .values([ada, grace].map((memberId) => ({ organisationId: acme?.id as string, memberId })));
    });
  });

  const page = (input: Record<string, unknown>) =>
    t.db.tenant(ws, async (tx) => {
      const { actions, nextCursor } = await listActions(tx, owner, actionQuery.parse(input));
      return { rows: actions.map((a) => names.get(a.id)), nextCursor };
    });
  const list = async (input: Record<string, unknown>) => (await page(input)).rows;

  it('returns everything when no filter is given', async () => {
    expect(await list({})).toEqual([
      'ada welcome',
      'workflow 5',
      'ada 4',
      'staff 3',
      'grace 2',
      'ada 1',
    ]);
  });

  it('narrows by source, team, segment, organization and tag', async () => {
    expect(await list({ source: 'generic' })).toEqual(['ada 4', 'staff 3', 'grace 2', 'ada 1']);
    expect(await list({ source: 'slack' })).toEqual(['workflow 5']);
    expect(await list({ source: 'github' })).toEqual([]);
    // A workflow run has no member, so it is not staff.
    expect(await list({ team: false })).toEqual([
      'ada welcome',
      'workflow 5',
      'ada 4',
      'grace 2',
      'ada 1',
    ]);
    expect(await list({ team: true })).toEqual(['staff 3']);
    for (const reference of [segment, 'Regulars'])
      expect(await list({ segment: reference })).toEqual([
        'ada welcome',
        'ada 4',
        'staff 3',
        'ada 1',
      ]);
    expect(await list({ organisation: 'domain:acme.example' })).toEqual([
      'ada welcome',
      'ada 4',
      'grace 2',
      'ada 1',
    ]);
    expect(await list({ organisation: 'domain:nobody.example' })).toEqual([]);
    expect(await list({ actor_tags: ['champion', 'team'] })).toEqual(['staff 3', 'grace 2']);
  });

  it('combines filters with each other, dates and pages', async () => {
    const filters = {
      record_type: 'member_event',
      segment,
      team: false,
      organisation: 'domain:acme.example',
    };
    const first = await page({ ...filters, limit: 1 });
    expect(first.rows).toEqual(['ada 4']);
    const second = await page({ ...filters, limit: 1, cursor: first.nextCursor });
    expect(second).toEqual({ rows: ['ada 1'], nextCursor: null });
    expect(await list({ ...filters, until: '2026-11-04T12:00:00Z' })).toEqual(['ada 1']);
    expect(await list({ ...filters, since: '2026-11-04T12:00:00Z' })).toEqual(['ada 4']);
    expect(await list({ ...filters, member_id: grace })).toEqual([]);
  });

  it('drops a member who left the segment and an organization awaiting erasure', async () => {
    await t.superuser.query(
      'update segment_memberships set left_at=now() where workspace_id=$1 and member_id=$2',
      [ws, ada],
    );
    await t.superuser.query(
      'update organisation_members set erasure_pending=true where workspace_id=$1 and member_id=$2',
      [ws, ada],
    );
    expect(await list({ segment })).toEqual(['staff 3']);
    expect(await list({ organisation: 'domain:acme.example' })).toEqual(['grace 2']);
  });

  it('never shows an erased member under a filter', async () => {
    await redactMember(t.db, ws, { memberId: ada, reason: 'erasure request' });
    expect(await list({ team: false })).toEqual(['workflow 5', 'grace 2']);
    expect(await list({ segment })).toEqual(['staff 3']);
    expect(await list({ organisation: 'domain:acme.example' })).toEqual(['grace 2']);
  });

  it('refuses an unknown segment or tag and blank values', async () => {
    await expect(list({ segment: randomUUID() })).rejects.toThrow(/segment/i);
    await expect(list({ actor_tags: ['nobody has this'] })).rejects.toThrow('unknown tag');
    for (const input of [{ segment: ' ' }, { organisation: '' }, { actor_tags: [] }])
      expect(actionQuery.safeParse(input).success).toBe(false);
  });
});
