import type { TenantTx } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createSegment, segmentStatus } from '../src/labels.js';
import { listMembers } from '../src/members-list.js';
import { addNoteWithMentions, type NoteMentionService } from '../src/notes.js';

describe.skipIf(databaseUrl() === null)('note mentions and has-notes', () => {
  let t: TestDatabase;
  let ws: string;
  let member: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    member = await t.db.tenant(
      ws,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
  });
  afterAll(async () => {
    await t?.close();
  });
  const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
  it('refuses recipients outside the workspace before saving; retries notify each teammate once', async () => {
    const notify = vi.fn(async () => {});
    const service: NoteMentionService = {
      validate: async (ids) => ids.every((id) => id === 'teammate'),
      notify,
    };
    const input = {
      targetType: 'member' as const,
      targetId: member,
      body: '@Teammate please follow up',
      requestId: 'one',
      mentions: ['teammate', 'teammate'],
    };
    await expect(
      addNoteWithMentions(run, { ...input, mentions: ['outsider'] }, { type: 'user' }, service),
    ).rejects.toThrow(/workspace/);
    expect((await run((tx) => listMembers(tx, { hasNotes: true }))).members).toHaveLength(0);
    const segment = await run((tx) =>
      createSegment(tx, {
        name: 'With notes',
        definition: { filter: { field: 'contact.has_notes', op: 'is', value: true } },
      }),
    );
    const [a, b] = await Promise.all([
      addNoteWithMentions(run, input, { type: 'user' }, service),
      addNoteWithMentions(run, input, { type: 'user' }, service),
    ]);
    expect(a.id).toBe(b.id);
    expect(a.mentions).toEqual(['teammate']);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(
      (await run((tx) => listMembers(tx, { hasNotes: true }))).members.map((m) => m.memberId),
    ).toEqual([member]);
    expect((await run((tx) => listMembers(tx, { hasNotes: false }))).members).toHaveLength(0);
    expect((await run((tx) => segmentStatus(tx, segment.id))).memberCount).toBe(1);
  });
});
