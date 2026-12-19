import { DatabaseSync } from 'node:sqlite';

// The native MCP Events source commits this metadata and cron receipt together.
// Retain no connection or payload. Bound work even on a heavily used gateway.
// Fail closed if receipt retention or a host schema change prevents an exact join.
export function findDelivery(path, job, run) {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=50');
    const matches = db
      .prepare(`
      WITH recent AS MATERIALIZED (
        SELECT completed_metadata_json AS meta FROM channel_ingress_events
        WHERE rowid > (SELECT max(rowid) FROM channel_ingress_events) - 4096
          AND channel_id = 'mcp-events' AND status = 'completed' AND lane_key = ?
          AND length(completed_metadata_json) BETWEEN 1 AND 2048
      )
      SELECT json_extract(meta, '$.eventId') AS delivery
      FROM recent CROSS JOIN cron_run_receipts r
      WHERE json_extract(meta, '$.jobId') = ?
        AND r.receipt_id = json_extract(meta, '$.receiptId')
        AND r.job_id = ? AND r.request_run_id = ?
      LIMIT 2
    `)
      .all(job, job, job, run);
    if (matches.length === 1) return matches[0].delivery;
  } finally {
    db.close();
  }
}
