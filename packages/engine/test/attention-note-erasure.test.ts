import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { recordEvent } from '../../events/src/log.js';
import { pruneOperations } from '../src/attention-job.js';
import { openAttention, operationsAccess, redactMember, triage } from '../src/index.js';

const owner = operationsAccess({ type: 'user', id: 'ana' }, true, true);
const note = 'Ada Lovelace (ada@example.com) says this delivery was hers';

describe.skipIf(databaseUrl() === null)('Needs attention notes and member erasure', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  async function fixture(source: 'workflow' | 'sink') {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      const { memberId } = await seedIdentity(tx, connection, { externalId: 'ada' });
      const event = await recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: memberId, sources: ['github'] },
      });
      const { rows } = await tx.execute<{ id: string }>(sql`
        insert into workflow_dispatches(definition_id, tenant, destination_id, event_key, transport_id)
        values (gen_random_uuid(), ${ws}, 'des_hook', ${event.id}, ${`tr_${event.id}`}) returning id`);
      const item = await openAttention(
        tx,
        {
          source,
          key: 'failed',
          service: 'Welcome',
          reason: 'failed',
          principal: 'workspace',
          client: '',
        },
        source === 'workflow'
          ? { operation: 'run', dispatchId: rows[0]?.id ?? '' }
          : { operation: 'sink:delivery:1', deliveryId: 'delivery' },
      );
      const noted = await triage(tx, owner, {
        id: item.id,
        version: item.version,
        key: 'note',
        action: 'comment',
        comment: note,
      });
      expect(noted.activity.map((a) => a.comment)).toContain(note);
      return { ws, memberId, item: item.id };
    });
  }
  const notes = async (ws: string) =>
    (
      await t.db.tenant(ws, (tx) =>
        tx.execute<{ comment: string }>(
          sql`select comment from attention_activity where comment is not null`,
        ),
      )
    ).rows.map((r) => r.comment);

  it('clears a note on an item of the member’s own workflow history', async () => {
    const f = await fixture('workflow');
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'request' });
    expect(await notes(f.ws)).toEqual([]);
  });

  it('leaves a note once that workflow history has expired', async () => {
    const f = await fixture('workflow');
    await t.superuser.query(
      `update workflow_dispatches set created_at = now() - interval '15 days' where workspace_id = $1`,
      [f.ws],
    );
    await pruneOperations(t.db);
    await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'request' });
    expect(await notes(f.ws)).toEqual([note]);
  });

  it('leaves a note on any other item, also when the erasure is repeated', async () => {
    const f = await fixture('sink');
    for (let run = 0; run < 2; run++) {
      await redactMember(t.db, f.ws, { memberId: f.memberId, reason: 'request' });
      expect(await notes(f.ws)).toEqual([note]);
    }
  });
});
