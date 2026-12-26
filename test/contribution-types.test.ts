/**
 * One definition of a contribution.
 *
 * The engine's NON_CONTRIBUTION_TYPES
 * (`packages/engine/src/analytics-contribution.ts`) is the list: listPresence
 * reads it, and `analytics.activity.is_contribution` is `type not in (…)` over
 * a copy of it in the migration that last defined the view, because a view is
 * SQL and cannot import a constant. Every shipped recipe and default report
 * that counts active, posted, contributor, returning or reactivated people
 * filters on that column rather than spelling a list out.
 *
 * Copies of one decision drift, so this reads each place and requires: the
 * view's list is the engine's list, nothing else spells a list of its own, and
 * every read of `analytics.activity` that selects people (rather than threads
 * or events of named types) says `is_contribution`.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_REPORT_SQL } from '../packages/engine/src/default-report-sql.js';
import { ROOT, read } from './workspace.js';

const NOT_IN = /\btype\s+not\s+in\s*\(([^)]*)\)/gi;
const items = (text: string) =>
  text
    .split(',')
    .map((t) => t.trim().replace(/^'|'$/g, ''))
    .filter(Boolean)
    .sort();
const lists = (text: string) => [...text.matchAll(NOT_IN)].map((m) => items(m[1] ?? ''));

/** The engine's list, read from its source so this test needs no build. */
function engineList(): string[] {
  const source = read('packages/engine/src/analytics-contribution.ts');
  const body = /NON_CONTRIBUTION_TYPES\s*=\s*\[([^\]]*)\]/.exec(source)?.[1];
  if (body === undefined) throw new Error('NON_CONTRIBUTION_TYPES not found');
  return items(body.replace(/\s+/g, ' '));
}

/** The CREATE statement of the migration that last defined analytics.activity. */
function lastActivityView(): { file: string; statement: string } {
  const dir = 'packages/db/migrations';
  let found: { file: string; statement: string } | undefined;
  for (const file of readdirSync(join(ROOT, dir))
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    const m =
      /CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+analytics\.activity\b[\s\S]*?(?:;|-->\s*statement-breakpoint)/i.exec(
        read(`${dir}/${file}`),
      );
    if (m) found = { file, statement: m[0] };
  }
  if (!found) throw new Error('no migration defines analytics.activity');
  return found;
}

/**
 * Each `from analytics.activity …` clause up to the end of its WHERE: the text
 * that decides which rows a read counts. A read that selects threads or events
 * by named type is not counting people and is left alone.
 */
function peopleReads(sql: string): string[] {
  return sql
    .split(/\bfrom\s+analytics\.activity\b/i)
    .slice(1)
    .map((after) => after.split(/\bgroup\s+by\b|\n\)|;|\)\s*\n\s*select\b/i)[0] ?? '')
    .filter((clause) => /\bnot\s+(?:\w+\.)?is_team\b/.test(clause))
    .filter((clause) => !/\bthread_id\s+is\s+not\s+null\b|\btype\s+(?:in\s*\(|=)/i.test(clause));
}

const RECIPES = 'deploy/claude-plugin/skills/community-metrics/sql';

/** Recipes that count active people. */
const COUNTING_RECIPES = [
  'weekly-scorecard',
  'active-member',
  'new-vs-returning',
  'reactivated',
  'contributor-funnel',
  'source-mix',
  'organisation-coverage',
  'retention-cohort',
];

describe('the non-contribution activity types', () => {
  it('are the same list in the engine and in the analytics.activity view', () => {
    const engine = engineList();
    expect(engine).toContain('membership');
    const { file, statement } = lastActivityView();
    expect(statement, file).toMatch(/\bas\s+is_contribution\b/i);
    const view = lists(statement);
    expect(view, file).toHaveLength(1);
    expect(view[0], `${file} and NON_CONTRIBUTION_TYPES differ`).toEqual(engine);
  });

  it('keeps the organisation contribution rollup aligned with the same definition', () => {
    const migration = readdirSync(join(ROOT, 'packages/db/migrations'))
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .reverse()
      .find((f) =>
        /CREATE MATERIALIZED VIEW analytics_private\.contribution_weeks/.test(
          read(`packages/db/migrations/${f}`),
        ),
      );
    expect(migration).toBeDefined();
    const statement = /CREATE MATERIALIZED VIEW analytics_private\.contribution_weeks[^;]+/.exec(
      read(`packages/db/migrations/${migration}`).replace(/--[^\n]*/g, ''),
    )?.[0];
    expect(statement).toBeDefined();
    expect(lists(statement ?? '')).toEqual([engineList()]);
  });

  it.each([
    ['refresh', /CREATE OR REPLACE FUNCTION analytics_private\.refresh\(\)[\s\S]*?END \$fn\$/],
    [
      'live recount',
      /CREATE (?:OR REPLACE )?VIEW analytics\.contribution_days\b[\s\S]*?;-->\s*statement-breakpoint/,
    ],
  ])('keeps the contribution-day rollup aligned in its %s', (_name, pattern) => {
    // The incremental refresh and the view's live recount of dirty keys each
    // spell the list. The one that last defined each is the one that runs.
    const statement = readdirSync(join(ROOT, 'packages/db/migrations'))
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .reverse()
      .map((f) => pattern.exec(read(`packages/db/migrations/${f}`))?.[0])
      .find((found) => found !== undefined);
    expect(statement).toBeDefined();
    expect(lists((statement ?? '').replace(/--[^\n]*/g, ''))).toEqual([engineList()]);
  });

  it('are spelled out nowhere else: listPresence and the recipes use the constant or the column', () => {
    const presence = read('packages/engine/src/presence.ts');
    expect(lists(presence)).toEqual([]);
    expect(presence).toContain('NON_CONTRIBUTION_SQL');
    for (const file of readdirSync(join(ROOT, RECIPES)))
      expect(lists(read(`${RECIPES}/${file}`)), file).toEqual([]);
  });

  it.each(COUNTING_RECIPES)('%s counts contributions, not every activity row', (name) => {
    const reads = peopleReads(read(`${RECIPES}/${name}.sql`));
    expect(reads.length, name).toBeGreaterThan(0);
    for (const clause of reads) expect(clause, name).toMatch(/\bis_contribution\b/);
  });

  it('every recipe that counts people from analytics.activity says is_contribution', () => {
    for (const file of readdirSync(join(ROOT, RECIPES)))
      for (const clause of peopleReads(read(`${RECIPES}/${file}`)))
        expect(clause, file).toMatch(/\bis_contribution\b/);
  });

  it.each(Object.entries(DEFAULT_REPORT_SQL))(
    'shipped default %s counts contributions wherever it reads analytics.activity for people',
    (_key, text) => {
      for (const clause of peopleReads(text)) expect(clause).toMatch(/\bis_contribution\b/);
    },
  );

  it('every default report that counts active people says is_contribution', () => {
    // Every default calls the shared metric builder; follow its configuration
    // instead of requiring duplicate SQL literals in reports.ts.
    const defaults = read('packages/engine/src/metrics/reports.ts');
    const shared = read('packages/engine/src/metrics/recipes.ts');
    for (const name of [
      'active_members',
      'new_members',
      'source_mix',
      'contributor_funnel',
      'responsiveness',
      'retention',
    ])
      expect(defaults).toContain(`name: '${name}'`);
    const reads = [...peopleReads(defaults), ...peopleReads(shared)];
    expect(reads.length).toBeGreaterThanOrEqual(5);
    for (const clause of reads) expect(clause).toMatch(/\bis_contribution\b/);
  });
});
