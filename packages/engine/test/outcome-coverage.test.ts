import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { evaluateOutcomes, saveOutcome, saveOutcomeInput } from '../src/outcomes.js';

type Kind = Parameters<typeof seedConnection>[1];

describe.skipIf(databaseUrl() === null)('when an outcome can be called missed', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /** A connection, and whether it was last read before or after the deadline an hour ago. */
  async function source(
    tx: TenantTx,
    kind: Kind,
    read: 'before' | 'after' | 'never',
    config: Record<string, unknown> = {},
    status = 'active',
  ) {
    const id = await seedConnection(tx, kind);
    await tx.execute(
      sql`update connections set config=${JSON.stringify(config)}::jsonb,status=${status}::connection_status where id=${id}`,
    );
    if (read !== 'never')
      await tx.execute(
        sql`insert into ingest_runs(connection_id,kind,status,started_at,finished_at)
            values (${id},'backfill','succeeded',now()-interval '1 day',now()-make_interval(mins => ${read === 'after' ? 5 : 600}::int))`,
      );
    return id;
  }
  /** The state of one member's case, who has an account on each connection and did not return. */
  async function result(tx: TenantTx, accounts: string[], goalSource?: string) {
    const plan = await saveOutcome(
      tx,
      saveOutcomeInput.parse({
        name: 'Return',
        state: 'active',
        request_key: randomUUID(),
        definition: {
          start: 'first',
          goal: 'contribution',
          hours: 24,
          ...(goalSource ? { source: goalSource } : {}),
        },
      }),
    );
    let member: string | undefined;
    for (const k of accounts) {
      if (member === undefined) {
        const { rows } = await tx.execute<{ id: string }>(
          sql`insert into members default values returning id`,
        );
        member = rows[0]?.id;
      }
      await tx.execute(
        sql`insert into identities(connection_id,source_kind,external_id,member_id)
            select id,kind,${randomUUID()},${member} from connections where id=${k}`,
      );
    }
    await tx.execute(
      sql`insert into outcome_cases(plan_id,revision,definition,anchor_id,member_id,started_at,deadline,next_check)
          select id,revision,definition,gen_random_uuid(),${member},now()-interval '25 hours',now()-interval '1 hour',now() from outcome_plans where id=${plan.id}`,
    );
    await evaluateOutcomes(tx);
    const { rows } = await tx.execute<{ state: string }>(
      sql`select state from outcome_cases where plan_id=${plan.id}`,
    );
    return rows[0]?.state;
  }
  const inWorkspace = async (run: (tx: TenantTx) => Promise<void>) =>
    t.db.tenant(await seedWorkspace(t.system), run);

  it.each<[string, Kind, Record<string, unknown>]>([
    ['a CSV file', 'csv', { connector: 'csv' }],
    ['a Common Room migration', 'csv', { connector: 'commonroom' }],
    ['a Slack export', 'slack', { connector: 'slack-export' }],
    ['a Slack export stored without a connector', 'slack', {}],
    ['enrichment', 'enrichment', { connector: 'enrichment' }],
    ['a manually recorded activity', 'generic', { manual: true }],
  ])('does not wait for %s to be read again', (_name, kind, config) =>
    inWorkspace(async (tx) => {
      const live = await source(tx, 'github', 'after');
      const old = await source(tx, kind, 'before', config);
      expect(await result(tx, [live, old])).toBe('missed');
    }),
  );
  it('still waits for a live source the member uses', () =>
    inWorkspace(async (tx) => {
      const live = await source(tx, 'github', 'after');
      const quiet = await source(tx, 'discourse', 'before');
      expect(await result(tx, [live, quiet])).toBe('incomplete');
      expect(await result(tx, [live])).toBe('missed');
    }));
  it('waits for live Slack when the member is known only from an export', () =>
    inWorkspace(async (tx) => {
      const exported = await source(tx, 'slack', 'before', { connector: 'slack-export' });
      await source(tx, 'github', 'after');
      const slack = await source(tx, 'slack', 'before', { connector: 'slack' });
      expect(await result(tx, [exported])).toBe('incomplete');
      await tx.execute(
        sql`update ingest_runs set finished_at=now(),started_at=now() where connection_id=${slack}`,
      );
      expect(await result(tx, [exported])).toBe('missed');
    }));
  it('does not wait for a write-only destination that shares the generic kind', () =>
    inWorkspace(async (tx) => {
      const forms = await source(tx, 'generic', 'after', { connector: 'piece:typeform' });
      await source(tx, 'generic', 'never', { connector: 'piece:snowflake' });
      expect(await result(tx, [forms])).toBe('missed');
      expect(await result(tx, [forms], 'generic')).toBe('missed');
    }));
  it('judges a member known only from a file by the live sources they could appear on', () =>
    inWorkspace(async (tx) => {
      const file = await source(tx, 'csv', 'before', { connector: 'csv' });
      expect(await result(tx, [file])).toBe('incomplete');
      await source(tx, 'github', 'after');
      expect(await result(tx, [file])).toBe('missed');
      await source(tx, 'discourse', 'before', {}, 'needs_reauth');
      expect(await result(tx, [file])).toBe('incomplete');
    }));
  it('accepts a newer import when the chosen source only has files', () =>
    inWorkspace(async (tx) => {
      const first = await source(tx, 'csv', 'before', { connector: 'csv' });
      await source(tx, 'github', 'after');
      expect(await result(tx, [first], 'csv')).toBe('incomplete');
      await source(tx, 'csv', 'after', { connector: 'csv' });
      expect(await result(tx, [first], 'csv')).toBe('missed');
    }));
  it('checks the chosen source when the goal names one', () =>
    inWorkspace(async (tx) => {
      const github = await source(tx, 'github', 'after');
      await source(tx, 'slack', 'before', { connector: 'slack-export' });
      const csv = await source(tx, 'csv', 'before', { connector: 'csv' });
      expect(await result(tx, [github], 'slack')).toBe('incomplete');
      expect(await result(tx, [github], 'csv')).toBe('incomplete');
      await source(tx, 'slack', 'after', { connector: 'slack' });
      expect(await result(tx, [github], 'slack')).toBe('missed');
      await tx.execute(
        sql`update ingest_runs set finished_at=now(),started_at=now() where connection_id=${csv}`,
      );
      expect(await result(tx, [github], 'csv')).toBe('missed');
    }));
});
