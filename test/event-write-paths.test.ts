/**
 * Event pass-through is *verified*, not assumed.
 *
 * The set of write paths is *discovered* here rather than declared: a fixed
 * list could miss a new module inserting rows without announcing them. Every
 * file in the engine or the database layer that inserts a row a subscriber is
 * promised — an activity, a member, an identity, a tag, a segment membership,
 * an organisation — has to either record an event in the same module or be
 * classified below with a reason, and `test/fixtures/site/events.md`'s table has to name
 * exactly the discovered set. A new write path must record events or have a
 * reason to remain silent, and the table must name it.
 *
 * The check is deliberately coarse — it asks whether a module records at all,
 * not whether each of its call sites does, because a repository-level grep
 * cannot answer the second question honestly. The second question is answered
 * where it can be: `packages/engine/test/events-hooks.test.ts` runs the real
 * paths against a real database and *counts* the rows in `outbound_events`, so
 * an emit deleted from a path it covers fails there. The two together are the
 * guarantee; neither alone is.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

/** Tables whose rows the catalogue promises an event about. */
const ANNOUNCED_TABLES = [
  'activityEvents',
  'members',
  'identities',
  'memberTags',
  'segmentMembers',
  'segmentMemberships',
  'organisations',
  'organisationMembers',
] as const;

/** Where a write path can live. The connectors feed `ingest`; they write nothing. */
const SEARCHED = ['packages/engine/src', 'packages/db/src'] as const;

const RECORDER =
  /await\s+record(?:Event|Events|MemberMerged|MembersMerged|MemberSplit|MembersUpdated|MembersUpdatedByKind|MemberRedacted|MergedSegmentChanges|OrganisationEvents)\s*\(/;

/**
 * Write paths that deliberately announce nothing, and why.
 *
 * Every reason here is also a row in `test/fixtures/site/events.md`, asserted below, so the
 * page and this file cannot drift. Adding an entry is a decision about what a
 * subscriber is told, not a way to quieten a failing test.
 */
const SILENT: Record<string, string> = {
  'packages/db/src/cluster.ts':
    'Below the events layer: the matcher and the review queue record the merge.',
  'packages/db/src/cluster-persist.ts':
    'Below the events layer: the matcher and the review queue record the merge.',
  'packages/db/src/labels.ts':
    "Below the events layer: a merge moves the loser's tags and segments to the survivor and returns the changes, which the merge path records.",
};

/** Files whose emits are individually load-bearing, with the topics they name. */
const TOPICS: Record<string, string[]> = {
  'packages/engine/src/manual-activity.ts': ['identity.created'],
  'packages/engine/src/ingest.ts': ['member.created', 'identity.created', 'activity.created'],
  'packages/engine/src/segment-membership.ts': ['segment.member_entered', 'segment.member_left'],
  'packages/engine/src/organisations.ts': ['organisation.created', 'organisation.updated'],
};

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(`${dir}/${e.name}`)
      : e.name.endsWith('.ts')
        ? [`${dir}/${e.name}`]
        : [],
  );
}

const strip = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/** Only table bindings, never columns, arbitrary expressions or string values. */
function tableBinding(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'schema'
  )
    return node.name.text;
  return undefined;
}

const announced = new Set<string>(ANNOUNCED_TABLES);
const literalTables = new Set(
  ANNOUNCED_TABLES.map((t) => t.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)),
);

/** Tokenise SQL so comments, values and quoted prose cannot look like statements. */
function rawInsert(source: string): boolean {
  const tokens = (
    source.match(
      /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|(\$[A-Za-z_]\w*\$|\$\$)[\s\S]*?\1|"(?:[^"]|"")*"|\$\{[^}]*\}|[A-Za-z_][\w$]*|[^\s]/g,
    ) ?? []
  ).filter((token) => !token.startsWith('--') && !token.startsWith('/*'));
  const identifier = (token: string | undefined) =>
    token?.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token?.toLowerCase();
  return tokens.some((token, i) => {
    if (token.toLowerCase() !== 'insert' || tokens[i + 1]?.toLowerCase() !== 'into') return false;
    let target = i + 2;
    if (identifier(tokens[target]) === 'public' && tokens[target + 1] === '.') target += 2;
    // Do not accept a table-name prefix or another schema's qualified name.
    if (tokens[target + 1] === '.') return false;
    const table = tokens[target] ?? '';
    return (
      literalTables.has(identifier(table) ?? '') ||
      (table.startsWith('${') && announced.has(table.slice(2, -1)))
    );
  });
}

