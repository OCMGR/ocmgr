import {
  applyRecord,
  type HeaderPlan,
  type Mapping,
  MappingBudget,
} from '@ocmgr/connector-catalogue';
import { isRoleAddress, normaliseEmail } from '@ocmgr/core';
import type { CsvConfig } from './config.js';
import { scanRows } from './read.js';

export const VERIFY_ROW_LIMIT = 10_000;

export interface CsvQuality {
  /** More rows exist; all counts cover only the inspected prefix. */
  truncated: boolean;
  rowsRead: number;
  roleAddresses: number;
  rowsWithNoUsableKey: number;
  duplicateExternalIds: number;
}
export const qualityHints = {
  rowsRead: 'Counts cover at most 10,000 data rows per file; verification writes no observations.',
  truncated: 'True means more rows exist; counts are lower bounds for the whole file.',
  columns: 'Review the proposed field, matching method and score before accepting.',
  unmappedColumns:
    'Unmapped headers remain custom values; edit columns to assign them. An activity file leaves them out, except a short title and a few IDs.',
  roleAddresses: 'Shared mailboxes are retained unverified and cannot key a person.',
  rowsWithNoUsableKey: 'Supply a stable non-role identifier for reliable recurring updates.',
  duplicateExternalIds:
    'Repeated source IDs address the same identity; inspect unintended collisions.',
};

/** Bounded prefix counts, including duplicate IDs across backfill page boundaries. */
export async function inspectRows(
  file: string,
  config: CsvConfig,
  resolved: { mapping: Mapping; streamName: string; plan: HeaderPlan } | null,
): Promise<CsvQuality> {
  const totals: CsvQuality = {
    truncated: false,
    rowsRead: 0,
    roleAddresses: 0,
    rowsWithNoUsableKey: 0,
    duplicateExternalIds: 0,
  };
  const ids = new Set<string>();
  // Mapping results are discarded after each record; only IDs accumulate here.
  const retained = new MappingBudget();
  for await (const row of scanRows(file, config)) {
    if (totals.rowsRead === VERIFY_ROW_LIMIT) {
      totals.truncated = true;
      break;
    }
    totals.rowsRead++;
    if (!resolved) {
      totals.rowsWithNoUsableKey++;
      totals.roleAddresses += row.filter(
        (cell) => normaliseEmail(cell) !== null && isRoleAddress(cell),
      ).length;
    }
    if (resolved) {
      const record = applyRecord(
        resolved.mapping,
        resolved.streamName,
        row,
        {
          connectionId: 'verify',
          ingestRunId: 'verify',
          observedAt: '1970-01-01T00:00:00.000Z',
        },
        { plan: resolved.plan },
      );
      totals.roleAddresses += record.roleAddresses;
      if (record.noUsableKey) totals.rowsWithNoUsableKey++;
      if (record.externalId !== null) {
        if (ids.has(record.externalId)) totals.duplicateExternalIds++;
        if (!ids.has(record.externalId)) {
          retained.text(record.externalId, 1);
          ids.add(record.externalId);
        }
      }
    }
  }
  return totals;
}
