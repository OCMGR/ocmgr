import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActivityEvent, BackfillPage, Connector, IdentityFragment } from '@ocmgr/core';
import { expect, it } from 'vitest';
import { createCsvConnector } from '../../connectors/csv/src/index.js';
import { BACKFILL_COMMIT_ROWS, backfillBatches } from '../src/backfill-batches.js';
import { prepareConnectionCreate } from '../src/connections.js';

const fragment = (externalId: string) => ({ externalId }) as IdentityFragment;
const activity = (identityExternalId: string, externalId = identityExternalId) =>
  ({ identityExternalId, externalId }) as ActivityEvent;
const page = (fragments: IdentityFragment[], activities: ActivityEvent[] = []): BackfillPage => ({
  fragments,
  activities,
  nextCursor: null,
  stats: {},
});

it('uses 1,000 rows and leaves empty and exact-threshold pages intact', () => {
  expect(BACKFILL_COMMIT_ROWS).toBe(1_000);
  for (const input of [page([]), page([fragment('a')], [activity('a')])])
    expect(backfillBatches(input, 2)).toEqual([input]);
});

it('keeps nonadjacent fragments and all actor activity together, then activity-only actors', () => {
  const input = page(
    [fragment('a'), fragment('b'), fragment('a'), fragment('c')],
    [activity('orphan'), activity('b'), activity('a'), activity('orphan'), activity('other')],
  );
  expect(backfillBatches(input, 3)).toEqual([
    { fragments: [input.fragments[0], input.fragments[2]], activities: [input.activities[2]] },
    { fragments: [input.fragments[1], input.fragments[3]], activities: [input.activities[1]] },
    { fragments: [], activities: [input.activities[0], input.activities[3], input.activities[4]] },
  ]);
});

it('allows an oversized identity without an empty batch and normalizes source ids like ingest', () => {
  const input = page([fragment('a\0'), fragment('a'), fragment('b')], [activity('a')]);
  expect(backfillBatches(input, 1)).toEqual([
    { fragments: input.fragments.slice(0, 2), activities: input.activities },
    { fragments: [input.fragments[2]], activities: [] },
  ]);
});

it('puts activity-only actors in separate bounded batches after identity groups', () => {
  const input = page([fragment('a')], [activity('b'), activity('c'), activity('d')]);
  expect(backfillBatches(input, 2)).toEqual([
    { fragments: input.fragments, activities: [] },
    { fragments: [], activities: input.activities.slice(0, 2) },
    { fragments: [], activities: input.activities.slice(2) },
  ]);
});

it('preserves the first source actor when one activity ID occurs under two actors', () => {
  const input = page(
    [fragment('a'), fragment('b')],
    [activity('b', 'same'), activity('a', 'same')],
  );
  expect(backfillBatches(input, 1)).toEqual([input]);
});

it('can batch a single actor with more rows than a JavaScript argument list holds', () => {
  const many = Array.from({ length: 150_000 }, () => fragment('a'));
  const [first, last] = backfillBatches(page([...many, fragment('b')]));
  expect(first?.fragments).toHaveLength(many.length);
  expect(last?.fragments).toEqual([fragment('b')]);
});

it.each([200, 5_000])('batches a real CSV page with rowsPerPage=%i', async (rowsPerPage) => {
  const dir = await mkdtemp(join(tmpdir(), 'backfill-batches-'));
  try {
    const path = join(dir, 'contacts.csv');
    await writeFile(
      path,
      'Email or Identifier (Required),Full Name\n' +
        Array.from({ length: rowsPerPage }, (_, i) => `person-${i}@example.test,Person ${i}`).join(
          '\n',
        ),
    );
    const connector = createCsvConnector();
    const prepared = await prepareConnectionCreate(
      { kind: 'csv', config: { path, rowsPerPage } },
      connector as unknown as Connector,
    );
    const input = await connector.backfill(
      {
        connectionId: 'connection',
        ingestRunId: 'run',
        credentials: {},
        config: connector.configSchema.parse(prepared.preparation),
        now: () => '2026-12-01T12:00:00Z',
      },
      null,
    );
    expect(input.fragments).toHaveLength(rowsPerPage * 2);
    expect(backfillBatches(input)).toHaveLength(rowsPerPage === 200 ? 1 : 10);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
