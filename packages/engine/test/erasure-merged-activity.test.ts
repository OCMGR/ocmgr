/**
 * Two people merged by mistake, one of whom is then erased: what the other did
 * in between is theirs, and whoever has not read of it yet still must.
 */
import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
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
import { addIdentityFragment } from '../src/fragments.js';
import { ingest } from '../src/index.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { splitMemberIdentity } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('activity recorded during a mistaken merge', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /** One message by this account, as an import brings it in. */
  async function message(tx: TenantTx, connectionId: string, who: string): Promise<string> {
    const externalId = randomUUID();
    const ingestRunId = await seedIngestRun(tx, connectionId);
    await ingest(tx, {
      connectionId,
      ingestRunId,
      fragments: [
        {
          source: 'discourse',
          connectionId,
          externalId: who,
          field: 'handle',
          value: who,
          verified: false,
          observedAt: new Date().toISOString(),
          ingestRunId,
        },
      ],
      activities: [
        {
          source: 'discourse',
          connectionId,
          externalId,
          identityExternalId: who,
          type: 'message',
          occurredAt: new Date().toISOString(),
          ref: `https://forum.example/${who}`,
          ingestRunId,
          payload: {},
        },
      ],
    });
    return externalId;
  }

  it('goes on naming the other person, under the member they now are', async () => {
    const ws = await seedWorkspace(t.system);
    const identity = async (tx: TenantTx, who: string) =>
      (
        await tx.execute<{ id: string; member: string }>(
          sql`select id, member_id as member from identities where external_id=${who}`,
        )
      ).rows[0] as { id: string; member: string };
    const { connection, ada } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'discourse');
      await message(tx, connection, 'ada');
      await message(tx, connection, 'ada');
      await message(tx, connection, 'bo');
      const ada = await identity(tx, 'ada');
      const bo = await identity(tx, 'bo');
      const { memberId } = await mergeMembers(tx, {
        memberId: ada.member,
        otherMemberId: bo.member,
      });
      expect(memberId).toBe(ada.member);
      return { connection, ada };
    });
    const during = await t.db.tenant(ws, async (tx) => ({
      ada: await message(tx, connection, 'ada'),
      bo: await message(tx, connection, 'bo'),
    }));
    const event = (tx: TenantTx, externalId: string) =>
      tx
        .execute<{ id: string; payload: Record<string, unknown>; redacted_at: string | null }>(
          sql`select e.id, e.payload, e.redacted_at from outbound_events e
              where e.id::text = ${externalId}
                or e.activity_id = (select id::text from activity_events where external_id=${externalId})`,
        )
        .then(({ rows }) => rows[0]);
    const events = await t.db.tenant(ws, async (tx) => {
      const ids = { ada: await event(tx, during.ada), bo: await event(tx, during.bo) };
      expect(ids.bo?.payload.member_id).toBe(ada.member);
      // A workflow ran on each, and was told they were Ada's.
      for (const row of [ids.ada, ids.bo])
        await tx.execute(sql`with f as (
          insert into workflow_definitions(principal,client_id,subscription_id,revision,enabled,plan)
          values('p','c',${randomUUID()},1,true,'{}') returning id, subscription_id)
          insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id)
          select id,'tenant',subscription_id,${row?.id},'transport' from f`);
      return { ada: ids.ada?.id as string, bo: ids.bo?.id as string };
    });
    await t.db.tenant(ws, async (tx) =>
      splitMemberIdentity(tx, (await identity(tx, 'bo')).id, {
        by: { type: 'user' },
        reason: 'Two people',
        allowPinned: true,
      }),
    );
    await redactMember(t.db, ws, { memberId: ada.member, reason: 'asked to be forgotten' });

    await t.db.tenant(ws, async (tx) => {
      const bo = await identity(tx, 'bo');
      expect(bo.member).not.toBe(ada.member);
      const theirs = await event(tx, events.bo);
      expect(theirs?.redacted_at).toBeNull();
      expect(theirs?.payload).toMatchObject({
        member_id: bo.member,
        identity_id: bo.id,
        type: 'message',
        ref: 'https://forum.example/bo',
      });
      const erased = await event(tx, events.ada);
      expect(erased?.redacted_at).not.toBeNull();
      expect(erased?.payload).not.toHaveProperty('ref');
      expect((await tx.execute(sql`select 1 from workflow_dispatches`)).rows).toEqual([]);
    });
  });

  it('says a member changed when all they gained was another source', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'discourse');
      await message(tx, connection, 'cy');
      const { rows } = await tx.execute<{ member: string }>(
        sql`select member_id as member from identities where external_id='cy'`,
      );
      const memberId = rows[0]?.member as string;
      const updates = async () =>
        (
          await tx.execute<{
            payload: { changed: string[] };
          }>(sql`select payload from outbound_events
            where topic='member.updated' and payload->>'member_id'=${memberId}`)
        ).rows.length;
      const add = (source: string, value: string) =>
        addIdentityFragment(tx, { memberId, source, field: 'title', value });
      await add('manual', 'Engineer');
      const before = await updates();
      // The person's own word wins, so the record reads the same.
      await add('enrichment:pdl', 'Manager');
      expect(await updates()).toBe(before + 1);
      await add('enrichment:pdl', 'Director');
      expect(await updates()).toBe(before + 1);
    });
  });
});
