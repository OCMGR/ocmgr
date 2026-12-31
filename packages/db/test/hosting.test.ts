import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createHostingWriter,
  type HostingState,
  hostingAccess,
  movementPaused,
  readHostingState,
} from '../src/hosting.js';
import type { Tx } from '../src/tenant.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

const day = 86_400_000;
const now = new Date('2026-12-26T12:00:00Z');
const state = (patch: Partial<HostingState> = {}): HostingState => ({
  status: 'active',
  readOnlyAt: null,
  pausedAt: null,
  endsAt: null,
  manageUrl: 'https://polar.sh/ocmgr/portal',
  sentAt: now,
  ...patch,
});

describe('hostingAccess', () => {
  it('is open until the control plane says otherwise', () => {
    expect(hostingAccess(null, now)).toMatchObject({ state: 'open', writes: true, status: null });
    expect(hostingAccess(state(), now)).toMatchObject({ state: 'open', message: null });
  });

  it('stays open, with its date, while a cancelled subscription runs out', () => {
    const endsAt = new Date(now.getTime() + 31 * day);
    const open = { state: 'open', writes: true, message: null, endsAt };
    expect(hostingAccess(state({ endsAt }), now)).toMatchObject(open);
    // Only the control plane stops anything. A late message must not.
    expect(hostingAccess(state({ endsAt }), new Date(endsAt.getTime() + day))).toMatchObject(open);
  });

  it('distinguishes an ended subscription from a later pause in background work', () => {
    const readOnlyAt = new Date(now.getTime() + day);
    const pausedAt = new Date(now.getTime() + 2 * day);
    const ended = state({ status: 'canceled', readOnlyAt, pausedAt });
    expect(hostingAccess(ended, now).message).toContain('subscription has ended');
    expect(hostingAccess(ended, readOnlyAt).message).not.toContain('Imports');
    expect(hostingAccess(ended, pausedAt).message).toContain('webhooks are kept for 14 days');
  });

  it.each(['past_due', 'canceled'] as const)(
    'keeps writes through the grace period, then refuses them (%s)',
    (status) => {
      const readOnlyAt = new Date(now.getTime() + day);
      expect(hostingAccess(state({ status, readOnlyAt }), now)).toMatchObject({
        state: 'grace',
        writes: true,
        message: expect.any(String),
      });
      // The date itself is the first read-only moment.
      expect(hostingAccess(state({ status, readOnlyAt }), readOnlyAt)).toMatchObject({
        state: 'read_only',
        writes: false,
        message: expect.any(String),
      });
    },
  );
});

it('never queries for a self-hosted instance', async () => {
  const select = vi.fn();
  expect(await movementPaused({ select } as unknown as Tx, false, now)).toBe(false);
  expect(await movementPaused({ select } as unknown as Tx, undefined, now)).toBe(false);
  expect(select).not.toHaveBeenCalled();
});

describe.skipIf(databaseUrl() === null)('the stored hosting state', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => t?.close());
  const read = () => t.db.tenant(ws, readHostingState);

  it('keeps the newest state, whatever order deliveries arrive in', async () => {
    const writer = createHostingWriter(t.pool);
    expect(await read()).toBeNull();
    const ended = state({
      status: 'canceled',
      readOnlyAt: new Date(now.getTime() + 14 * day),
      pausedAt: new Date(now.getTime() + 30 * day),
    });
    expect(await writer.write(ended)).toBe(true);
    expect(await writer.write(ended)).toBe(false);
    expect(await writer.write(state())).toBe(false);
    expect(await writer.write(state({ sentAt: new Date(now.getTime() - 1) }))).toBe(false);
    expect(await read()).toEqual(ended);

    const paid = state({
      endsAt: new Date(now.getTime() + 31 * day),
      sentAt: new Date(now.getTime() + 1),
    });
    expect(await writer.write(paid)).toBe(true);
    expect(await read()).toEqual(paid);

    const resumed = state({ sentAt: new Date(now.getTime() + 2) });
    expect(await writer.write(resumed)).toBe(true);
    expect(await read()).toEqual(resumed);
  });

  it('pauses movement from its own date, later than read-only', async () => {
    const pausedAt = new Date(now.getTime() + 30 * day);
    await createHostingWriter(t.pool).write(
      state({
        status: 'canceled',
        readOnlyAt: now,
        pausedAt,
        sentAt: new Date(now.getTime() + day),
      }),
    );
    const paused = (hosted: boolean, at: Date) =>
      t.db.tenant(ws, (tx) => movementPaused(tx, hosted, at));
    expect(await paused(true, new Date(pausedAt.getTime() - 1))).toBe(false);
    expect(await paused(true, pausedAt)).toBe(true);
    expect(await paused(false, pausedAt)).toBe(false);
  });

  it('cannot be changed by the role that requests and jobs run as', async () => {
    for (const statement of [
      sql`update ops.hosting_state set read_only_at = null, paused_at = null`,
      sql`delete from ops.hosting_state`,
      sql`insert into ops.hosting_state (status, sent_at) values ('active', now())`,
    ])
      await expect(t.db.tenant(ws, (tx) => tx.execute(statement))).rejects.toMatchObject({
        cause: { code: '42501' },
      });
  });
});
