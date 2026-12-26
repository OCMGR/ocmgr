import { MigrationSourceError, OtherSourceWorkspaceError } from '../errors.js';
import {
  type DatasetCapability,
  MIGRATION_DATASETS,
  type MigrationInspection,
  type MigrationSource,
} from './types.js';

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
        capability.sampled += second.records.length;
        capability.pagination = 'verified';
      } else capability.pagination = 'single-page';
      if (dataset === 'activities') {
        try {
          const oldest = await source.page(dataset, null, { oldest: true });
          capability.oldestActivity = oldest.records.reduce<string | null>(
            (date, r) => (r.occurredAt && (!date || r.occurredAt < date) ? r.occurredAt : date),
            null,
          );
        } catch {
          capability.reason = 'Activity access works; oldest-first retrieval is unverified.';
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
