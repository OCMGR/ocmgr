/**
 * An erasure is one transaction: it has happened or it has not.
 *
 * It used to be two, so a restart between them left the values gone but the
 * matching keys, the labels and the notice to every other system still owed,
 * and a merge, a split or a new label could land in between.
 */
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { rebuildKeys } from '../src/keys.js';
import { tagMember } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { whileErasing } from './helpers/erasure.js';

describe.skipIf(databaseUrl() === null)('an erasure is one transaction', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  /** Ada, Ada's account again beside Cy's own, and Dee. */
  async function world() {
    const ws = await seedWorkspace(t.system);
    const people = await t.db.tenant(ws, async (tx) => {
      const account = async (externalId: string, name: string) => {
        const connectionId = await seedConnection(tx, 'github');
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const { touchedIdentityIds } = await ingest(tx, {
          connectionId,
          ingestRunId,
          activities: [],
          fragments: [
            {
              source: 'github',
              connectionId,
              ingestRunId,
              externalId,
              field: 'name',
              value: name,
              verified: false,
              observedAt: new Date().toISOString(),
            },
          ],
        });
        const id = touchedIdentityIds[0] as string;
        return { id, memberId: await memberOf(tx, id) };
      };
      const ada = await account('X', 'Ada Private');
      const twin = await account('X', 'Ada Private');
      const cy = await account('cy', 'Cy Bystander');
      const dee = await account('dee', 'Dee Bystander');
      const merged = await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: cy.memberId,
        reason: 'synthetic merge',
      });
      await rebuildKeys(tx, 'all');
      await recomputeProfiles(tx, 'all');
      await tagMember(tx, { memberId: ada.memberId, tag: 'champion' });
      return { ada, twin, cy, dee, holder: merged.memberId };
    });
    return { ws, ...people };
  }

  /** Everything the erasure may touch, as text. */
  const everything = async (ws: string) => {
    const out: Record<string, unknown> = {};
    for (const table of [
      'observations',
      'identities',
      'identity_keys',
      'members',
      'member_profiles',
      'member_tags',
      'audit_events',
      'outbound_events',
      'inbound_events',
    ])
      out[table] = (
        await t.superuser.query(
          `select to_jsonb(x) as row from ${table} x where workspace_id = $1 order by to_jsonb(x)::text`,
          [ws],
        )
      ).rows;
    return out;
  };

  it('changes nothing when it is stopped at any statement, and then works', async () => {
    const f = await world();
    const before = await everything(f.ws);
    const request = { memberId: f.ada.memberId, reason: 'erasure request' };
    // Cut the connection at the start, when the redactor has done, and at the end.
    const cut = async (pid: number) => {
      await t.superuser.query('select pg_terminate_backend($1)', [pid]);
    };
    const pidOf = async (tx: { execute: (q: ReturnType<typeof sql>) => Promise<unknown> }) =>
      ((await tx.execute(sql`select pg_backend_pid() as pid`)) as { rows: { pid: number }[] })
        .rows[0]?.pid as number;
    for (const point of ['before', 'after'] as const)
      await expect(
        redactMember(
          whileErasing(t.db, { [point]: async (tx: never) => cut(await pidOf(tx)) }),
          f.ws,
          request,
        ),
      ).rejects.toThrow();
    await expect(
      redactMember(
        {
          ...t.db,
          erasure: (ws, redact, finish) =>
            t.db.erasure(ws, redact, async (tx, redacted) => {
              await finish(tx, redacted);
              await cut(await pidOf(tx));
              return tx.execute(sql`select 1`) as never;
            }),
        },
        f.ws,
        request,
      ),
    ).rejects.toThrow();
    expect(await everything(f.ws)).toEqual(before);

    const done = await redactMember(t.db, f.ws, request);
    expect(done).toMatchObject({ memberId: f.ada.memberId, identities: 1, tags: 1 });
    expect(done.twins).toEqual([{ identityId: f.twin.id, memberId: f.holder }]);
    const left = JSON.stringify(await everything(f.ws));
    expect(left).not.toContain('Ada Private');
    expect(left).toContain('Cy Bystander');
    const notices = await t.db.tenant(f.ws, (tx) =>
      tx.execute(sql`select 1 from outbound_events where topic = 'member.redacted'`),
    );
    expect(notices.rows).toHaveLength(1);
  });

  it('makes a merge, a label and a second erasure wait for all of it', async () => {
    const f = await world();
    const waiting: Promise<unknown>[] = [];
    let finished = false;
    const seen: boolean[] = [];
    const queue = (run: () => Promise<unknown>) =>
      waiting.push(
        run().then((value) => {
          seen.push(finished);
          return value;
        }),
      );
    await redactMember(
      whileErasing(t.db, {
        after: async () => {
          queue(() =>
            t.db.tenant(f.ws, (tx) =>
              mergeMembers(tx, {
                memberId: f.holder,
                otherMemberId: f.dee.memberId,
                reason: 'synthetic merge',
              }),
            ),
          );
          queue(() =>
            t.db.tenant(f.ws, (tx) => tagMember(tx, { memberId: f.dee.memberId, tag: 'since' })),
          );
          await new Promise((r) => setTimeout(r, 200));
          expect(seen).toEqual([]);
          // From here to the commit nothing yields to them.
          finished = true;
        },
      }),
      f.ws,
      { memberId: f.ada.memberId, reason: 'erasure request' },
    );
    await Promise.all(waiting);
    expect(seen).toEqual([true, true]);
    const [cy, dee, keys] = await t.db.tenant(f.ws, async (tx) => [
      await memberOf(tx, f.cy.id),
      await memberOf(tx, f.dee.id),
      await tx.select().from(schema.identityKeys),
    ]);
    expect(cy).toBe(dee);
    expect(keys.filter((k) => [f.ada.id, f.twin.id].includes(k.identityId))).toEqual([]);
    expect(JSON.stringify(await everything(f.ws))).not.toContain('Ada Private');
  });
});
