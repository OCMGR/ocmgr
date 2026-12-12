import { describe, expect, it, vi } from 'vitest';
import { DEAD_LETTER_WARN_SECONDS } from '../src/health.js';
import { type OpsDb, queueSnapshot } from '../src/ops.js';

function queueDb(age: number | null, canaryAge = 60): OpsDb {
  const answers = [
    [{ present: true }],
    age === null ? [] : [{ name: 'dead', state: 'created', n: 492, oldest: age }],
    [{ oldest: null, long_active: 0, canary_age: canaryAge, pieces_canary_age: 60 }],
    [],
    [],
  ];
  return { query: async <R>() => ({ rows: answers.shift() as R[] }) };
}

describe('unresolved dead-letter warnings', () => {
  it('combines connection groups into queue totals without returning payload fields', async () => {
    const connectionId = '00000000-0000-4000-8000-000000000001';
    const answers = [
      [{ present: true }],
      [{ name: 'dead', state: 'created', n: 10, oldest: 100_000 }],
      [{ oldest: null, long_active: 0, canary_age: 60, pieces_canary_age: 60 }],
      [],
      [
        {
          queue: 'piece.poll',
          connection_id: connectionId,
          total: 3,
          last_24_hours: 2,
          oldest: 100_000,
          data: { secret: 'never expose' },
        },
        { queue: 'piece.poll', connection_id: null, total: 4, last_24_hours: 4, oldest: 300 },
        { queue: 'system.backup', connection_id: null, total: 2, last_24_hours: 1, oldest: 90_000 },
        { queue: null, connection_id: null, total: 1, last_24_hours: 1, oldest: 60 },
      ],
    ];
    const calls = vi.fn();
    const db: OpsDb = {
      query: async <R>(text: string, values?: unknown[]) => {
        calls(text, values);
        return { rows: answers.shift() as R[] };
      },
    };
    const snapshot = await queueSnapshot(db, { workspaceId: connectionId });
    expect(snapshot.deadLettersByQueue).toEqual([
      {
        queue: 'piece.poll',
        total: 7,
        last24Hours: 6,
        oldestSeconds: 100_000,
        connections: [{ connectionId, total: 3, last24Hours: 2, oldestSeconds: 100_000 }],
      },
      { queue: 'system.backup', total: 2, last24Hours: 1, oldestSeconds: 90_000, connections: [] },
      { queue: null, total: 1, last24Hours: 1, oldestSeconds: 60, connections: [] },
    ]);
    expect(calls).toHaveBeenLastCalledWith(expect.any(String), [connectionId]);
    expect(JSON.stringify(snapshot)).not.toContain('never expose');
  });

  it.each([null, 0, DEAD_LETTER_WARN_SECONDS])('does not warn at age %s', async (age) => {
    expect(await queueSnapshot(queueDb(age))).toMatchObject({ status: 'ok', reasons: [] });
  });

  it('warns strictly after 24 hours, with the count and oldest age', async () => {
    const age = DEAD_LETTER_WARN_SECONDS + 1;
    expect(await queueSnapshot(queueDb(age))).toMatchObject({
      status: 'queue_failing',
      deadLetters: 492,
      oldestRunnableSeconds: null,
      failingQueues: [],
      reasons: [`492 unresolved dead letters; oldest is ${age}s old (over 24 hours)`],
    });
  });

  it('preserves a stuck-worker alert alongside the dead-letter warning', async () => {
    const snapshot = await queueSnapshot(queueDb(90_000, 1_000));
    expect(snapshot.status).toBe('queue_stuck');
    expect(snapshot.reasons).toEqual([
      'canary last ran 1000s ago',
      '492 unresolved dead letters; oldest is 90000s old (over 24 hours)',
    ]);
  });
});
