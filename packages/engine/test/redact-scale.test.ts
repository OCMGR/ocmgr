import { randomUUID } from 'node:crypto';
import { schema, scopeOverlapsWhere, scopeWhere, wholeScope } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('erasure of large registration histories', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('preserves separate historical windows, open bounds and millisecond endpoints', async () => {
    const ws = await seedWorkspace(t.system);
    const member = randomUUID();
    const unrelated = randomUUID();
    const end = new Date('2026-01-02T03:04:05.123Z');
    const start = new Date('2026-01-03T03:04:05.456Z');
    const scope = {
      ...wholeScope([member]),
      whole: [],
      windows: [
        { memberId: member, from: null, to: end },
        { memberId: member, from: start, to: null },
      ],
    };
    await t.db.tenant(ws, async (tx) => {
      for (const [id, at, expected] of [
        [member, new Date(end.getTime() - 1), true],
        [member, end, true],
        [member, new Date(end.getTime() + 1), false],
        [member, new Date(start.getTime() - 1), false],
        [member, start, true],
        [member, new Date(start.getTime() + 1), true],
        [unrelated, end, false],
      ] as const) {
        const result = await tx.execute<{ covered: boolean }>(sql`
          select ${scopeWhere(scope, sql`${id}::uuid`, sql`${at.toISOString()}::timestamptz`)} as covered`);
        expect(result.rows[0]?.covered).toBe(expected);
      }
      const overlap = await tx.execute<{ covered: boolean }>(
        sql`select ${scopeOverlapsWhere(
          scope,
          sql`${member}::uuid`,
          sql`${end.toISOString()}::timestamptz`,
          sql`${start.toISOString()}::timestamptz`,
        )} as covered`,
      );
      expect(overlap.rows[0]?.covered).toBe(true);
      const empty = await tx.execute<{ covered: boolean }>(
        sql`select ${scopeWhere(
          wholeScope([]),
          sql`${member}::uuid`,
          sql`${end.toISOString()}::timestamptz`,
        )} as covered`,
      );
      expect(empty.rows[0]?.covered).toBe(false);
    });
  });

  // Erasing 65,536 identities needs timeout headroom on loaded workstations.
  it('counts each judgment once and erases a member beyond the scalar bind limit', async () => {
    const ws = await seedWorkspace(t.system);
    const memberId = randomUUID();
    const pairs = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const bystanderId = randomUUID();
      await tx.insert(schema.members).values([{ id: memberId }, { id: bystanderId }]);
      // Registrations on one connection count as one account toward the cluster cap.
      // An erasure must also work for oversized historical merges needing repair.
      const ids = await tx.execute<{ id: string }>(sql`
        insert into identities(workspace_id, connection_id, member_id, source_kind, external_id)
        select ${ws}::uuid, ${connectionId}::uuid, ${memberId}::uuid, 'generic', 'registration-' || n
        from generate_series(1,65536) n returning id`);
      const ends = [ids.rows[0]?.id, ids.rows.at(-1)?.id].sort() as [string, string];
      const low = '00000000-0000-0000-0000-000000000001';
      const high = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
      await tx.insert(schema.identities).values(
        [low, high].map((id) => ({
          id,
          memberId: bystanderId,
          connectionId,
          sourceKind: 'generic' as const,
          externalId: id,
        })),
      );
      // Both ends of the oversized identity set lose their images; a different
      // member's image must survive the same array-based delete.
      await tx.insert(schema.entityImages).values(
        [...ends, low].map((identityId) => ({
          identityId,
          sourceDigest: identityId,
          sourceVersion: identityId,
          contentDigest: identityId,
          image: Buffer.from(identityId),
          kind: 'photo',
        })),
      );
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const runId = randomUUID();
      await tx.insert(schema.migrationRuns).values({
        id: runId,
        connectionId,
        ingestRunId,
        sourceWorkspace: 'historical-community',
      });
      await tx.execute(sql`
        insert into migration_records(workspace_id, run_id, connection_id, dataset, external_key, external_id, identity_id, data)
        select ${ws}::uuid, ${runId}::uuid, ${connectionId}::uuid, 'activities', i.id::text, i.external_id, i.id,
          '{"title":"private imported history"}'::jsonb
        from identities i where i.member_id = ${memberId}::uuid or i.id = ${low}::uuid`);
      await tx.execute(sql`
        insert into migration_record_identities(workspace_id, record_id, identity_id)
        select workspace_id, id, identity_id from migration_records where run_id = ${runId}::uuid`);
      // This copy is attributable only through the record-identity relation.
      await tx.execute(sql`update migration_records set identity_id = null
        where run_id = ${runId}::uuid and external_id = 'registration-1'`);
      return tx
        .insert(schema.judgments)
        .values(
          [
            [ends[0], ends[1]],
            [low, ends[0]],
            [ends[1], high],
            [low, high],
          ].map(([a, b]) => ({
            aIdentityId: a as string,
            bIdentityId: b as string,
            provider: 'fake',
            model: 'test',
            question: 'same_person',
            probability: 0.5,
            stateHash: 'private-state-hash',
          })),
        )
        .returning({ id: schema.judgments.id });
    });
    const result = await redactMember(t.db, ws, { memberId, reason: 'erasure request' }).catch(
      (error: unknown) => ({
        databaseError: (error as { cause?: { code?: string } }).cause?.code ?? 'query_failed',
        queryStart: (error as { query?: string }).query?.slice(0, 160),
        parameters: (error as { params?: unknown[] }).params?.length,
      }),
    );
    expect(result).toMatchObject({ identities: 65536, judgments: 3 });
    const images = await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages));
    expect(images.map((row) => row.identityId)).toEqual(['00000000-0000-0000-0000-000000000001']);
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgments));
    expect(
      rows
        .filter((row) => row.redactedAt !== null)
        .map((row) => row.id)
        .sort(),
    ).toEqual(
      pairs
        .slice(0, 3)
        .map((row) => row.id)
        .sort(),
    );
    expect(
      rows.filter((row) => row.redactedAt !== null).every((row) => row.stateHash === null),
    ).toBe(true);
    expect(rows.find((row) => row.id === pairs[3]?.id)?.stateHash).toBe('private-state-hash');
    const migration = await t.db.tenant(ws, (tx) =>
      tx.execute<{ erased: number; retained: number }>(sql`
      select count(*) filter(where data is null)::int as erased,
        count(*) filter(where data is not null)::int as retained from migration_records`),
    );
    expect(migration.rows[0]).toEqual({ erased: 65536, retained: 1 });
    const audits = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'member.redacted')),
    );
    expect(audits).toHaveLength(1);
  }, 300_000);

  it('clears large attributed tag and note histories on a live twin holder', async () => {
    const ws = await seedWorkspace(t.system);
    const erased = randomUUID();
    const holder = randomUUID();
    const bystander = randomUUID();
    await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'github');
      const second = await seedConnection(tx, 'github');
      await tx.insert(schema.members).values([erased, holder, bystander].map((id) => ({ id })));
      await tx.insert(schema.identities).values([
        { memberId: erased, connectionId: first, sourceKind: 'github', externalId: '100' },
        { memberId: holder, connectionId: second, sourceKind: 'github', externalId: '100' },
        { memberId: holder, connectionId: second, sourceKind: 'github', externalId: '200' },
      ]);
      await tx.execute(
        sql`insert into tags(name) select 'tag-' || n from generate_series(1,22000) n`,
      );
      await tx.execute(sql`insert into member_tags(member_id, tag_id)
        select ${holder}::uuid, id from tags`);
      await tx.execute(sql`insert into member_tags(member_id, tag_id)
        select ${bystander}::uuid, id from tags limit 1`);
      await tx.execute(sql`insert into notes(member_id, body, request_id)
        select ${holder}::uuid, 'private note', 'note-' || n from generate_series(1,65536) n`);
      await tx
        .insert(schema.notes)
        .values({ memberId: bystander, body: 'keep this note', requestId: 'bystander' });
      await tx.execute(sql`insert into note_revisions(note_id, body)
        select id, body from notes where request_id in ('note-1', 'note-65536', 'bystander')`);
    });
    const result = await redactMember(t.db, ws, {
      memberId: erased,
      reason: 'erasure request',
    }).catch((error: unknown) => ({
      databaseError: (error as { cause?: { code?: string } }).cause?.code ?? 'query_failed',
      queryStart: (error as { query?: string }).query?.slice(0, 160),
      parameters: (error as { params?: unknown[] }).params?.length,
    }));
    expect(result).toMatchObject({ tags: 22000, tombstoned: [] });
    const remaining = await t.db.tenant(ws, (tx) => tx.select().from(schema.memberTags));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.memberId).toBe(bystander);
    const notes = await t.db.tenant(ws, (tx) =>
      tx.execute<{ erased: number; retained: number }>(sql`
      select count(*) filter(where body is null)::int as erased,
        count(*) filter(where body is not null)::int as retained from notes`),
    );
    expect(notes.rows[0]).toEqual({ erased: 65536, retained: 1 });
    const revisions = await t.db.tenant(ws, (tx) => tx.select().from(schema.noteRevisions));
    expect(revisions.filter((row) => row.body === null)).toHaveLength(2);
    expect(revisions.filter((row) => row.body !== null).map((row) => row.body)).toEqual([
      'keep this note',
    ]);
  });
});
