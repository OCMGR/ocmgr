import type { SourceHealth } from './connector.js';

type SourceKindFields = { connector?: string; kind?: string };

/** The source list, attention checks and digest must count the same connections. */
export function isShownSource(
  connection: SourceKindFields & { internal: boolean; direction?: 'source' | 'sink' },
): boolean {
  return (
    !connection.internal &&
    connection.direction !== 'sink' &&
    (connection.connector ?? connection.kind) !== 'judgment'
  );
}

type ImportSource = SourceKindFields & { health?: SourceHealth };

/** A one-off import finished and no newer file is staged. */
export function isCompletedImport(connection: ImportSource): boolean {
  const kind = connection.connector ?? connection.kind;
  return (
    (kind === 'csv' || kind === 'slack-export') && connection.health?.state === 'no_recent_data'
  );
}

export function sourceSuccessAt(
  connection: ImportSource & {
    lastSuccessAt?: string;
    lastRun?: { status: string; finishedAt?: string | undefined } | undefined;
  },
): string | undefined {
  // Inbound uploads throttle lastSuccessAt. The run records each batch's finish.
  if (isCompletedImport(connection) && connection.lastRun?.status === 'succeeded')
    return connection.lastRun.finishedAt ?? connection.lastSuccessAt;
  return connection.lastSuccessAt;
}

/** A drop of at least half, independent of display rounding. */
export function isQuietSourceDrop(metric: { value: number; previous: number }): boolean {
  return metric.previous > 0 && metric.value * 2 <= metric.previous;
}