/**
 * Inspect calls and sql templates, not prose in strings or comments. This is
 * syntax discovery, not alias/data-flow analysis of dynamically assembled SQL.
 */
function writesAnnouncedTable(source: string): boolean {
  const file = ts.createSourceFile('write-path.ts', source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): boolean => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const call = node.expression;
      const arg = node.arguments[0];
      if (call.name.text === 'insert' && arg && announced.has(tableBinding(arg) ?? '')) return true;
      if (
        call.name.text === 'raw' &&
        ts.isIdentifier(call.expression) &&
        call.expression.text === 'sql' &&
        arg &&
        (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
        rawInsert(arg.text)
      )
        return true;
    }
    if (
      ts.isTaggedTemplateExpression(node) &&
      ts.isIdentifier(node.tag) &&
      node.tag.text === 'sql'
    ) {
      const template = node.template;
      // Preserve table interpolations; values and other expressions are opaque.
      const sqlText = ts.isNoSubstitutionTemplateLiteral(template)
        ? template.text
        : template.head.text +
          template.templateSpans
            .map((span) => `\${${tableBinding(span.expression) ?? '?'}}${span.literal.text}`)
            .join('');
      if (rawInsert(sqlText)) return true;
    }
    return ts.forEachChild(node, visit) ?? false;
  };
  return visit(file);
}

/** Every file that inserts a row the catalogue promises an event about. */
function discover(): string[] {
  return SEARCHED.flatMap(sources)
    .filter((path) => writesAnnouncedTable(read(path)))
    .sort();
}

/** The `Event path` column of the table in `test/fixtures/site/events.md`, as file paths. */
function documented(): Set<string> {
  const section = read('test/fixtures/site/events.md').split('## Which write paths emit')[1] ?? '';
  const table = section.split('\n## ')[0] ?? '';
  return new Set(
    [...table.matchAll(/`((?:packages|apps)\/[\w./-]+\.ts)`/g)].map((m) => m[1] as string),
  );
}

