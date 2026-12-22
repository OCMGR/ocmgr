/**
 * An `OFFSET 0` optimisation fence has to be written as SQL.
 *
 * ADR 0039's shape vocabulary includes an `OFFSET 0` barrier: Postgres never
 * pulls a subquery with an OFFSET clause up into its parent, so the planner
 * cannot flatten a parameterised probe into a join whose order a wrong
 * estimate then chooses. drizzle-orm's query builder omits OFFSET when the
 * value is falsy, so `.offset(0)` renders no clause at all and is silently no
 * fence. Every fence in the repository writes `offset 0` literally in an `sql`
 * template; this keeps it that way.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, PgDialect, pgTable, uuid } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SKIP = new Set(['node_modules', 'dist', 'coverage', '.git']);

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.(ts|tsx|mts|cts)$/.test(entry)) yield full;
  }
}

const things = pgTable('things', { id: uuid('id'), n: integer('n') });
// A builder that renders without a connection; nothing here is executed.
const db = drizzle.mock();
const dialect = new PgDialect();

describe('OFFSET 0 fences', () => {
  it('the query builder drops .offset(0), so it cannot be a fence', () => {
    const fenced = db.select({ id: things.id }).from(things).offset(0).toSQL().sql;
    expect(fenced.toLowerCase()).not.toContain('offset');
    // A non-zero offset is rendered: pagination is unaffected.
    expect(db.select().from(things).offset(5).toSQL().sql.toLowerCase()).toContain('offset');
  });

  it('a literal `offset 0` in an sql template survives as a subquery fence', () => {
    const probe = sql`lateral (select ${things.n} from ${things} where ${things.id} = ${'x'} offset 0)`;
    const rendered = dialect.sqlToQuery(
      db.select({ id: things.id }).from(things).innerJoin(sql`${probe} p`, sql`true`).getSQL(),
    ).sql;
    expect(rendered).toMatch(/offset 0\) p on true/);
  });

  it('no source reaches for .offset(0) as a fence', () => {
    const offenders: string[] = [];
    for (const top of ['packages', 'apps']) {
      for (const file of walk(join(ROOT, top))) {
        // A checkout under ~/src must not bring test files into the scan.
        const path = relative(ROOT, file);
        if (!path.split(sep).includes('src')) continue;
        if (/\.offset\(\s*0\s*\)/.test(readFileSync(file, 'utf8'))) offenders.push(path);
      }
    }
    expect(offenders).toEqual([]);
  });

  // Both live rollup views, as 0321 created them and as 0329 replaces them.
  const original = readFileSync(
    join(ROOT, 'packages/db/migrations/0321_analytics_contribution_rollups.sql'),
    'utf8',
  );
  const fenced = readFileSync(
    join(ROOT, 'packages/db/migrations/0329_analytics_thread_firsts_lookup_fence.sql'),
    'utf8',
  );
  it('groups a dirty thread recount by UUID first while preserving the fenced view', () => {
    const grouped = readFileSync(
      join(ROOT, 'packages/db/migrations/0382_analytics_thread_grouping.sql'),
      'utf8',
    );
    const view = (migration: string) =>
      migration
        .split('CREATE OR REPLACE VIEW analytics.thread_firsts')[1]
        ?.split('GRANT SELECT')[0];
    expect(view(grouped)).toContain('GROUP BY 2, 1');
    expect(view(grouped)?.replace('GROUP BY 2, 1', 'GROUP BY 1, 2')).toBe(view(fenced));
  });

  const views = {
    contribution_days: {
      before: original
        .split('CREATE VIEW analytics.contribution_days')[1]
        ?.split('GRANT SELECT')[0],
      after: fenced
        .split('CREATE OR REPLACE VIEW analytics.contribution_days')[1]
        ?.split('GRANT SELECT')[0],
      // The rollup branch's dirty-key exclusion is the one intended change.
      exclusion: [
        / {3}AND NOT EXISTS \(SELECT 1 FROM analytics_private\.contribution_days_dirty d\n {5}WHERE d\.workspace_id = c\.workspace_id AND d\.identity_id = c\.identity_id AND d\.day = c\.day\)/,
        / {3}AND NOT EXISTS \(SELECT 1 FROM analytics_private\.contribution_days_dirty d\n {5}WHERE d\.workspace_id = c\.workspace_id AND d\.identity_id = c\.identity_id AND d\.day = c\.day OFFSET 0\)/,
      ],
    },
    thread_firsts: {
      before: original.split('CREATE VIEW analytics.thread_firsts')[1]?.split('GRANT SELECT')[0],
      after: fenced
        .split('CREATE OR REPLACE VIEW analytics.thread_firsts')[1]
        ?.split('GRANT SELECT')[0],
      exclusion: [
        / {3}AND NOT EXISTS \(SELECT 1 FROM analytics_private\.thread_firsts_dirty d\n {5}WHERE d\.workspace_id = f\.workspace_id AND d\.thread_id = f\.thread_id\)/,
        / {3}AND NOT EXISTS \(SELECT 1 FROM analytics_private\.thread_firsts_dirty d\n {5}WHERE d\.workspace_id = f\.workspace_id AND d\.thread_id = f\.thread_id OFFSET 0\)/,
      ],
    },
  } as const;

  it.each(Object.entries(views))(
    '%s fences keyed visibility lookups without fencing the raw rollup range',
    (_name, { before, after, exclusion: [was, now] }) => {
      expect(before).toBeTruthy();
      expect(after).toBeTruthy();
      // Moving either equality outside OFFSET would allow a population scan per
      // row. Fencing the UNION instead would lose the historical range/index
      // pushdown. Check the placement, not just the presence of the word OFFSET.
      expect(after).toMatch(
        /FROM public\.identities i WHERE i\.id = r\.identity_id OFFSET 0\) i ON true/,
      );
      expect(after).toMatch(
        /FROM analytics\.members m WHERE m\.member_id = i\.member_id OFFSET 0\) m ON true/,
      );
      const raw = (text: string) =>
        text
          .match(/ FROM \(\n([\s\S]*?)\n \) r/)?.[1]
          // Comments may explain the change; the SQL is what is compared.
          ?.replace(/^ *--.*\n/gm, '');
      const rawBefore = raw(before ?? '');
      const rawAfter = raw(after ?? '');
      expect(rawBefore).toMatch(was);
      expect(rawAfter).toMatch(now);
      // Unfenced, the probe becomes an anti join that can scan the dirty table
      // once per rolled row when its statistics say it is empty; a NOT IN set
      // rescans per row once it outgrows hash memory. Only the fenced probe.
      expect(rawAfter).not.toMatch(/NOT IN \(SELECT/);
      expect(rawAfter?.match(/_dirty d\n {5}WHERE [^\n]*OFFSET 0\)/g)).toHaveLength(1);
      expect(rawAfter?.replace(now, '')).toBe(rawBefore?.replace(was, ''));
      // The account twin tombstone remains independent of canonical membership.
      const twins = (text: string) => text.slice(text.lastIndexOf(' WHERE NOT EXISTS'));
      expect(twins(after ?? '')).toBe(twins(before ?? ''));
    },
  );
});
