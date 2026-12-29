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
  let connectionId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      connectionId = await seedConnection(tx);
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
  it('trims each kind and connection for graph and evidence', () => {
    const filters = [
      '--kinds',
      'answer, reply ',
      '--connections',
      ` 018f0000-0000-7000-8000-000000000101, ${connectionId} `,
    ];
    const graph = cli(['graph', ...filters]);
    expect(graph.status, graph.stderr).toBe(0);
    const { totalEdges, nodes } = CommunityNetwork.parse(JSON.parse(graph.stdout));
    expect(totalEdges).toBe(2);
    const member = nodes[0]?.memberId;
    if (!member) throw new Error('Missing member');
    const evidence = cli(['evidence', '--member', member, ...filters]);
    expect(evidence.status, evidence.stderr).toBe(0);
    expect(NetworkEvidence.parse(JSON.parse(evidence.stdout)).events.length).toBeGreaterThan(0);
  });
  it('rejects empty entries and unsupported relationship kinds before querying', () => {
    expect(cli(['graph', '--kinds', 'reply, ,answer']).status).not.toBe(0);
    expect(cli(['graph', '--connections', `${connectionId}, `]).status).not.toBe(0);
    expect(cli(['graph', '--kinds', 'shared_channel']).status).not.toBe(0);
  });
});
