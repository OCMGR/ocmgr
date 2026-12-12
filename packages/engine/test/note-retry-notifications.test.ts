import { schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { addNote, addNoteWithMentions, redactMember } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('note notification retry recovery', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const member = await run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
    return { ws, run, member };
  }

  it('detects mentions when omitted, respects an explicit empty list and notifies only once', async () => {
    const { run, member } = await fixture();
    const notified: string[] = [];
    const service = {
      detect: async () => ['teammate'],
      validate: async (ids: string[]) => ids.every((id) => id === 'teammate'),
      notify: async ({ userId }: { userId: string }) => {
        notified.push(userId);
      },
    };
    const input = {
      targetType: 'member' as const,
      targetId: member.memberId,
      body: '@Ada please follow up',
      requestId: 'detected-note',
    };
    const actor = { type: 'user' as const, id: 'reviewer' };
    const first = await addNoteWithMentions(run, input, actor, service);
    expect(first.mentions).toEqual(['teammate']);
    await addNoteWithMentions(run, input, actor, service);
    expect(notified).toEqual(['teammate']);
    const explicit = await addNoteWithMentions(
      run,
      { ...input, requestId: 'explicit-note', mentions: [] },
      actor,
      service,
    );
    expect(explicit.mentions).toEqual([]);
  });

  it('resumes unclaimed note notifications after a crash immediately after commit', async () => {
    const { run, member } = await fixture();
    const input = {
      targetType: 'member' as const,
      targetId: member.memberId,
      body: 'Please follow up',
      mentions: ['teammate'],
      requestId: 'review-note',
      idempotency_key: 'review-note-key',
    };
    const actor = { type: 'user' as const, id: 'reviewer' };
    // This is the committed state at the gap between addNoteWithMentions' run()
    // and notifyNoteMentions(), before any recipient has been claimed.
    const note = await run((tx) => addNote(tx, input, actor));
    // A surface with no mail service must leave the claims outstanding.
    await addNoteWithMentions(run, input, actor);
    let notifications = 0;
    const result = await addNoteWithMentions(
      run,
      { ...input, mentions: ['retry-stranger'] },
      actor,
      {
        validate: async () => {
          throw new Error('Retry input must not be validated');
        },
        notify: async ({ userId }) => {
          expect(userId).toBe('teammate');
          notifications++;
        },
      },
    );
    expect(result.id).toBe(note.id);
    expect(notifications).toBe(1);
  });

  it('resumes after a crash between recipient claims using only stored recipients', async () => {
    const { run, member } = await fixture();
    const actor = { type: 'user' as const, id: 'reviewer' };
    const input = {
      targetType: 'member' as const,
      targetId: member.memberId,
      body: 'Follow up',
      mentions: ['alice', 'bob', 'bob', 'carol'],
      requestId: 'partial',
      idempotency_key: 'partial',
    };
    const attempted: string[] = [];
    await expect(
      addNoteWithMentions(run, input, actor, {
        validate: async () => true,
        notify: async ({ userId }) => {
          attempted.push(userId);
          throw new Error('process crash');
        },
      }),
    ).rejects.toThrow('process crash');
    expect(attempted).toEqual(['alice']);
    const service = {
      validate: async () => {
        throw new Error('must not validate retry');
      },
      notify: async ({ userId }: { userId: string }) => {
        attempted.push(userId);
      },
    };
    const replay = { ...input, mentions: ['retry-stranger'], body: 'Regenerated' };
    expect((await addNoteWithMentions(run, replay, actor, service)).replayed).toBe(true);
    await addNoteWithMentions(run, replay, actor, service);
    expect(attempted).toEqual(['alice', 'bob', 'carol']);
  });

  it.each(['deletedAt', 'redactedAt'] as const)(
    'does not resume notifications for a stored note with %s',
    async (field) => {
      const { ws, run, member } = await fixture();
      const actor = { type: 'user' as const, id: 'reviewer' };
      const input = {
        targetType: 'member' as const,
        targetId: member.memberId,
        body: 'Follow up',
        mentions: ['alice'],
        requestId: 'unavailable',
        idempotency_key: 'unavailable',
      };
      const note = await run((tx) => addNote(tx, input, actor));
      if (field === 'redactedAt') {
        await redactMember(t.db, ws, { memberId: member.memberId, reason: 'test erasure' });
      } else {
        await run((tx) =>
          tx
            .update(schema.notes)
            .set({ deletedAt: new Date() })
            .where(eq(schema.notes.id, note.id)),
        );
      }
      let calls = 0;
      await addNoteWithMentions(run, input, actor, {
        validate: async () => true,
        notify: async () => {
          calls++;
        },
      });
      expect(calls).toBe(0);
    },
  );
});
