import { randomUUID } from 'node:crypto';
import type { TenantDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ensureInstanceEventsDeliverySince, prepareEventsDelivery } from '../src/availability.js';
import { recordEvent } from '../src/log.js';
import type { EventsClient } from '../src/outpost.js';
import { publishRecordedEvents } from '../src/recovery.js';

describe.skipIf(databaseUrl() === null)('first delivery sweep uses one database clock', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('keeps activity recorded between workspace visits pending, with no injected clock', async () => {
    const first = await seedWorkspace(t.system);
    const second = await seedWorkspace(t.system);
    const [a, b] = [first, second].sort();
    if (a === undefined || b === undefined) throw new Error('missing workspace');
    let eventId: string | undefined;
    const db: TenantDb = {
      ...t.db,
      tenant: async (workspaceId, fn) => {
        const result = await t.db.tenant(workspaceId, fn);
        if (workspaceId === a && eventId === undefined) {
          const event = await t.db.tenant(b, (tx) =>
            recordEvent(tx, {
              topic: 'member.created',
              data: {
                member_id: randomUUID(),
                sources: ['github'],
                profile: { name: 'New member' },
              },
            }),
          );
          eventId = event.id;
        }
        return result;
      },
    };
    await prepareEventsDelivery(db, { health: async () => ({ ok: true }) } as EventsClient);
    const { rows } = await t.superuser.query(
      'select unpublished_at from outbound_publications where id = $1',
      [eventId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].unpublished_at).toBeNull();
    const boundaries = await t.superuser.query(
      'select count(distinct events_delivery_since)::int as n from workspace_settings',
    );
    expect(boundaries.rows[0].n).toBe(1);
  });

  it('shares first availability when explicit recovery overtakes the first sweep', async () => {
    const isolated = await freshDatabase();
    try {
      const a = await seedWorkspace(isolated.system);
      const b = await seedWorkspace(isolated.system);
      let ready!: () => void;
      const reached = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let proceed!: () => void;
      const gate = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      let paused = false;
      const db: TenantDb = {
        ...isolated.db,
        tenant: async (workspaceId, fn) => {
          if (!paused) {
            paused = true;
            ready();
            await gate;
          }
          return isolated.db.tenant(workspaceId, fn);
        },
      };
      const client = {
        health: async () => ({ ok: true }),
        publish: async () => {},
      } as unknown as EventsClient;
      const sweeping = prepareEventsDelivery(db, client);
      await reached; // The first successful probe and database clock read have completed.
      const event = await isolated.db.tenant(b, (tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: {
            member_id: randomUUID(),
            sources: ['github'],
            profile: { name: 'Arrived after first probe' },
          },
        }),
      );
      try {
        await publishRecordedEvents(
          (fn) => isolated.db.tenant(b, fn),
          b,
          client,
          {},
          undefined,
          'off',
          () => ensureInstanceEventsDeliverySince(isolated.db),
        );
      } finally {
        proceed();
        await sweeping;
      }
      const { rows } = await isolated.superuser.query(
        'select unpublished_at from outbound_publications where id = $1',
        [event.id],
      );
      expect(rows[0].unpublished_at).toBeNull();
      expect(a).not.toBe(b);
    } finally {
      await isolated.close();
    }
  });
  it('seeds upgrades precisely and gives the sweeper only immutable registration privileges', async () => {
    const isolated = await freshDatabase();
    try {
      const ws = await seedWorkspace(isolated.system);
      await prepareEventsDelivery(isolated.db, {
        health: async () => ({ ok: false }),
      } as EventsClient);
      await publishRecordedEvents(
        (fn) => isolated.db.tenant(ws, fn),
        ws,
        {
          health: async () => {
            throw new Error('dry run probed');
          },
        } as unknown as EventsClient,
        { dry_run: true },
        undefined,
        'off',
        () => ensureInstanceEventsDeliverySince(isolated.db),
      );
      expect(
        (await isolated.superuser.query('select * from ops.events_delivery_state')).rows,
      ).toHaveLength(0);
      await isolated.superuser.query(
        `insert into workspace_settings (workspace_id, events_delivery_since)
        values ($1, '2026-01-02 03:04:05.123456+00')
        on conflict (workspace_id) do update set events_delivery_since = excluded.events_delivery_since`,
        [ws],
      );
      const results = await Promise.all(
        Array.from({ length: 4 }, () => ensureInstanceEventsDeliverySince(isolated.db)),
      );
      expect(new Set(results)).toEqual(new Set(['2026-01-02 03:04:05.123456+00']));
      expect(
        (await isolated.superuser.query('select * from ops.events_delivery_state')).rows,
      ).toHaveLength(1);
      for (const statement of [
        sql`insert into ops.events_delivery_state (singleton, available_since) values (true, now()) on conflict do nothing`,
        sql`update ops.events_delivery_state set available_since = now()`,
        sql`delete from ops.events_delivery_state`,
      ]) {
        await expect(isolated.db.sweeper((tx) => tx.execute(statement))).rejects.toMatchObject({
          cause: { code: '42501' },
        });
      }
      await expect(
        isolated.db.tenant(ws, (tx) => tx.execute(sql`select * from ops.events_delivery_state`)),
      ).rejects.toMatchObject({ cause: { code: '42501' } });
      const functions = await isolated.superuser.query(`select prosecdef from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'ops' and p.proname = 'initialise_events_delivery_state'`);
      expect(functions.rows).toEqual([{ prosecdef: false }]);
    } finally {
      await isolated.close();
    }
  });
  it('retains availability registered before the first workspace exists', async () => {
    const isolated = await freshDatabase();
    try {
      const client = { health: async () => ({ ok: true }) } as EventsClient;
      await prepareEventsDelivery(isolated.db, client);
      const registered = await ensureInstanceEventsDeliverySince(isolated.db);
      const ws = await seedWorkspace(isolated.system);
      const event = await isolated.db.tenant(ws, (tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'], profile: { name: 'First member' } },
        }),
      );
      await prepareEventsDelivery(isolated.db, client);
      expect(await ensureInstanceEventsDeliverySince(isolated.db)).toBe(registered);
      const { rows } = await isolated.superuser.query(
        `select e.unpublished_at,
        s.events_delivery_since = w.created_at as starts_at_creation
        from outbound_publications e join workspace_settings s using (workspace_id)
        join workspaces w on w.id = e.workspace_id where e.id = $1`,
        [event.id],
      );
      expect(rows).toEqual([{ unpublished_at: null, starts_at_creation: true }]);
    } finally {
      await isolated.close();
    }
  });
});
