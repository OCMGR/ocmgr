import { compareInstants } from '@ocmgr/core';
import { MigrationSourceError, OtherSourceWorkspaceError } from '../errors.js';
import {
  type DatasetCapability,
  MIGRATION_DATASETS,
  type MigrationInspection,
  type MigrationPage,
  type MigrationSource,
} from './types.js';

function oldestActivity(pages: MigrationPage[]): string | null {
  let oldest: string | null = null;
  for (const page of pages)
    for (const { occurredAt } of page.records)
      if (occurredAt && (!oldest || compareInstants(occurredAt, oldest) < 0)) oldest = occurredAt;
  return oldest;
}

/** Bounded read-only probe. Sampling is evidence of access, never proof of completeness. */
export async function inspectMigration(
  source: MigrationSource,
  expectedWorkspace: string,
  now = new Date(),
): Promise<MigrationInspection> {
  const actual = await source.workspace();
  if (actual !== expectedWorkspace) throw new OtherSourceWorkspaceError();
  const catalog = await source.capabilities?.();
  const datasets: DatasetCapability[] = [];
  for (const dataset of MIGRATION_DATASETS) {
    const capability: DatasetCapability = {
      dataset,
      transport: source.transport,
      status: 'unverified',
      fields: catalog?.[dataset] ?? [],
      sampled: 0,
      total: null,
      pagination: 'unverified',
      oldestActivity: null,
    };
    if (catalog && catalog[dataset] === undefined) {
      capability.reason = 'Dataset not advertised by the source catalog.';
      datasets.push(capability);
      continue;
    }
    try {
      const first = await source.page(dataset, null);
      if (first.rejected) throw new MigrationSourceError('contract');
      const sampled = [first];
      capability.sampled = first.records.length;
      capability.total = first.total;
      if (first.nextCursor) {
        const second = await source.page(dataset, first.nextCursor);
        if (
          second.rejected ||
          (second.nextCursor && !second.records.length) ||
          second.nextCursor === first.nextCursor
        )
          throw new MigrationSourceError('contract');
        sampled.push(second);
        capability.sampled += second.records.length;
        capability.pagination = 'verified';
      } else capability.pagination = 'single-page';
      if (dataset === 'activities') {
        if (source.transport === 'bundle') {
          // Bundle files are in export order and cannot request an oldest-first sort.
          if (sampled.at(-1)?.nextCursor)
            capability.reason =
              'The sample ends before the bundle does. Oldest activity is unverified.';
          else capability.oldestActivity = oldestActivity(sampled);
        } else {
          try {
            const oldest = await source.page(dataset, null, { oldest: true });
            if (oldest.rejected) throw new MigrationSourceError('contract');
            capability.oldestActivity = oldestActivity([oldest]);
          } catch {
            capability.reason = 'Activity access works; oldest-first retrieval is unverified.';
          }
        }
      }
      capability.status = 'available';
      if (!capability.fields.length)
        capability.fields = [...new Set(first.records.flatMap((r) => Object.keys(r.attributes)))];
    } catch (err) {
      if (err instanceof MigrationSourceError && err.kind === 'workspace') throw err;
      capability.status =
        err instanceof MigrationSourceError && err.kind === 'permission'
          ? 'unavailable'
          : 'unverified';
      capability.reason =
        err instanceof MigrationSourceError
          ? err.message
          : 'Source response could not be validated.';
    }
    datasets.push(capability);
  }
  return {
    sourceWorkspace: actual,
    checkedAt: now.toISOString(),
    datasets,
    warnings: [
      'Access is limited to the authorizing user. Verify workspace-wide permissions.',
      'Sampling does not establish full history or snapshot consistency. Reconcile after extraction.',
    ],
  };
}
