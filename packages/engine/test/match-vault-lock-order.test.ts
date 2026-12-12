/**
 * `match.identity` takes no vault fence, judgment on or off. The provider is
 * instance configuration: `judgmentProviderFor` reads workspace settings and
 * the environment, not a vault credential. A vault fence would unnecessarily
 * queue matches behind notes, presence, CRM writes, erasure and rotation.
 *
 * Hold the vault fence in another transaction for the whole match. The job
 * must finish and enqueue its grey pair for a shadow pass after commit.
 */
import { randomBytes } from 'node:crypto';
import type { IdentityFragment, ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { createFakeJudgment } from '@ocmgr/judgment';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest, rebuildKeys, refreshKeyCounts, setWorkspaceSettings } from '../src/index.js';
import { runShadowJudgments, type ShadowPair } from '../src/judgment.js';
import { JudgmentShadowPayload, pipelineJobs } from '../src/pipeline-jobs.js';

const T0 = '2026-09-01T00:00:00.000Z';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe.skipIf(databaseUrl() === null)('match.identity and the vault fence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `match-lock:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it('matches and hands its pairs to the shadow pass while another transaction holds the vault', async () => {
    // The instance key switches judgment on for every workspace; the provider
    // itself is never reached (the shadow pass below is given a fake).
    vi.stubEnv('TYPESAFE_API_KEY', 'stub-key');
    const ws = await seedWorkspace(t.system);
    const identityId = await t.db.tenant(ws, async (tx) => {
      const csv = await seedConnection(tx, 'csv');
      const slack = await seedConnection(tx, 'slack');
      const csvRun = await seedIngestRun(tx, csv);
      const slackRun = await seedIngestRun(tx, slack);
      const frag = (
        source: 'csv' | 'slack',
        connectionId: string,
        externalId: string,
        field: ObservationField,
        value: string,
        ingestRunId: string,
      ): IdentityFragment => ({
        source,
        connectionId,
        externalId,
        field,
        value,
        verified: false,
        observedAt: T0,
        ingestRunId,
      });
      // A cross-source grey pair: CSV never auto-links on an unverified
      // address (ADR 0008), so the pair goes to review and to the provider.
      for (const [source, connectionId, runId, externalId] of [
        ['csv', csv, csvRun, 'person0'],
        ['slack', slack, slackRun, 'U-person0'],
      ] as const)
        await ingest(tx, {
          connectionId,
          ingestRunId: runId,
          fragments: [
            frag(source, connectionId, externalId, 'handle', 'person0', runId),
            frag(source, connectionId, externalId, 'name', 'Givenperson0 Familyperson0', runId),
            frag(source, connectionId, externalId, 'email', 'person0@person0.example', runId),
          ],
          activities: [],
        });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await setWorkspaceSettings(tx, { judgmentEnabled: true });
      const [identity] = await tx
        .select({ id: schema.identities.id })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'person0'));
      return identity?.id as string;
    });

    // Erasure's first lock, held until the match has committed.
    const vaultHeld = gate();
    const releaseVault = gate();
    const holding = t.db.redactor(ws, async (tx) => {
      await lockVault(tx);
      vaultHeld.release();
      await releaseVault.promise;
    });
    await vaultHeld.promise;

    const sent: unknown[] = [];
    const ctx: JobContext = {
      jobId: crypto.randomUUID(),
      jobName: 'match.identity',
      db: t.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (job, payload) => {
        if (job.name === 'judgment.shadow') sent.push(payload);
        return null;
      },
    };
    try {
      // A job that waited for the vault would fail here instead of hanging.
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '3s'`);
        await pipelineJobs().matchIdentity.run(tx, { workspaceId: ws, identityId }, ctx);
      });
    } finally {
      releaseVault.release();
      await holding;
    }

    // The grey pair must reach the shadow pass without a vault fence.
    expect(sent).toHaveLength(1);
    const payload = JudgmentShadowPayload.parse(sent[0]);
    expect(payload.workspaceId).toBe(ws);
    expect(payload.pairs).toHaveLength(1);
    expect([payload.pairs[0]?.a, payload.pairs[0]?.b]).toContain(identityId);

    // And the pass, run after the commit as the job runs it, judges that pair.
    const pairs: ShadowPair[] = payload.pairs.map((p) => ({
      a: p.a,
      b: p.b,
      breakdown: { signals: p.signals },
    }));
    const report = await runShadowJudgments(t.db, ws, pairs, {
      provider: {
        id: 'fake',
        capCalls: 10,
        provider: createFakeJudgment({ env: { OCMGR_JUDGMENT_FAKE: '1' } }),
      },
    });
    expect(report).toMatchObject({ pairs: 1, judged: 1, failures: 0 });
  });
});
