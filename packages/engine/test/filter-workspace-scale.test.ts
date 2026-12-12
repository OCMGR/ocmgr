import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getWorkspaceSettings, isTeamMemberSetSql, isTeamMemberSql } from '../src/team-state.js';
import { threadScope } from '../src/thread-scope.js';

const failure = (error: unknown) => ({
  databaseError: (error as { cause?: { code?: string } }).cause?.code ?? 'query_failed',
  parameters: (error as { params?: unknown[] }).params?.length,
});

describe.skipIf(databaseUrl() === null)('workspace lists inside expanded filters', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each([isTeamMemberSetSql, isTeamMemberSql])(
    'keeps repeated staff predicates bounded and preserves verified-domain membership (%#)',
    async (staff) => {
      const ws = await seedWorkspace(t.system);
      const memberIds = [randomUUID(), randomUUID(), randomUUID()];
      const result = await t.db
        .tenant(ws, async (tx) => {
          const connectionId = await seedConnection(tx);
          const ingestRunId = await seedIngestRun(tx, connectionId);
          await tx.insert(schema.members).values(memberIds.map((id) => ({ id })));
          for (const [index, memberId] of memberIds.entries()) {
            const [identity] = await tx
              .insert(schema.identities)
              .values({
                memberId,
                connectionId,
                sourceKind: 'generic',
                externalId: String(index),
              })
              .returning();
            if (!identity) throw new Error('missing fixture identity');
            const email = index === 2 ? 'member@unrelated.test' : `member${index}@domain199.test`;
            await tx.insert(schema.observations).values({
              identityId: identity.id,
              ingestRunId,
              field: 'email',
              value: email,
              valueNorm: email,
              verified: index !== 1,
              observedAt: new Date(),
            });
          }
          const settings = await getWorkspaceSettings(tx);
          settings.teamDomains = Array.from({ length: 200 }, (_, i) => `domain${i}.test`);
          // Seven admitted segment definitions can each contribute fifty leaves.
          const predicate = staff(settings, sql`candidate.id`);
          const query = sql`select candidate.id from members candidate
          where ${sql.join(
            Array.from({ length: 350 }, () => predicate),
            sql` and `,
          )}`;
          const rows = await tx.execute<{ id: string }>(query);
          expect(new PgDialect().sqlToQuery(query).params.length).toBeLessThan(2000);
          const empty = await tx.execute<{
            id: string;
          }>(sql`select candidate.id from members candidate
          where ${staff({ ...settings, teamDomains: [] }, sql`candidate.id`)}`);
          expect(empty.rows).toEqual([]);
          return rows.rows.map((row) => row.id);
        })
        .catch(failure);
      expect(result).toEqual([memberIds[0]]);
    },
  );

  it('bounds all shared thread groups together without crossing instance or NULL boundaries', async () => {
    const ws = await seedWorkspace(t.system);
    const ids = Array.from({ length: 400 }, () => randomUUID());
    const outsider = randomUUID();
    const result = await t.db
      .tenant(ws, async (tx) => {
        await tx.insert(schema.connections).values(
          ids.map((id, i) => ({
            id,
            name: `slack-${i}`,
            kind: 'slack' as const,
            config: { teamId: `T${Math.floor(i / 2)}` },
          })),
        );
        const same = await threadScope(tx);
        const predicate = same(sql`candidate.left_id`, sql`candidate.right_id`);
        // Fifty needs_reply conditions expand this scope twice per condition.
        const query = sql`select candidate.expected,
        (${sql.join(
          Array.from({ length: 100 }, () => predicate),
          sql` and `,
        )}) as matched
        from (values
          (${ids[0]}::uuid, ${ids[1]}::uuid, true),
          (${ids[0]}::uuid, ${ids[2]}::uuid, false),
          (${ids[0]}::uuid, ${outsider}::uuid, false),
          (${outsider}::uuid, ${outsider}::uuid, true),
          (null::uuid, ${ids[0]}::uuid, null::boolean)
        ) candidate(left_id, right_id, expected)`;
        const rows = await tx.execute<{ expected: boolean | null; matched: boolean | null }>(query);
        expect(new PgDialect().sqlToQuery(query).params.length).toBeLessThan(1000);
        return rows.rows.map(({ expected, matched }) => ({ expected, matched }));
      })
      .catch(failure);
    expect(result).toEqual([
      { expected: true, matched: true },
      { expected: false, matched: false },
      { expected: false, matched: false },
      { expected: true, matched: true },
      { expected: null, matched: null },
    ]);
  });
});
