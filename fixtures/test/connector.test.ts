/**
 * The fixture connectors partition the generated community by **connection**.
 *
 * One connector per source kind would put both Slack workspaces and both
 * forums on shared connection rows, so `ocmgr spike --fixture` would score
 * them as one population while `pnpm test:matcher` scores them as two.
 * Separate connectors exercise the database wiring of `Identity.connectionId`,
 * which ADR 0006's amendment reads.
 */
import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  FIXTURE_CONNECTOR_NAMES,
  type FixtureConfig,
  fixtureConnectors,
  fixtureFor,
} from '../src/index.js';

const config: FixtureConfig = { humans: 300, seed: '7', noise: 'medium', pageSize: 2000 };

const ctxFor = (connectionId: string): ConnectorContext<FixtureConfig> => ({
  connectionId,
  ingestRunId: 'run-1',
  config,
  credentials: {},
  now: () => '2026-09-01T00:00:00.000Z',
});

/** Every fragment a connector emits, draining its cursor. */
async function drain(name: (typeof FIXTURE_CONNECTOR_NAMES)[number]): Promise<Set<string>> {
  const connector = fixtureConnectors[name];
  const ctx = ctxFor(`db-${name}`);
  const seen = new Set<string>();
  let cursor = null as Parameters<typeof connector.backfill>[1];
  do {
    const page = await connector.backfill(ctx, cursor);
    for (const f of page.fragments) {
      expect(f.connectionId).toBe(ctx.connectionId);
      seen.add(f.externalId);
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return seen;
}

describe('fixture connectors', () => {
  it('registers one per generated connection', () => {
    expect([...FIXTURE_CONNECTOR_NAMES]).toEqual([
      'fixture-slack',
      'fixture-slack-2',
      'fixture-discourse',
      'fixture-discourse-2',
      'fixture-github',
      'fixture-csv',
    ]);
  });

  it('gives each connection its own identities, and between them the whole community', async () => {
    const fixture = fixtureFor(config);
    const expected = new Map<string, Set<string>>();
    for (const i of fixture.identities) {
      const set = expected.get(i.connectionId) ?? new Set<string>();
      set.add(i.externalId);
      expected.set(i.connectionId, set);
    }

    const drained = new Map<string, Set<string>>();
    for (const name of FIXTURE_CONNECTOR_NAMES) drained.set(name, await drain(name));

    const byConnection = new Map(
      [...drained].map(([name, ids]) => {
        const d = fixtureConnectors[name as (typeof FIXTURE_CONNECTOR_NAMES)[number]];
        return [name, { ids, source: d.source }] as const;
      }),
    );
    // The two doubled sources are the point: both connections carry identities,
    // and they are disjoint sets.
    const slack = byConnection.get('fixture-slack')?.ids as Set<string>;
    const slack2 = byConnection.get('fixture-slack-2')?.ids as Set<string>;
    const forum2 = byConnection.get('fixture-discourse-2')?.ids as Set<string>;
    expect(slack.size).toBeGreaterThan(0);
    expect(slack2.size).toBeGreaterThan(0);
    expect(forum2.size).toBeGreaterThan(0);
    expect([...slack2].filter((id) => slack.has(id))).toEqual([]);
    expect(slack2.size).toEqual(expected.get('conn-slack-2')?.size);
    expect(forum2.size).toEqual(expected.get('conn-discourse-2')?.size);

    let total = 0;
    for (const [, { ids }] of byConnection) total += ids.size;
    expect(total).toBe(fixture.identities.length);
  });

  it('reports the connection it reads', async () => {
    const v = await fixtureConnectors['fixture-slack-2'].verify(ctxFor('db-slack-2'));
    expect(v.ok).toBe(true);
    expect(v.details).toMatchObject({ source: 'slack', connection: 'conn-slack-2' });
  });
});
