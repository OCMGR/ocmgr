/**
 * `jobs status` must report the queue, connections and backups even when the
 * delivery service is misconfigured. The events block reports that failure as
 * `delivery: {ok: false, detail}` without stopping the remaining reads.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  backupOps: vi.fn(async () => ({ known: false })),
  instanceJudgmentUsage: vi.fn(async () => null),
  sinkCounts: vi.fn(async () => ({ pending: 0 })),
  workspaceOps: vi.fn(async () => ({
    connections: [{ id: '10000000-0000-4000-8000-000000000001', name: 'Community source' }],
  })),
}));
vi.mock('@ocmgr/events', async (original) => ({
  ...(await original<typeof import('@ocmgr/events')>()),
  eventCounts: vi.fn(async () => ({ unpublished: 0 })),
}));
vi.mock('@ocmgr/jobs', async (original) => ({
  ...(await original<typeof import('@ocmgr/jobs')>()),
  queueSnapshot: vi.fn(async () => ({
    installed: true,
    status: 'ok',
    reasons: [],
    deadLettersByQueue: [
      {
        queue: 'piece.poll',
        total: 2,
        last24Hours: 1,
        oldestSeconds: 90_000,
        connections: [
          {
            connectionId: '10000000-0000-4000-8000-000000000001',
            total: 2,
            last24Hours: 1,
            oldestSeconds: 90_000,
          },
        ],
      },
    ],
  })),
}));
vi.mock('../src/context.js', async (original) => ({
  ...(await original<typeof import('../src/context.js')>()),
  openHandles: () => ({
    pool: {},
    db: { tenant: (_ws: string, fn: (tx: unknown) => unknown) => fn({}) },
    close: async () => {},
  }),
}));

const { commandRoot } = await import('../src/command-root.js');
const { registerJobs } = await import('../src/commands/jobs.js');

const WS = '00000000-0000-4000-8000-000000000001';
let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
  process.exitCode = undefined;
});
afterEach(() => {
  process.env = saved;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

it('reports a misconfigured delivery service and still answers', async () => {
  process.env.OUTPOST_URL = 'http://outpost.test:3333/api/v1';
  delete process.env.OUTPOST_API_KEY;
  const program = commandRoot();
  registerJobs(program);
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((t) => {
    stdout.push(String(t));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((t) => {
    stderr.push(String(t));
    return true;
  });
  await program.parseAsync(['--json', '--workspace', WS, 'jobs', 'status'], { from: 'user' });
  expect(process.exitCode ?? 0).toBe(0);
  const result = JSON.parse(stdout.join(''));
  expect(result.queue).toMatchObject({ status: 'ok' });
  expect(result.events.delivery).toMatchObject({ ok: false });
  expect(result.events.delivery.detail).toContain('service credential');
  expect(result.events.delivery.detail).not.toContain('outpost.test');
});

it.each([false, true])('shows dead-letter queue and connection counts (json=%s)', async (json) => {
  delete process.env.OUTPOST_URL;
  const { queueSnapshot } = await import('@ocmgr/jobs');
  const program = commandRoot();
  registerJobs(program);
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
    stdout.push(String(text));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    stderr.push(String(text));
    return true;
  });
  await program.parseAsync([...(json ? ['--json'] : []), '--workspace', WS, 'jobs', 'status'], {
    from: 'user',
  });
  expect(process.exitCode ?? 0).toBe(0);
  expect(queueSnapshot).toHaveBeenLastCalledWith({}, { workspaceId: WS });
  if (json) {
    expect(JSON.parse(stdout.join('')).queue.deadLettersByQueue).toEqual([
      {
        queue: 'piece.poll',
        total: 2,
        last24Hours: 1,
        oldestSeconds: 90_000,
        connections: [
          {
            connectionId: '10000000-0000-4000-8000-000000000001',
            total: 2,
            last24Hours: 1,
            oldestSeconds: 90_000,
          },
        ],
      },
    ]);
  } else {
    expect(stdout.join('')).toContain('piece.poll');
    expect(stderr.join('')).toContain(
      'piece.poll: Community source (10000000-0000-4000-8000-000000000001): 2 dead letters, 1 in the last 24 hours, oldest 90000s',
    );
  }
});
