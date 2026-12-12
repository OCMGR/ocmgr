/**
 * Every writer of `identities.member_id` says which accounts it moved.
 *
 * Erasure reads which member ids held a person's accounts, and when, back out
 * of the audit log (`packages/db/src/erasure-subjects.ts`). That only works if
 * nothing moves an account without a `MEMBERSHIP_ACTIONS` row saying so. The
 * set of writers is *discovered* here — every source file that updates
 * `identities` or inserts into it — and each has to be classified below with
 * how it records what it did. A new writer fails until somebody has decided,
 * and `packages/engine/test/membership-history.test.ts` drives the classified
 * ones against a database and replays the log to check the records are true.
 */
import { type Dirent, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

const SEARCHED = ['packages', 'apps'] as const;

/** How each writer of an account's member records it. Not a way to quieten the test. */
const WRITERS: Record<string, { how: string; records: string[] }> = {
  'packages/db/migrations/0187_mcp_settlement_existing_identities.sql': {
    how: 'Only backfills the initial matching marker for existing accounts; it never changes member_id or membership history.',
    records: [
      'UPDATE identities SET initial_matched_at = cutoff',
      'AND initial_matched_at IS NULL',
    ],
  },
  'packages/db/src/cluster-persist.ts': {
    how: 'Writes the delta core’s ClusterIndex returns; its audit records carry the moves (member.merged `moved`, member.split and identity.split `moves`/`kept`).',
    records: ['writeAudit(tx, delta.audit'],
  },
  'packages/db/src/cluster.ts': {
    how: 'The nightly cache rebuild repoints accounts; `cache.rebuilt` carries `moves` (from, to, identities).',
    records: ["action: 'cache.rebuilt'", 'moves: rebuildMoves'],
  },
  'packages/engine/src/ingest.ts': {
    how: 'Creates an account on a member created in the same statement batch: an account has always belonged to the member it was created on.',
    records: [
      'insert into members (id) select member_id from inserted',
      'on conflict (connection_id, external_id) do nothing',
    ],
  },
  'packages/db/migrations/0315_identity_keys_completion.sql': {
    how: 'Its observations trigger only clears the keys_version completion marker; it never changes member_id or membership history.',
    records: ['UPDATE public.identities i SET keys_version = NULL'],
  },
  'packages/engine/src/keys.ts': {
    how: 'Only stamps the keys_version completion marker on accounts with no key rows; it never changes member_id or membership history.',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text being matched
    records: ['update ${schema.identities} set keys_version = ${BLOCKING_KEY_VERSION}'],
  },
  'packages/engine/src/match.ts': {
    how: 'Only stamps initialMatchedAt for MCP creation settlement; member moves still go through cluster-persist and its audited delta.',
    records: ['.set({ initialMatchedAt:'],
  },
  'packages/engine/src/fragments.ts': {
    how: 'Creates a correction carrier directly on the named existing member; its clock_timestamp creation opens its erasure window, with no membership move.',
    records: ['memberId,', 'createdAt: sql`clock_timestamp()`'],
  },
  'packages/engine/src/manual-activity.ts': {
    how: 'Creates a manual actor on the member a person named, joined to it by a link inside one member (no move); the erasure dates it on that member from its own creation, because the member is older than it.',
    records: ['memberId: target'],
  },
};

function sources(dir: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(join(ROOT, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) =>
    e.name === 'node_modules' || e.name === 'dist' || e.name === 'test'
      ? []
      : e.isDirectory()
        ? sources(`${dir}/${e.name}`)
        : /\.(ts|tsx|mjs|sql)$/.test(e.name) && !e.name.endsWith('.d.ts')
          ? [`${dir}/${e.name}`]
          : [],
  );
}

const strip = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/**
 * Drizzle's `.update(identities)`/`.insert(identities)`, the raw SQL spellings,
 * and raw SQL through a template (`update ${identities} …`), which is how this
 * codebase writes most of its set-based statements.
 */
const WRITES =
  /\.(?:update|insert)\(\s*(?:schema\.)?identities\s*\)|\b(?:update|insert\s+into)\s+(?:\$\{\s*(?:schema\.)?identities\s*\}|(?:public\.)?"?identities"?\b)/i;

function discover(): string[] {
  return SEARCHED.flatMap(sources)
    .filter((path) => !path.includes('/scripts/') && !path.startsWith('apps/web/'))
    .filter((path) => WRITES.test(strip(read(path))))
    .sort();
}

describe('every writer of an account’s member records the move', () => {
  const discovered = discover();

  it('finds the writers rather than trusting a list', () => {
    expect(discovered).toContain('packages/db/src/cluster-persist.ts');
    expect(discovered).toContain('packages/engine/src/ingest.ts');
  });

  it('recognises every spelling of a write to identities', () => {
    for (const spelling of [
      'await tx.update(identities).set({ memberId })',
      'tx.insert(schema.identities).values(row)',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text being matched
      'sql`update ${identities} set member_id = ${to}`',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text being matched
      'sql`insert into ${schema.identities} (member_id) values (${m})`',
      'UPDATE public.identities SET member_id = $1',
      'update "identities" set member_id = x',
    ])
      expect(WRITES.test(spelling), spelling).toBe(true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text being matched
    expect(WRITES.test('select member_id from ${identities}')).toBe(false);
  });

  it('classifies exactly the writers that exist', () => {
    expect(discovered).toEqual(Object.keys(WRITERS).sort());
  });

  for (const [path, { records }] of Object.entries(WRITERS))
    it(path, () => {
      const source = read(path);
      for (const needle of records) expect(source, `${path} no longer ${needle}`).toContain(needle);
    });

  it('names the same membership actions in core and in the erasure that reads them', () => {
    const core = read('packages/core/src/cluster.ts');
    const erasure = read('packages/db/src/erasure-subjects.ts');
    const listed = [
      ...(core.split('export const MEMBERSHIP_ACTIONS = [')[1] ?? '').matchAll(/'([a-z._]+)'/g),
    ]
      .map((m) => m[1] as string)
      .slice(0, 4);
    expect(listed).toEqual(['member.merged', 'member.split', 'identity.split', 'cache.rebuilt']);
    for (const action of listed) expect(erasure).toContain(`'${action}'`);
  });
});
