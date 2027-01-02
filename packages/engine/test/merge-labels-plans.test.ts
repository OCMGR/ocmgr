/** Empty graph-merge labels stay cheap without skipping populated endpoint repairs. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptMemberLabels, createDb, link, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const modes = ['empty', 'tags', 'notes', 'customs', 'explicit', 'mirror', 'target-repair'] as const;
it.skipIf(databaseUrl() === null)(
  'checks empty merges and each populated label class under healthy and unseen statistics',
  async () => {
    const t = await freshDatabase(),
      meter = measurePool(t.pool),
      db = createDb(meter.pool),
      report: Record<string, unknown>[] = [];
    const now = new Date('2026-10-16T12:00:00Z');
    try {
      const tables = [
        'members',
        'identities',
        'links',
        'activity_events',
        'notes',
        'member_tags',
        'segment_members',
        'segment_memberships',
        'member_custom_values',
        'label_duplicates',
      ];
      for (const table of tables)
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      for (const state of ['healthy', 'unseen'])
        for (const mode of modes)
          for (const count of [benchmark ? 100 : 1]) {
            await t.superuser.query('analyze');
            const ws = await seedWorkspace(t.system);
            const f = await t.db.tenant(ws, async (tx) => {
              const connection = await seedConnection(tx);
              await tx.execute(
                sql`insert into members(id,created_at)select (${ws.slice(0, 24)}||lpad(n::text,12,'0'))::uuid,'2020-01-01'::timestamptz+n*interval '1 second' from generate_series(1,${count * 2 + 1000})n`,
              );
              await tx.execute(
                sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${connection}::uuid,'github',id::text,id from members`,
              );
              const rows = (
                await tx.execute<{ id: string; member_id: string }>(
                  sql`select id,member_id from identities order by member_id`,
                )
              ).rows;
              const pairs = Array.from({ length: count }, (_, n) => {
                const a = rows[n * 2],
                  b = rows[n * 2 + 1];
                if (!a || !b) throw Error('missing pair');
                return { a, b };
              });
              const [tag] = await tx.insert(schema.tags).values({ name: 'Retained' }).returning();
              const [segment] = await tx
                .insert(schema.segments)
                .values({ name: 'Explicit mirror' })
                .returning();
              const [field] = await tx
                .insert(schema.customFields)
                .values({ key: 'kept', name: 'Kept' })
                .returning();
              if (!tag || !segment || !field) throw Error('missing label definitions');
              // Unrelated populated histories prevent a tenant-wide empty-table shortcut.
              await tx.execute(
                sql`insert into member_tags(member_id,tag_id)select id,${tag.id}::uuid from members order by id desc limit 1000`,
              );
              await tx.execute(
                sql`insert into notes(member_id,body,request_id)select m.id,'Unrelated',m.id::text from members m order by m.id desc limit 1000`,
              );
              await tx.execute(
                sql`insert into member_custom_values(member_id,field_id,value)select id,${field.id}::uuid,'Unrelated' from members order by id desc limit 1000`,
              );
              await tx.execute(
                sql`insert into segment_members(member_id,segment_id)select id,${segment.id}::uuid from members order by id desc limit 1000`,
              );
              await tx.execute(
                sql`insert into segment_memberships(member_id,segment_id,kind,entered_reason)select id,${segment.id}::uuid,'filter','{"by":"fixture"}'::jsonb from members order by id desc limit 1000`,
              );
              for (const pair of pairs) {
                if (mode === 'tags')
                  await tx
                    .insert(schema.memberTags)
                    .values({ memberId: pair.b.member_id, tagId: tag.id });
                if (mode === 'notes')
                  await tx.insert(schema.notes).values({
                    memberId: pair.b.member_id,
                    body: 'Keep note',
                    requestId: pair.b.member_id,
                  });
                if (mode === 'customs')
                  await tx
                    .insert(schema.memberCustomValues)
                    .values({ memberId: pair.b.member_id, fieldId: field.id, value: 'Keep value' });
                if (mode === 'explicit')
                  await tx
                    .insert(schema.segmentMembers)
                    .values({ memberId: pair.b.member_id, segmentId: segment.id });
                if (mode === 'mirror')
                  await tx.insert(schema.segmentMemberships).values({
                    memberId: pair.b.member_id,
                    segmentId: segment.id,
                    kind: 'filter',
                    enteredReason: { by: 'fixture' },
                  });
                if (mode === 'target-repair') {
                  await tx
                    .insert(schema.segmentMembers)
                    .values({ memberId: pair.a.member_id, segmentId: segment.id });
                  await tx.insert(schema.segmentMemberships).values({
                    memberId: pair.a.member_id,
                    segmentId: segment.id,
                    kind: 'filter',
                    enteredReason: { by: 'fixture' },
                  });
                }
              }
              return { pairs, segment: segment.id, tag: tag.id, field: field.id };
            });
            if (state === 'healthy')
              for (const table of tables) await t.superuser.query(`analyze ${table}`);
            const entry: Record<string, unknown> = { state, mode, count };
            report.push(entry);
            try {
              await db.tenant(ws, async (tx) => {
                if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
                await tx.execute(sql`savepoint original_state`);
                meter.statements.length = 0;
                const start = performance.now();
                const results = [];
                try {
                  for (const pair of f.pairs)
                    results.push(await link(tx, pair.a.id, pair.b.id, linkMeta({ now })));
                } finally {
                  entry.ms = performance.now() - start;
                  const statements = [...meter.statements];
                  entry.statements = statements.length;
                  const labels = statements.filter((q) =>
                    /\b(notes|member_tags|segment_members|segment_memberships|member_custom_values)\b/.test(
                      q.text,
                    ),
                  );
                  entry.labelStatements = labels.length;
                  // One of them per merge looks for a membership still being moved.
                  expect(labels).toHaveLength(count * (mode === 'empty' ? 2 : 15));
                }
                const ids = f.pairs.flatMap((p) => [p.a.member_id, p.b.member_id]);
                const owners = (
                  await tx.execute<{ id: string; member_id: string }>(
                    sql`select id,member_id from identities where member_id=any(${sql.param(ids)}::uuid[])`,
                  )
                ).rows;
                const byId = new Map(owners.map((r) => [r.id, r.member_id]));
                for (const pair of f.pairs) {
                  expect(byId.get(pair.a.id)).toBe(pair.a.member_id);
                  expect(byId.get(pair.b.id)).toBe(pair.a.member_id);
                }
                expect(results.every((r) => !r.redundant)).toBe(true);
                const adoption = (
                  await tx.execute<{ n: number }>(
                    sql`select count(*)::int n from audit_events where action='member.labels_adopted'`,
                  )
                ).rows[0]?.n;
                expect(adoption).toBe(
                  ['tags', 'notes', 'customs', 'explicit'].includes(mode) ? count : 0,
                );
                for (const [table, expectedMode] of [
                  ['member_tags', 'tags'],
                  ['notes', 'notes'],
                  ['member_custom_values', 'customs'],
                  ['segment_members', 'explicit'],
                ] as const) {
                  const actual = (
                    await tx.execute<{ member_id: string }>(
                      sql`select member_id from ${sql.identifier(table)} where member_id=any(${sql.param(ids)}::uuid[]) order by member_id`,
                    )
                  ).rows.map((r) => r.member_id);
                  expect(actual).toEqual(
                    mode === expectedMode ||
                      (table === 'segment_members' && mode === 'target-repair')
                      ? f.pairs.map((p) => p.a.member_id)
                      : [],
                  );
                }
                const history = (
                  await tx.execute<{ member_id: string; kind: string; left_at: unknown }>(
                    sql`select member_id,kind,left_at from segment_memberships where member_id=any(${sql.param(ids)}::uuid[]) order by member_id,kind`,
                  )
                ).rows;
                if (mode === 'target-repair') {
                  expect(history).toHaveLength(count);
                  expect(history.every((r) => r.kind === 'both' && r.left_at === null)).toBe(true);
                  expect(results.every((r) => (r.segmentChanges ?? []).length === 0)).toBe(true);
                } else if (mode === 'explicit') {
                  expect(history).toHaveLength(count);
                  expect(history.every((r) => r.kind === 'explicit' && r.left_at === null)).toBe(
                    true,
                  );
                  expect(
                    results.every(
                      (r) =>
                        r.segmentChanges?.length === 1 &&
                        r.segmentChanges[0]?.direction === 'entered',
                    ),
                  ).toBe(true);
                } else if (mode === 'mirror') {
                  expect(history).toHaveLength(count);
                  expect(history.every((r) => r.kind === 'filter' && r.left_at !== null)).toBe(
                    true,
                  );
                  expect(
                    results.every(
                      (r) =>
                        r.segmentChanges?.length === 1 && r.segmentChanges[0]?.direction === 'left',
                    ),
                  ).toBe(true);
                } else expect(history).toEqual([]);
                await tx.execute(sql`rollback to savepoint original_state`);
                expect(
                  (await tx.execute<{ n: number }>(sql`select count(*)::int n from links`)).rows[0]
                    ?.n,
                ).toBe(0);
                entry.resultChecked = true;
              });
            } catch (error) {
              const e = error as Error & {
                code?: string;
                cause?: { code?: string; message?: string };
              };
              entry.error = e.message;
              entry.code = e.code ?? e.cause?.code;
              entry.cause = e.cause?.message;
            }
            writeFileSync(
              join(tmpdir(), 'ocmgr-merge-labels-plans.json'),
              JSON.stringify(report, null, 2),
            );
          }
      expect(report).toHaveLength(14);
      expect(report.filter((r) => r.error)).toEqual([]);
    } finally {
      await t.close();
    }
  },
  120000,
);

it.skipIf(databaseUrl() === null)(
  'rereads endpoints between chained moves and after savepoint rollback',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const members = await tx
          .insert(schema.members)
          .values([{}, {}, {}])
          .returning({ id: schema.members.id });
        const [a, b, c] = members.map((m) => m.id);
        const [tag] = await tx.insert(schema.tags).values({ name: 'Carried' }).returning();
        const [segment] = await tx
          .insert(schema.segments)
          .values({ name: 'Closed history' })
          .returning();
        if (!a || !b || !c || !tag || !segment) throw Error('missing fixture rows');
        await tx.insert(schema.memberTags).values({ memberId: a, tagId: tag.id });
        const now = new Date('2026-10-16T12:00:00Z');
        await tx.insert(schema.segmentMemberships).values({
          memberId: c,
          segmentId: segment.id,
          kind: 'filter',
          enteredAt: new Date('2026-01-01'),
          leftAt: now,
        });
        await tx.execute(sql`savepoint before_moves`);
        const moves = [
          { from: b, to: c },
          { from: a, to: b },
          { from: b, to: c },
        ];
        const run = async () => {
          const result = await adoptMemberLabels(tx, moves, now);
          expect(result.moves).toEqual(
            moves.map((m, n) => ({
              ...m,
              tags: n === 0 ? [] : [tag.id],
              notes: [],
              segments: [],
              customFields: [],
              tracked: true,
            })),
          );
          expect(result).toMatchObject({
            tags: 2,
            segments: 0,
            customValues: 0,
            customValuesKept: [],
            segmentChanges: [],
          });
          expect(
            await tx.select({ memberId: schema.memberTags.memberId }).from(schema.memberTags),
          ).toEqual([{ memberId: c }]);
          const audit = await tx
            .select({ subjects: schema.auditEvents.subjects })
            .from(schema.auditEvents);
          expect(audit).toEqual([{ subjects: { moves: result.moves } }]);
          expect(
            await tx
              .select({
                memberId: schema.segmentMemberships.memberId,
                leftAt: schema.segmentMemberships.leftAt,
              })
              .from(schema.segmentMemberships),
          ).toEqual([{ memberId: c, leftAt: now }]);
        };
        await run();
        await tx.execute(sql`rollback to savepoint before_moves`);
        expect(
          await tx.select({ memberId: schema.memberTags.memberId }).from(schema.memberTags),
        ).toEqual([{ memberId: a }]);
        // No memoized empty/nonempty answer may survive the rollback or a prior move.
        await run();
        await tx.execute(sql`rollback to savepoint before_moves`);
        const skipped = await adoptMemberLabels(
          tx,
          [{ from: a, to: b, only: { tags: [], segments: [], customFields: [], notes: [] } }],
          now,
        );
        expect(skipped.tags).toBe(0);
        expect(skipped.moves).toEqual([
          { from: a, to: b, tags: [], segments: [], customFields: [], notes: [], tracked: true },
        ]);
        expect(await tx.select().from(schema.auditEvents)).toEqual([]);
        expect(
          await tx.select({ memberId: schema.memberTags.memberId }).from(schema.memberTags),
        ).toEqual([{ memberId: a }]);
        const selected = await adoptMemberLabels(
          tx,
          [{ from: a, to: b, only: { tags: [tag.id], segments: [], customFields: [], notes: [] } }],
          now,
        );
        expect(selected.tags).toBe(1);
        expect(
          await tx.select({ memberId: schema.memberTags.memberId }).from(schema.memberTags),
        ).toEqual([{ memberId: b }]);
      });
    } finally {
      await t.close();
    }
  },
);
