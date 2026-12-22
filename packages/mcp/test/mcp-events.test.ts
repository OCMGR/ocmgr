import { randomUUID } from 'node:crypto';
import { type EventsClient, listMcpSubscriptions, mcpTenantId } from '@ocmgr/events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { list_event_subscriptions } from '../src/tools/mcp-events.js';

vi.mock('@ocmgr/events', async (original) => ({
  ...(await original<typeof import('@ocmgr/events')>()),
  listMcpSubscriptions: vi.fn(),
  mcpWorkspaceVolumes: async () => ({ 'member.created': 17 }),
}));

type Subscription = Awaited<ReturnType<typeof listMcpSubscriptions>>[number];
type Attempt = Awaited<ReturnType<EventsClient['attempts']>>['attempts'][number];
const workspaceId = randomUUID();
const latest = '2026-12-05T00:00:00.000Z';
const older = '2026-11-01T00:00:00.000Z';
const subscription = (id: string, principal = 'api:owner'): Subscription => ({
  id,
  principal,
  workspaceId,
  clientId: null,
  grantId: null,
  grantGeneration: null,
  purpose: null,
  eventName: 'member.created',
  arguments: {},
  expiresAt: '2099-01-01T00:00:00.000Z',
  createdAt: older,
  recommended: false,
});
const attempt = (
  destinationId: string,
  time: string | null = latest,
  status: Attempt['status'] = 'success',
): Attempt => ({
  id: randomUUID(),
  destinationId,
  eventId: randomUUID(),
  topic: null,
  time,
  status,
  code: null,
  attemptNumber: 1,
  manual: false,
});
// Honor the real query contract, including filters before pagination. Finite
// histories let the same semantic assertions run against main's full walk.
function history(
  rows: Subscription[],
  entries: Record<string, Attempt[]> = {},
  states = rows.map(({ id }) => ({ id, authorized: true, reporting: false })),
) {
  vi.mocked(listMcpSubscriptions).mockResolvedValue(rows);
  const attempts = vi.fn<EventsClient['attempts']>(async (tenant, options) => {
    const selected = (entries[tenant] ?? [])
      .filter(
        (a) =>
          (!options.status || a.status === options.status) &&
          (!options.destinationId || a.destinationId === options.destinationId),
      )
      .sort((a, b) => (b.time ?? 'z').localeCompare(a.time ?? 'z'));
    const offset = Number(options.cursor ?? 0);
    const end = offset + (options.pageLimit ?? 20);
    return {
      attempts: selected.slice(offset, end),
      ...(end < selected.length ? { nextCursor: String(end) } : {}),
    };
  });
  const tx = {
    execute: async () => ({ rows: states }),
    select: () => ({
      from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }),
    }),
  };
  const ctx = {
    workspaceId,
    actor: { type: 'api', id: 'owner' },
    adminEnabled: false,
    run: async (fn: (tx: unknown) => Promise<unknown>) => fn(tx),
    eventsClient: () => ({ attempts }),
  } as unknown as ToolContext;
  return { ctx, attempts, read: () => list_event_subscriptions.handler(ctx, {}) };
}
const tenant = mcpTenantId(workspaceId, 'api:owner');
beforeEach(() => vi.clearAllMocks());

