import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { schema } from '@ocmgr/db';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);
const oldIndexes = ['pending', 'unpublished', 'claimable', 'publish_owner'].map(
  (name) => `outbound_events_${name}_idx`,
);

it('has no publication-only body indexes or current executable references to them', () => {
  expect(getTableConfig(schema.outboundEvents).indexes.map((i) => i.config.name)).not.toEqual(
    expect.arrayContaining([
      expect.stringMatching(/outbound_events_(pending|unpublished|claimable|publish_owner)_idx/),
    ]),
  );
  for (const directory of ['packages', 'apps', 'scripts', 'deploy']) {
    const base = fileURLToPath(new URL(`${directory}/`, root));
    const walk = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = `${directory}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!['node_modules', 'dist', 'test', 'migrations', '.git'].includes(entry.name))
            walk(full);
        } else if (entry.isFile() && /\.(?:ts|mjs|sql)$/.test(entry.name)) {
          const source = readFileSync(full, 'utf8');
          for (const index of oldIndexes) expect(source, full).not.toContain(index);
        }
      }
    };
    walk(base);
  }
});

it('keeps a one-release legacy bridge with a background backfill and completion guard before index removal', () => {
  const journal = JSON.parse(
    readFileSync(new URL('packages/db/migrations/meta/_journal.json', root), 'utf8'),
  ) as {
    entries: { tag: string }[];
  };
  const expand = journal.entries.find((entry) =>
    entry.tag.endsWith('_outbound_publications_expand'),
  );
  const cutover = journal.entries.find((entry) =>
    entry.tag.endsWith('_outbound_publication_index_cutover'),
  );
  const backfill = journal.entries.find((entry) =>
    entry.tag.endsWith('_outbound_publications_guard'),
  );
  if (!expand || !backfill || !cutover) throw Error('Missing publication migrations');
  const migration = readFileSync(
    new URL(`packages/db/migrations/${expand?.tag}.sql`, root),
    'utf8',
  );
  expect(migration).toContain('outbound_publication_insert AFTER INSERT ON public.outbound_events');
  expect(migration).not.toMatch(/UPDATE\s+(?:public\.)?outbound_events\s+(?:AS\s+\w+\s+)?SET/i);
  expect(migration).not.toContain('mirror_outbound');
  const initializer = migration
    .split('CREATE FUNCTION public.initialize_outbound_publication()')[1]
    ?.split('$$;')[0];
  expect(initializer).toBeDefined();
  expect(initializer).not.toMatch(
    /NEW\.(?:attempts|published_at|unpublished_at|publish_job_id|publish_claimed_at|publish_stopped_at|last_error|delivery_body_changed)/i,
  );
  expect(migration).not.toMatch(/DROP\s+TRIGGER|NO FORCE|FOREACH|COMMIT;/i);
  expect(migration).toContain('CREATE TRIGGER outbound_publication_legacy_update');
  expect(migration).toContain('ON CONFLICT (workspace_id, id) DO UPDATE SET');
  expect(migration).toContain('NEW.publish_job_id');
  expect(migration).toContain('ops.copy_outbound_publications_batch');
  const copy = readFileSync(new URL(`packages/db/migrations/${backfill?.tag}.sql`, root), 'utf8');
  expect(copy).not.toMatch(/ALTER TABLE|NO FORCE|COMMIT;/i);
  expect(copy).toContain('remaining integer := 10000');
  expect(copy).toContain('LIMIT remaining + 1');
  expect(copy).toContain('ON CONFLICT (workspace_id, id) DO NOTHING');
  expect(copy).toContain('outbound publication backfill incomplete');
  expect(copy).toContain('events.publications_backfill');
  expect(copy).toContain('publicationsBackfill / ocmgr jobs status --json');
  expect(journal.entries.indexOf(expand)).toBeLessThan(journal.entries.indexOf(backfill));
  expect(journal.entries.indexOf(backfill)).toBeLessThan(journal.entries.indexOf(cutover));
  const drop = readFileSync(new URL(`packages/db/migrations/${cutover?.tag}.sql`, root), 'utf8');
  expect(drop).toMatch(/^-- ocmgr:no-transaction\n/);
  for (const index of oldIndexes)
    expect(drop).toContain(`DROP INDEX CONCURRENTLY IF EXISTS "${index}";`);
});
