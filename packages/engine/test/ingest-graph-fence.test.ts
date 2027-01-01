import type { IdentityFragment } from '@ocmgr/core';
import {
  FenceUpgradeError as GraphFenceUpgradeError,
  link,
  lockWorkspace,
  schema,
  type TenantTx,
} from '@ocmgr/db';
import {
  lockWorkspace as lockVault,
  FenceUpgradeError as VaultFenceUpgradeError,
} from '@ocmgr/vault';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { lockIngestMembers } from '../src/ingest-page-locks.js';
import { ingestTransaction } from '../src/ingest-transaction.js';
import { recomputeProfiles } from '../src/profiles.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const mergeMeta = {
  confidence: 1,
  method: 'manual' as const,
  createdBy: { type: 'system' as const },
};

it('keeps one public FenceUpgradeError class for both fences', () => {
  expect(VaultFenceUpgradeError).toBe(GraphFenceUpgradeError);
  expect(new GraphFenceUpgradeError('ws', 'graph')).toBeInstanceOf(VaultFenceUpgradeError);
});

describe.skipIf(databaseUrl() === null)('shared graph ingest', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function setup() {
    const ws = await seedWorkspace(h.system);
    const data = await h.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connectionId);
      return { connectionId, runId };
    });
    return { ws, ...data };
  }
  function page(
    p: { connectionId: string; runId: string },
    field: IdentityFragment['field'],
    value: string,
    externalId = 'same',
  ) {
    return {
      connectionId: p.connectionId,
      ingestRunId: p.runId,
      activities: [],
      fragments: [
        {
          connectionId: p.connectionId,
          ingestRunId: p.runId,
          source: 'github' as const,
          externalId,
          field,
          value,
          verified: false,
          observedAt: '2026-09-01T00:00:00Z',
        },
      ],
    };
  }
  async function shared(tx: TenantTx) {
    await lockVault(tx, 'shared');
    await lockWorkspace(tx, 'shared');
  }
  async function waiting(pid: number, advisory: boolean) {
    await vi.waitFor(
      async () => {
        const result = await h.superuser.query(
          'select locktype from pg_locks where pid=$1 and not granted',
          [pid],
        );
        expect(result.rows.length).toBeGreaterThan(0);
        expect(result.rows.some((r) => r.locktype === 'advisory')).toBe(advisory);
      },
      { timeout: 5000, interval: 20 },
    );
  }

  function raceIdentityInserts() {
    const bothInserting = gate();
    let arrivals = 0;
    return (tx: TenantTx) =>
      new Proxy(tx, {
        get(target, property, receiver) {
          if (property === 'execute')
            return async (query: Parameters<TenantTx['execute']>[0]) => {
              const text = new PgDialect().sqlToQuery(
                typeof query === 'string' ? sql.raw(query) : query.getSQL(),
              ).sql;
              if (/with inserted as/.test(text)) {
                if (++arrivals === 2) bothInserting.release();
                await bothInserting.promise;
              }
              return target.execute(query);
            };
          return Reflect.get(target, property, receiver);
        },
      });
  }

  it('standalone ingest accepts the concurrent ON CONFLICT winner without a retry wrapper', async () => {
    const p = await setup();
    const observe = raceIdentityInserts();
    const deliver = () =>
      h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        return ingest(observe(tx), page(p, 'name', 'Ada Example'));
      });
    const results = await Promise.all([deliver(), deliver()]);
    expect(results.map((r) => r.identitiesCreated).sort()).toEqual([0, 1]);
    await h.db.tenant(p.ws, async (tx) => {
      expect(await tx.select().from(schema.identities)).toHaveLength(1);
      expect(await tx.select().from(schema.members)).toHaveLength(1);
      expect(await tx.select().from(schema.observations)).toHaveLength(1);
    });
  });

  it('retries a concurrent claim for the same event without leaving an extra member', async () => {
    const p = await setup();
    const observe = raceIdentityInserts();
    const deliver = (actor: string) =>
      ingestTransaction(h.db, p.ws, async (tx, mode) => {
        await lockWorkspace(tx, mode);
        return ingest(observe(tx), {
          connectionId: p.connectionId,
          ingestRunId: p.runId,
          fragments: [],
          activities: [
            {
              source: 'github',
              connectionId: p.connectionId,
              externalId: 'one',
              identityExternalId: actor,
              type: 'comment',
              occurredAt: '2025-03-01T12:00:00Z',
              payload: {},
            },
          ],
        });
      });
    const results = await Promise.all([deliver('first'), deliver('second')]);
    expect(results.map((r) => r.activityEventsSkipped).sort()).toEqual([0, 1]);
    await h.db.tenant(p.ws, async (tx) => {
      expect(await tx.select().from(schema.members)).toHaveLength(1);
      expect(await tx.select().from(schema.identities)).toHaveLength(1);
      expect(await tx.select().from(schema.activityEvents)).toHaveLength(1);
    });
  });

  it('restarts before acquiring a lower owner discovered after the complete page lock', async () => {
    const p = await setup();
    const low = '00000000-0000-4000-8000-000000000001';
    const high = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const seed = (tx: TenantTx, memberId: string, externalId: string) =>
      tx.execute(sql`
        with m as (insert into members (id) values (${memberId}::uuid) returning id)
        insert into identities (connection_id, source_kind, external_id, member_id)
        select ${p.connectionId}::uuid, 'github', ${externalId}, id from m`);
    await h.db.tenant(p.ws, (tx) => seed(tx, high, 'same'));
    const input = page(p, 'name', 'Existing');
    input.fragments.push(...page(p, 'name', 'Late', 'late').fragments);
    const locked = gate(),
      created = gate();
    let attempts = 0;
    const writer = ingestTransaction(h.db, p.ws, async (tx, mode) => {
      await lockWorkspace(tx, mode);
      const members = new Set(
        (await lockIngestMembers(tx, p.connectionId, input, { noWait: true })).values(),
      );
      if (++attempts === 1) {
        expect([...members]).toEqual([high]);
        locked.release();
        await created.promise;
      } else expect([...members].sort()).toEqual([low, high]);
      return ingest(tx, input, members);
    });
    try {
      await locked.promise;
      await h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        await seed(tx, low, 'late');
      });
    } finally {
      created.release();
    }
    expect(await writer).toMatchObject({ identitiesCreated: 0, observations: 2 });
    expect(attempts).toBe(2);
    await h.db.tenant(p.ws, async (tx) => {
      expect(await tx.select().from(schema.members)).toHaveLength(2);
      expect(await tx.select().from(schema.observations)).toHaveLength(2);
    });
  });

  it('serializes the same member before dedupe and segment evaluation, preserving both deliveries', async () => {
    const p = await setup();
    const identity = await h.db.tenant(p.ws, async (tx) => {
      const identity = await seedIdentity(tx, p.connectionId, { externalId: 'same' });
      await tx.insert(schema.segments).values({
        name: 'GitHub members',
        definition: {
          filter: { field: 'contact.sources', op: 'any_of', value: ['github'] },
        },
      });
      return identity;
    });
    const wrote = gate(),
      release = gate(),
      started = gate();
    let pid = 0;
    const first = h.db.tenant(p.ws, async (tx) => {
      await shared(tx);
      await ingest(tx, page(p, 'name', 'Ada Example'));
      wrote.release();
      await release.promise;
    });
    let second: Promise<unknown> | undefined;
    try {
      await wrote.promise;
      second = h.db.tenant(p.ws, async (tx) => {
        await shared(tx);
        pid =
          (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
          0;
        started.release();
        return ingest(tx, page(p, 'email', 'ada@example.org'));
      });
      await started.promise;
      await waiting(pid, false); // member row, never the workspace graph fence
      release.release();
      await Promise.all([first, second]);
      // Recomputes intentionally remain exclusive; both committed observations
      // must survive in the profile once that existing writer runs.
      await h.db.tenant(p.ws, (tx) => recomputeProfiles(tx, [identity.memberId]));
      await h.db.tenant(p.ws, async (tx) => {
        const rows = await tx
          .select()
          .from(schema.segmentMemberships)
          .where(
            and(
              eq(schema.segmentMemberships.memberId, identity.memberId),
              isNull(schema.segmentMemberships.leftAt),
            ),
          );
        expect(rows).toHaveLength(1);
        expect(await tx.select().from(schema.observations)).toHaveLength(2);
        const [profile] = await tx
          .select()
          .from(schema.memberProfiles)
          .where(eq(schema.memberProfiles.memberId, identity.memberId));
        expect(profile?.attrs.name).toBe('Ada Example');
        expect(profile?.attrs.email).toEqual(['ada@example.org']);
      });
    } finally {
      release.release();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
  });

  it.each(['ingest', 'merge'] as const)(
    'serializes when %s holds the fence first',
    async (firstKind) => {
      const p = await setup();
      const [a, b] = await h.db.tenant(p.ws, async (tx) => [
        await seedIdentity(tx, p.connectionId, { externalId: 'same' }),
        await seedIdentity(tx, p.connectionId, { externalId: 'other' }),
      ]);
      if (!a || !b) throw new Error('missing fixture');
      const held = gate(),
        release = gate(),
        started = gate();
      let pid = 0;
      const run = async (tx: TenantTx, kind: 'ingest' | 'merge') => {
        if (kind === 'merge') return link(tx, a.id, b.id, mergeMeta);
        await shared(tx);
        return ingest(tx, page(p, 'name', 'Ada Example'));
      };
      const first = h.db.tenant(p.ws, async (tx) => {
        await run(tx, firstKind);
        held.release();
        await release.promise;
      });
      let second: Promise<unknown> | undefined;
      try {
        await held.promise;
        second = h.db.tenant(p.ws, async (tx) => {
          pid =
            (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
            0;
          started.release();
          return run(tx, firstKind === 'ingest' ? 'merge' : 'ingest');
        });
        await started.promise;
        await waiting(pid, true);
        release.release();
        await Promise.all([first, second]);
      } finally {
        release.release();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
    },
  );
});
