import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  bindContactDelivery,
  getAction,
  listActions,
  memberTimeline,
  operationsAccess,
  reportAction,
} from '../src/index.js';

const alice = { type: 'user', id: 'alice' } as const;
const reporter = operationsAccess({ ...alice, clientId: 'oauth:first' }, false, false);
const bob = { type: 'user', id: 'bob', clientId: 'oauth:second' } as const;
const reader = operationsAccess(bob, false, false);
const owner = operationsAccess({ type: 'user', id: 'owner' }, true, true);

describe.skipIf(databaseUrl() === null)('workspace outreach history', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const { memberId } = await t.db.tenant(ws, async (tx) =>
      seedIdentity(tx, await seedConnection(tx)),
    );
    const input = {
      member_id: memberId,
      kind: 'contact',
      state: 'succeeded',
      operation_key: 'contact',
      update_id: 'sent',
    } as const;
    const contact = await t.db.tenant(ws, (tx) => reportAction(tx, reporter, input));
    return { ws, input, contact };
  }

  it('shares only contact facts across people and clients, even for an admin agent', async () => {
    const { ws, input, contact } = await fixture();
    await fixture();
    await t.db.tenant(ws, async (tx) => {
      const timeline = (a: typeof reader) =>
        memberTimeline(tx, a, { id: input.member_id, limit: 10 });
      for (const a of [
        reader,
        operationsAccess({ ...alice, clientId: 'oauth:second' }, false, false),
        operationsAccess({ type: 'user', id: 'bob' }, false, true),
        operationsAccess(bob, true, false),
      ]) {
        const page = await listActions(tx, a, { limit: 10 });
        const history = await timeline(a);
        const fields = {
          id: contact.id,
          limited: true,
          actor: 'another_reporter',
          parent_id: null,
          run_id: null,
        };
        expect(page.actions).toMatchObject([fields]);
        expect(history.items).toMatchObject([fields]);
        expect(JSON.stringify([page, history])).not.toMatch(/alice|oauth:first/);
        expect(
          (await listActions(tx, a, { limit: 10, actor: reporter.principal })).actions,
        ).toEqual([]);
      }
      for (const a of [
        reporter,
        operationsAccess(alice, false, true),
        owner,
        operationsAccess({ type: 'operator', id: 'terminal' }, true, false),
      ]) {
        const page = await listActions(tx, a, { limit: 10 });
        expect(page.actions).toMatchObject([{ id: contact.id, actor: reporter.principal }]);
        expect(page.actions[0]).not.toHaveProperty('limited');
        expect((await timeline(a)).items[0]).not.toHaveProperty('limited');
      }
      for (const a of [
        operationsAccess(bob, false, true, true),
        operationsAccess(bob, false, false, false, true),
      ]) {
        expect((await listActions(tx, a, { limit: 10 })).actions).toEqual([]);
        expect((await timeline(a)).items).toEqual([]);
      }
      await expect(getAction(tx, reader, contact.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        reportAction(tx, reader, { ...input, parent_id: contact.id }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const own = await reportAction(tx, reader, input);
      expect(own.id).not.toBe(contact.id);
      expect(await reportAction(tx, reader, input)).toEqual(own);
      expect(await reportAction(tx, reporter, input)).toEqual(contact);
    });
  });

  it('pages through full and limited outreach, skipping internal work, plans and failures', async () => {
    const { ws, input, contact } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      for (const kind of ['shortlist', 'team_card', 'profile_sync', 'decision'] as const)
        await reportAction(tx, reporter, { ...input, kind, operation_key: kind });
      for (const state of ['proposed', 'approved', 'declined', 'failed'] as const)
        await reportAction(tx, reporter, { ...input, state, operation_key: state });
      const expected = new Map([[contact.id, true]]);
      for (const [kind, state] of [
        ['invitation', 'attempted'],
        ['thanks', 'unknown'],
        ['welcome', 'succeeded'],
        ['resource', 'attempted'],
      ] as const) {
        const own = await reportAction(tx, reader, { ...input, kind, state, operation_key: kind });
        const shared = await reportAction(tx, reporter, {
          ...input,
          kind,
          state,
          operation_key: kind,
        });
        expected.set(own.id, false);
        expected.set(shared.id, true);
        expect(
          (await listActions(tx, reader, { actor: reader.principal, cursor: shared.id, limit: 10 }))
            .actions,
        ).toEqual([]);
      }
      const all = await listActions(tx, reader, { limit: 50 });
      expect(new Map(all.actions.map((r) => [r.id, !!r.limited]))).toEqual(expected);
      for (const timeline of [false, true]) {
        let cursor: string | undefined;
        const ids: string[] = [];
        do {
          const q = { limit: 1, ...(cursor ? { cursor } : {}) };
          const page = timeline
            ? await memberTimeline(tx, reader, { ...q, id: input.member_id })
            : await listActions(tx, reader, q);
          const rows = 'items' in page ? page.items : page.actions;
          expect(rows).toHaveLength(1);
          const row = rows[0];
          if (!row || ('type' in row && row.type === 'contribution'))
            throw new Error('Expected outreach');
          expect(!!row.limited).toBe(expected.get(row.id));
          ids.push(row.id);
          cursor = page.nextCursor ?? undefined;
        } while (cursor && ids.length <= expected.size);
        expect(ids).toEqual(all.actions.map((r) => r.id));
      }
    });
  });

  it('carries on after a shared contact that failed between two pages', async () => {
    const { ws, input, contact } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      const later = { ...input, state: 'attempted', operation_key: 'later' } as const;
      const first = await reportAction(tx, reporter, later);
      const page = await listActions(tx, reader, { limit: 1 });
      expect(page).toMatchObject({ actions: [{ id: first.id }], nextCursor: first.id });
      await reportAction(tx, reporter, { ...later, state: 'failed', update_id: 'refused' });
      expect((await listActions(tx, reader, { limit: 1, cursor: first.id })).actions).toMatchObject(
        [{ id: contact.id, limited: true }],
      );
    });
  });

  it('answers a contact that was never shared like an unknown cursor', async () => {
    const { ws, input } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      const plan = { ...input, state: 'proposed', operation_key: 'plan' } as const;
      const hidden = await reportAction(tx, reporter, plan);
      const next = { limit: 1, cursor: hidden.id };
      expect((await listActions(tx, reporter, next)).actions).toHaveLength(1);
      expect(await listActions(tx, reader, next)).toEqual({ actions: [], nextCursor: null });
      await reportAction(tx, reporter, { ...plan, state: 'approved', update_id: 'agreed' });
      await bindContactDelivery(tx, reporter, hidden.id, input.member_id, randomUUID());
      expect(await listActions(tx, reader, next)).toEqual({ actions: [], nextCursor: null });
      await reportAction(tx, reporter, { ...plan, state: 'failed', update_id: 'refused' });
      expect(await listActions(tx, reader, next)).toEqual({ actions: [], nextCursor: null });
    });
  });
});