describe('subscription latest retained delivery', () => {
  it('matches reporting plans by subscription independently of access and delivery history', async () => {
    const { read } = history(
      [subscription('quiet'), subscription('received'), subscription('revoked')],
      { [tenant]: [attempt('received')] },
      [
        { id: 'received', authorized: true, reporting: false },
        { id: 'revoked', authorized: false, reporting: true },
        { id: 'quiet', authorized: true, reporting: true },
      ],
    );
    expect((await read()).subscriptions).toMatchObject([
      { id: 'quiet', active: true, reporting: true, lastDeliveryAt: null },
      { id: 'received', active: true, reporting: false, lastDeliveryAt: latest },
      { id: 'revoked', active: false, reporting: true },
    ]);
  });

  it.each(['none', 'failed', 'undated'])(
    'returns null with %s attempts and preserves subscription metadata',
    async (kind) => {
      const row = subscription('quiet');
      const entries =
        kind === 'none'
          ? []
          : [
              attempt(
                row.id,
                kind === 'undated' ? null : latest,
                kind === 'failed' ? 'failed' : 'success',
              ),
            ];
      const { read, attempts } = history([row], { [tenant]: entries });
      const result = await read();
      expect(result.subscriptions).toEqual([
        expect.objectContaining({
          id: row.id,
          lastDeliveryAt: null,
          mine: true,
          active: true,
          createdAt: older,
          expiresAt: row.expiresAt,
          eventsLast7Days: 17,
        }),
      ]);
      expect(result.subscriptions[0]).not.toHaveProperty('principal');
      expect(result.failedDeliveries).toEqual([]);
      expect(attempts).toHaveBeenCalledTimes(1);
    },
  );

  it('stops when all destinations are found, retaining the newest success rather than the latest failure', async () => {
    const { read, attempts } = history([subscription('one'), subscription('two')], {
      [tenant]: [
        attempt('one', '2026-12-06T00:00:00.000Z', 'failed'),
        attempt('one', older),
        attempt('one', latest),
        attempt('two', latest),
        ...Array.from({ length: 4000 }, () => attempt('unlisted', older)),
      ],
    });
    expect((await read()).subscriptions.map((s) => s.lastDeliveryAt)).toEqual([latest, latest]);
    expect(attempts).toHaveBeenCalledTimes(1);
  });

  it('finds successes on later pages and beyond the tenant page budget, without walking the whole history', async () => {
    const { read, attempts } = history(
      ['busy', 'middle', 'quiet', 'never'].map((id) => subscription(id)),
      {
        [tenant]: [
          ...Array.from({ length: 1100 }, () => attempt('busy')),
          attempt('middle', '2026-12-04T00:00:00.000Z'),
          ...Array.from({ length: 5000 }, () => attempt('busy', '2026-12-03T00:00:00.000Z')),
          attempt('quiet', older),
          attempt('quiet', '2026-10-01T00:00:00.000Z'),
          attempt('never', latest, 'failed'),
        ],
      },
    );
    expect((await read()).subscriptions.map((s) => s.lastDeliveryAt)).toEqual([
      latest,
      '2026-12-04T00:00:00.000Z',
      older,
      null,
    ]);
    expect(attempts).toHaveBeenCalledTimes(5);
    expect(attempts.mock.calls.slice(3)).toEqual([
      [tenant, { destinationId: 'quiet', status: 'success', pageLimit: 1 }],
      [tenant, { destinationId: 'never', status: 'success', pageLimit: 1 }],
    ]);
  });

  it('skips undated successes even in the destination fallback', async () => {
    const { read, attempts } = history([subscription('quiet')], {
      [tenant]: [
        attempt('quiet', null),
        ...Array.from({ length: 4000 }, () => attempt('unlisted')),
        attempt('quiet', older),
      ],
    });
    expect((await read()).subscriptions[0]?.lastDeliveryAt).toBe(older);
    expect(attempts).toHaveBeenLastCalledWith(tenant, {
      destinationId: 'quiet',
      status: 'success',
      pageLimit: 1,
      cursor: '1',
    });
  });

  it('keeps admin results scoped by both principal and workspace', async () => {
    const other = mcpTenantId(workspaceId, 'api:other');
    const foreign = mcpTenantId(randomUUID(), 'api:owner');
    const { ctx, read, attempts } = history(
      [subscription('one'), subscription('two', 'api:other')],
      {
        [tenant]: [attempt('one', older), attempt('two', latest)],
        [other]: [attempt('two', older), attempt('one', latest)],
        [foreign]: [attempt('one', latest)],
      },
    );
    ctx.adminEnabled = true;
    expect((await read()).subscriptions).toMatchObject([
      { id: 'one', principal: 'api:owner', mine: true, lastDeliveryAt: older },
      { id: 'two', principal: 'api:other', mine: false, lastDeliveryAt: older },
    ]);
    expect(attempts.mock.calls.map(([selected]) => selected).sort()).toEqual(
      [tenant, other].sort(),
    );
  });

  it('returns every subscription beyond an attempt page and bounds concurrent fallback requests', async () => {
    const rows = Array.from({ length: 1005 }, (_, i) => subscription(`sub-${i}`));
    const { read, attempts } = history(rows, {
      [tenant]: Array.from({ length: 4000 }, () => attempt('unlisted')),
    });
    const implementation = attempts.getMockImplementation();
    if (!implementation) throw new Error('Missing history');
    let pending = 0;
    let peak = 0;
    attempts.mockImplementation(async (...args) => {
      peak = Math.max(peak, ++pending);
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return await implementation(...args);
      } finally {
        pending--;
      }
    });
    expect((await read()).subscriptions.map((s) => s.id)).toEqual(rows.map((r) => r.id));
    expect(peak).toBeLessThanOrEqual(8);
    expect(attempts).toHaveBeenCalledTimes(1008);
  });

  it.each(['bulk', 'fallback'] as const)(
    'propagates service errors and timeouts in the %s query',
    async (phase) => {
      for (const error of [
        new Error('Outpost unavailable'),
        new DOMException('Timed out', 'TimeoutError'),
      ]) {
        const { read, attempts } = history([subscription('quiet')], {
          [tenant]: Array.from({ length: 4000 }, () => attempt('unlisted')),
        });
        const implementation = attempts.getMockImplementation();
        if (!implementation) throw new Error('Missing history');
        attempts.mockImplementation(async (selected, options) => {
          if (phase === 'bulk' || options.destinationId) throw error;
          return implementation(selected, options);
        });
        await expect(read()).rejects.toBe(error);
      }
    },
  );

  it('rejects repeated pagination cursors instead of returning partial metadata', async () => {
    const { read, attempts } = history([subscription('quiet')]);
    attempts.mockResolvedValue({ attempts: [], nextCursor: 'same' });
    await expect(read()).rejects.toThrow('MCP acknowledgement pagination repeated');
  });

  it('does not query Outpost without subscriptions or a configured client', async () => {
    const empty = history([]);
    expect((await empty.read()).subscriptions).toEqual([]);
    expect(empty.attempts).not.toHaveBeenCalled();
    const absent = history([subscription('quiet')]);
    delete absent.ctx.eventsClient;
    expect((await absent.read()).subscriptions[0]?.lastDeliveryAt).toBeNull();
    expect(absent.attempts).not.toHaveBeenCalled();
  });
});
