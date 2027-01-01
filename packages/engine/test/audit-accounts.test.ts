/**
 * A merge row in History names its two accounts and the member
 * they belong to, so "Undo this merge" says which merge it undoes.
 */
import { link } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedAdditionalWorkspace,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { addIdentityFragment } from '../src/fragments.js';
import { listAudit, splitMemberIdentity, unmergeLink } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('merge rows in the audit trail', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('names the choices for an unknown action without assuming a terminal', async () => {
    const ws = await seedWorkspace(t.system);
    await expect(t.db.tenant(ws, (tx) => listAudit(tx, { action: 'nonsense' }))).rejects.toThrow(
      /Unknown audit action "nonsense"\. Use kind merges, undone, splits or erasure-refusals/,
    );
  });

  it('carries both accounts, masked, with their current member', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, b } = await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx, 'github');
      const a = await seedIdentity(tx, conn, { externalId: 'ada' });
      const b = await seedIdentity(tx, conn, { externalId: 'primary_email:ada@acme.io' });
      await link(tx, b.id, a.id, {
        confidence: 1,
        method: 'manual',
        createdBy: { type: 'user' },
        pinned: true,
      });
      return { a, b };
    });
    const page = await t.db.tenant(ws, (tx) => listAudit(tx, { action: 'link.added' }));
    const [row] = page.events;
    expect(row?.accounts).toHaveLength(2);
    const labels = (row?.accounts ?? []).map((account) => account.label).sort();
    expect(labels).toEqual(['github:ada', 'github:primary_email:a***@acme.io']);
    const members = new Set((row?.accounts ?? []).map((account) => account.memberId));
    expect(members.size).toBe(1);
    expect([a.memberId, b.memberId]).toContain([...members][0]);
  });

  it('keeps distinct accounts with matching labels and omits moved corrections', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx, 'github');
      const a = await seedIdentity(tx, conn, { externalId: 'ada@example.org', activity: 5 });
      const b = await seedIdentity(tx, conn, { externalId: 'alix@example.org' });
      await addIdentityFragment(tx, {
        memberId: b.memberId,
        source: 'manual',
        field: 'title',
        value: 'Organizer',
      });
      await link(tx, a.id, b.id, { confidence: 1, method: 'manual', createdBy: { type: 'user' } });
      const [event] = (await listAudit(tx, { action: 'member.merged' })).events;
      expect(event?.subjects.moved).toHaveLength(2);
      expect(event?.accounts?.map((account) => account.label)).toEqual([
        'github:a***@example.org',
        'github:a***@example.org',
      ]);
      expect(event?.accounts?.map((account) => account.identityId).sort()).toEqual(
        [a.id, b.id].sort(),
      );
    });
  });

  it('keeps correction reattachments out of History and undo totals while preserving the audit record', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      const a = await seedIdentity(tx, conn);
      const b = await seedIdentity(tx, conn);
      const by = { type: 'user' } as const;
      const meta = { confidence: 1, method: 'manual', createdBy: by } as const;
      const first = await link(tx, a.id, b.id, meta);
      await unmergeLink(tx, first.linkId, { by, allowRelink: true });
      const c = await seedIdentity(tx, conn);
      const d = await seedIdentity(tx, conn);
      for (const source of ['manual', 'api:example']) {
        await addIdentityFragment(tx, {
          memberId: c.memberId,
          source,
          field: 'title',
          value: 'Organizer',
        });
      }
      await link(tx, c.id, d.id, meta);
      await splitMemberIdentity(tx, c.id, { by });

      const undone = await listAudit(tx, { kind: 'undone', limit: 1 });
      expect(undone.total).toBe(1);
      expect(undone.nextCursor).toBeUndefined();
      expect(undone.events[0]?.subjects.linkId).toBe(first.linkId);
      const history = await listAudit(tx);
      expect(history.events.filter((e) => e.action === 'link.removed')).toEqual(undone.events);
      expect(history.events.some((e) => e.action === 'identity.split')).toBe(true);
      expect((await listAudit(tx, { action: 'link.removed' })).total).toBe(3);
    });
  });
  it('says when a merge has since been undone, and only then', async () => {
    const ws = await seedWorkspace(t.system);
    const added = await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx, 'github');
      const ids: string[] = [];
      for (const [a, b] of [
        ['ada', 'ada-work'],
        ['grace', 'grace-work'],
      ] as const) {
        const one = await seedIdentity(tx, conn, { externalId: a });
        const two = await seedIdentity(tx, conn, { externalId: b });
        const made = await link(tx, one.id, two.id, {
          confidence: 1,
          method: 'manual',
          createdBy: { type: 'user' },
        });
        ids.push(made.linkId);
      }
      return ids;
    });
    await t.db.tenant(ws, (tx) => unmergeLink(tx, added[0] as string, { by: { type: 'user' } }));
    const page = await t.db.tenant(ws, (tx) => listAudit(tx, { action: 'link.added' }));
    const undone = new Map(page.events.map((e) => [e.subjects.linkId, e.undone]));
    expect(undone.get(added[0])).toBe(true);
    expect(undone.get(added[1])).toBeUndefined();
  });
  it('names the member a split went to, whoever holds the account now', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx, 'github');
      // Survivorship goes to the busier member, so the order of random ids cannot matter.
      const one = await seedIdentity(tx, conn, { externalId: 'ada', activity: 1 });
      const two = await seedIdentity(tx, conn, { externalId: 'grace' });
      const other = await seedIdentity(tx, conn, { externalId: 'joan', activity: 2 });
      const how = { confidence: 1, method: 'manual', createdBy: { type: 'user' } } as const;
      await link(tx, one.id, two.id, how);
      await splitMemberIdentity(tx, two.id, { by: { type: 'user' } });
      // The account moves again, and the member it went to is then merged away.
      await link(tx, two.id, other.id, how);
    });
    const page = await t.db.tenant(ws, (tx) => listAudit(tx, { action: 'identity.split' }));
    const [row] = page.events;
    const survivor = await t.db.tenant(ws, async (tx) => {
      const found = await tx.execute<{ member_id: string }>(
        sql`select member_id from identities where external_id='grace'`,
      );
      return found.rows[0]?.member_id;
    });
    expect(row?.movedTo?.memberId).toBe(survivor);
    expect(row?.movedTo?.memberId).not.toBe(row?.subjects.from);
    expect(row?.movedTo?.memberId).not.toBe(row?.subjects.to);
  });
  it('lists workspace creation in the source, or in a terminal root itself', async () => {
    const actor = { type: 'operator' as const, id: 'test-operator' };
    const root = await seedAdditionalWorkspace(
      t,
      {
        origin: 'terminal',
        name: 'Audit root',
        addOwnerMember: false,
        actor,
      },
      {},
    );
    const child = await seedAdditionalWorkspace(
      t,
      {
        origin: 'terminal',
        name: 'Audit child',
        fromWorkspaceId: root.id,
        addOwnerMember: false,
        actor,
      },
      {},
    );
    const page = await t.db.tenant(root.id, (tx) => listAudit(tx, { action: 'workspace.created' }));
    expect(page.events).toHaveLength(2);
    expect(page.events.map((event) => event.subjects)).toEqual(
      expect.arrayContaining([{ workspaceId: root.id }, { workspaceId: child.id }]),
    );
    expect(
      (await t.db.tenant(child.id, (tx) => listAudit(tx, { action: 'workspace.created' }))).events,
    ).toEqual([]);
  });
});
