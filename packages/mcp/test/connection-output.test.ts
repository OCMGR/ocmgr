import { describe, expect, it } from 'vitest';
import { ListConnectionsOutput } from '../src/schemas/connections.js';

const row = {
  id: 'connection',
  kind: 'self',
  name: 'manual',
  status: 'active',
  direction: 'source',
  hasCredentials: false,
  createdAt: '2026-09-26T00:00:00.000Z',
  identityCount: 1,
  health: { state: 'never' },
  runs7d: { total: 0, failed: 0 },
  matching: { verifiedEmailAccounts: 0, share: null },
};
describe('list_connections output', () => {
  it('requires the new fields and rejects free-text reasons and invalid counts/shares', () => {
    const connection = { ...row, internal: false };
    for (const field of ['health', 'runs7d', 'matching']) {
      const { [field]: omitted, ...without } = connection as Record<string, unknown>;
      expect(omitted).toBeDefined();
      expect(ListConnectionsOutput.safeParse({ connections: [without] }).success).toBe(false);
    }
    for (const patch of [
      { health: { state: 'attention', reason: 'Token secret-value rejected' } },
      { runs7d: { total: -1, failed: 0 } },
      { runs7d: { total: 1.5, failed: 0 } },
      { runs7d: { total: 0, failed: 0, days: [] } },
      {
        runs7d: {
          total: 0,
          failed: 0,
          days: Array(7).fill({ startedAt: row.createdAt, total: 0, failed: -1 }),
        },
      },
      { matching: { verifiedEmailAccounts: 1, share: 1.1 } },
    ])
      expect(
        ListConnectionsOutput.safeParse({ connections: [{ ...connection, ...patch }] }).success,
      ).toBe(false);
  });

  it('preserves the read-only enrichment provider and provenance summary', () => {
    const enrichment = {
      ...row,
      internal: false,
      kind: 'enrichment',
      provider: 'pdl',
      lastRun: {
        kind: 'import',
        status: 'succeeded',
        startedAt: row.createdAt,
        finishedAt: row.createdAt,
      },
    };
    expect(ListConnectionsOutput.parse({ connections: [enrichment] }).connections[0]).toEqual(
      enrichment,
    );
    expect(
      ListConnectionsOutput.safeParse({
        connections: [{ ...enrichment, provider: 'private-value' }],
      }).success,
    ).toBe(false);
  });

  it('requires and preserves the engine internal flag for every surface', () => {
    expect(ListConnectionsOutput.safeParse({ connections: [row] }).success).toBe(false);
    for (const internal of [true, false]) {
      expect(
        ListConnectionsOutput.parse({ connections: [{ ...row, internal }] }).connections[0]
          ?.internal,
      ).toBe(internal);
    }
  });
});