describe('write-path discovery syntax', () => {
  for (const table of ANNOUNCED_TABLES) {
    const snake = table.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    it.each([
      `await tx.insert(${table}).values(row)`,
      `await tx.insert(schema.${table}).values(row)`,
      `await tx.execute(sql\`insert into \${${table}} select * from staging\`)`,
      `await tx.execute(sql\`INSERT INTO \${ schema.${table} } select * from staging\`)`,
      `await tx.execute(sql\`insert into ${snake} select * from staging\`)`,
      `await tx.execute(sql\`insert into public.${snake} select * from staging\`)`,
      `await tx.execute(sql\`insert into "public"."${snake}" select * from staging\`)`,
      `await tx.execute(sql.raw('insert into "${snake}" select * from staging'))`,
    ])('finds %s', (source) => {
      expect(writesAnnouncedTable(source)).toBe(true);
    });
  }

  it.each([
    '// await tx.insert(members).values(row)',
    `/* await tx.execute(sql\`insert into \${organisations} select * from staging\`) */`,
    '/** Example: insert into activity_events */',
    'const help = "insert into activity_events"',
    `const help = 'insert into \${schema.organisations}'`,
    `const help = \`tx.insert(members); insert into \${organisations}\``,
    'const help = "tx.insert(schema.members)"',
    'const pattern = /insert into members/',
    'await tx.update(members).set(row)',
    'await tx.delete(schema.members)',
    'await tx.insert(memberTagsArchive).values(row)',
    'await tx.insert(schema.members.id).values(row)',
    `await tx.execute(sql\`update \${organisations} set name = \${name}\`)`,
    `await tx.execute(sql\`delete from \${schema.organisationMembers}\`)`,
    'await tx.execute(sql`insert into audit_events select * from members`)',
    `await tx.execute(sql\`insert into \${auditEvents} select * from \${members}\`)`,
    `await tx.execute(sql\`insert into \${schema.auditEvents} select * from \${schema.members}\`)`,
    'await tx.execute(sql`insert into member_tags_archive select * from member_tags`)',
    'await tx.execute(sql`insert into other.members select * from members`)',
    'await tx.execute(sql`insert into members.archive select * from members`)',
    'await tx.execute(sql`insert into "MEMBERS" select * from members`)',
    `await tx.execute(sql\`-- insert into \${members}\nselect 1\`)`,
    'await tx.execute(sql`/* insert into member_tags */ select 1`)',
    `await tx.execute(sql\`select 'insert into members'\`)`,
    'await tx.execute(sql`select "insert into members"`)',
    'await tx.execute(sql`select $$insert into members$$, $text$insert into members$text$`)',
    `await tx.execute(sql\`select \${'insert into members'}\`)`,
  ])('ignores %s', (source) => {
    expect(writesAnnouncedTable(source)).toBe(false);
  });

  it.each([
    `await tx.execute(sql\`insert /* destination */ into \${schema.organisations} select 1\`)`,
    'await tx.execute(sql`insert -- destination\ninto public . "member_tags" select 1`)',
    'await tx.execute(sql`with inserted as (insert into members select * from staging returning *) select * from inserted`)',
    'const url = "https://example.test"; await tx.insert(members).values(row)',
  ])('finds inserts around comments and other statements: %s', (source) => {
    expect(writesAnnouncedTable(source)).toBe(true);
  });
});

describe('every write path a subscriber is promised announces itself', () => {
  const discovered = discover();

  it('finds the write paths rather than trusting a list', () => {
    // A guard on the guard: if the schema is renamed and discovery stops
    // matching, an empty set would make every assertion below vacuous.
    expect(discovered).toContain('packages/engine/src/ingest.ts');
    expect(discovered).toContain('packages/engine/src/organisations.ts');
    expect(discovered).toContain('packages/db/src/labels.ts');
    expect(discovered.length).toBeGreaterThanOrEqual(5);
  });

  for (const path of discovered)
    it(path, () => {
      const source = strip(read(path));
      if (path === 'packages/engine/src/segments.ts') {
        // Membership helpers announce only actual arrivals/departures, so
        // adding or removing a second reason cannot emit a phantom transition.
        expect(source).toMatch(/await openExplicitMemberships\(/);
        expect(source).toMatch(/await closeMemberships\(/);
        expect(strip(read('packages/engine/src/segment-membership.ts'))).toMatch(RECORDER);
        return;
      }
      const reason = SILENT[path];
      if (reason !== undefined) {
        expect(source, `${path} is classified silent but records an event`).not.toMatch(RECORDER);
        expect(
          read('test/fixtures/site/events.md'),
          `${path} is silent; say so in test/fixtures/site/events.md`,
        ).toContain(reason);
        return;
      }
      expect(
        source,
        `${path} writes rows a subscriber is promised. Record the event, or classify it in SILENT with a reason and a test/fixtures/site/events.md row.`,
      ).toMatch(RECORDER);
      for (const topic of TOPICS[path] ?? []) expect(source).toContain(`'${topic}'`);
    });

  it('the table in test/fixtures/site/events.md names exactly the write paths that exist', () => {
    expect([...documented()].sort()).toEqual(discovered);
  });

  it('keeps historical imports and presence silent', () => {
    expect(read('packages/engine/src/migration/apply.ts')).toContain('historical: true');
    expect(read('packages/engine/src/ingest.ts')).toContain(
      'if (!input.historical) await recordEvents',
    );
    expect(read('packages/engine/src/presence.ts')).not.toMatch(/recordEvents?\(/);
    expect(read('test/fixtures/site/events.md')).toContain('Presence is not contribution activity');
  });
});
