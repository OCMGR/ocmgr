import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { CommunityNetwork, NetworkEvidence } from '@ocmgr/core';
import { communityNetwork, ingest, networkEvidence } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const BIN = join(import.meta.dirname, '../dist/bin.js');
const window = { since: '2026-10-01T00:00:00Z', until: '2026-11-01T00:00:00Z' };
describe.skipIf(databaseUrl() === null)('network CLI against fresh imports', () => {
  let t: TestDatabase;
  let workspace: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx);
      const ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [],
        activities: ['a', 'b', 'c'].map((id, index) => ({
          source: 'github',
          connectionId,
          externalId: id,
          identityExternalId: id,
          type: 'comment',
          occurredAt: '2026-10-25T00:00:00Z',
          payload: { networkVisibility: 'public' },
          context: {
            version: 1,
            contentKey: id,
            ...(index
              ? { response: { kind: 'reply', targetContentKey: index === 1 ? 'a' : 'b' } }
              : {}),
          },
        })),
      });
    });
  });
  afterAll(async () => t?.close());
  const cli = (args: string[]) =>
    spawnSync(
      process.execPath,
      [BIN, 'network', ...args, '--since', window.since, '--until', window.until, '--json'],
      {
        env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: workspace },
        encoding: 'utf8',
      },
    );
  it('matches graph scores and paged evidence from the shared engine', async () => {
    const output = cli(['graph', '--rank-by', 'bridges', '--limit', '1']);
    expect(output.status, output.stderr).toBe(0);
    const graph = CommunityNetwork.parse(JSON.parse(output.stdout));
    expect(graph).toEqual(
      await t.db.tenant(workspace, (tx) =>
        communityNetwork(tx, { ...window, rankBy: 'bridges', limit: 1 }),
      ),
    );
    expect(graph.totalEdges).toBe(2);
    expect(graph.nodes[0]?.connections).toBe(2);
    const memberId = graph.nodes[0]?.memberId;
    if (!memberId) throw new Error('Missing bridge');
    const first = cli(['evidence', '--member', memberId, '--limit', '1']);
    expect(first.status, first.stderr).toBe(0);
    const evidence = NetworkEvidence.parse(JSON.parse(first.stdout));
    expect(evidence).toEqual(
      await t.db.tenant(workspace, (tx) => networkEvidence(tx, { ...window, memberId, limit: 1 })),
    );
    if (!evidence.nextCursor) throw new Error('Missing evidence cursor');
    const second = cli([
      'evidence',
      '--member',
      memberId,
      '--limit',
      '1',
      '--cursor',
      evidence.nextCursor,
    ]);
    expect(second.status, second.stderr).toBe(0);
    expect(NetworkEvidence.parse(JSON.parse(second.stdout)).events[0]?.activityId).not.toBe(
      evidence.events[0]?.activityId,
    );
  });
  it('rejects an unsupported relationship kind before querying', () => {
    expect(cli(['graph', '--kinds', 'shared_channel']).status).not.toBe(0);
  });
});
