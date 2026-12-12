import { randomUUID } from 'node:crypto';
import type { TenantDb, Tx } from '@ocmgr/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  EVENTS_RETENTION_CRON,
  ledgerRetentionJob,
  sweepLedgerRetention,
} from '../src/retention.js';

function fixture(options: { behind?: boolean; failBatch?: boolean; empty?: boolean } = {}) {
  const id = randomUUID();
  const queries: string[] = [];
  let batches = 0;
  const tx = {
    execute: async (query: SQL) => {
      const text = new PgDialect().sqlToQuery(query).sql.replace(/\s+/g, ' ').trim();
      queries.push(text);
      const rows = text.includes('pg_stat_archiver')
        ? [{ behind: options.behind ?? false }]
        : text.includes('select w.id from workspaces')
          ? [{ id }]
          : text.startsWith('select s.id from sinks')
            ? [{ id: 'lagging-sink' }]
            : text.includes('public.lock_ledger_retention_batch')
              ? [{ ids: [id] }]
              : text.startsWith('select e.id, e.commit_id')
                ? options.empty
                  ? []
                  : Array.from({ length: 1000 }, () => ({ id, commit_id: id }))
                : [];
      if (text.startsWith('delete from outbound_events')) {
        batches++;
        if (options.failBatch) throw new Error('write failed');
      }
      return { rows, rowCount: text.startsWith('delete from') ? 1000 : rows.length };
    },
  } as unknown as Tx;
  const db = { sweeper: async <T>(run: (tx: Tx) => Promise<T>) => run(tx) } as TenantDb;
  return { db, queries, batches: () => batches };
}

describe('ledger retention orchestration', () => {
  it('caps the run at twenty transactions and logs counts and each lagging sink once', async () => {
    const f = fixture();
    const log = vi.fn();
    const counts = await sweepLedgerRetention(f.db, log);
    expect(f.batches()).toBe(20);
    expect(counts.outbound_events).toBe(20_000);
    expect(log.mock.calls.filter(([message]) => message.includes('held by sink'))).toHaveLength(1);
    expect(log).toHaveBeenLastCalledWith(
      'events: ledger retention',
      expect.objectContaining({ capped: true, batches: 20 }),
    );
    expect(f.queries.filter((q) => q === "set local statement_timeout = '30s'")).toHaveLength(21);
    expect(f.queries.filter((q) => q === "set local lock_timeout = '2s'")).toHaveLength(20);
  });

  it('skips the run when archiving has failed without a later success', async () => {
    const f = fixture({ behind: true });
    const log = vi.fn();
    await sweepLedgerRetention(f.db, log);
    expect(f.batches()).toBe(0);
    expect(f.queries).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      'events: ledger retention',
      expect.objectContaining({ skipped: 'archiver behind' }),
    );
  });

  it('stops on an empty page without consuming the delete budget', async () => {
    const f = fixture({ empty: true });
    const log = vi.fn();
    await sweepLedgerRetention(f.db, log);
    expect(f.batches()).toBe(0);
    expect(log).toHaveBeenLastCalledWith(
      'events: ledger retention',
      expect.objectContaining({ capped: false, batches: 0 }),
    );
  });

  it('reports only committed batches when a transaction fails', async () => {
    const f = fixture({ failBatch: true });
    const log = vi.fn();
    await expect(sweepLedgerRetention(f.db, log)).rejects.toThrow('write failed');
    expect(log).toHaveBeenLastCalledWith(
      'events: ledger retention',
      expect.objectContaining({ outbound_events: 0 }),
    );
  });

  it('registers an hourly singleton with no retries and a five-minute expiry', () => {
    expect(EVENTS_RETENTION_CRON).toBe('23 * * * *');
    expect(ledgerRetentionJob.name).toBe('events.retention');
    expect(ledgerRetentionJob.queue).toEqual({
      policy: 'singleton',
      retryLimit: 0,
      expireInSeconds: 300,
    });
  });
});
