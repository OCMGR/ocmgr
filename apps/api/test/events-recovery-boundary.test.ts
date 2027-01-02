import { randomUUID } from 'node:crypto';
import {
  type EventsClient,
  eventsDeliverySince,
  listEvents,
  recordEvent,
  recordEventsDeliverySince,
} from '@ocmgr/events';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { describe, expect, it, vi } from 'vitest';
import { seedWorkspace } from '../../../packages/db/test/harness.js';
import { apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('explicit delivery recovery boundary', () => {
  it.each(['REST', 'MCP'] as const)(
    '%s keeps events recorded by a later workspace before its first recovery',
    async (surface) => {
      const health = vi.fn(async () => ({ ok: true }));
      const publish = vi.fn(async () => {});
      const client = { health, publish } as unknown as EventsClient;
      const h = await apiHarness({ eventsClient: () => client });
      try {
        const earlier = await seedWorkspace(h.t.system);
        const available = new Date('2020-01-01T00:00:00Z');
        await h.t.superuser.query('update workspaces set created_at = $2 where id = $1', [
          earlier,
          available,
        ]);
        await h.t.db.tenant(earlier, (tx) => recordEventsDeliverySince(tx, available));
        const event = await h.t.db.tenant(h.workspaceId, (tx) =>
          recordEvent(tx, {
            topic: 'member.created',
            occurredAt: new Date('2019-01-01T00:00:00Z'),
            data: { member_id: randomUUID(), sources: ['github'], profile: { name: 'Ada' } },
          }),
        );
        const recover = async (dry_run: boolean, named = true) => {
          const input = named ? { event_id: event.id, dry_run } : { dry_run };
          if (surface === 'REST') {
            return h.json('/v1/events/publish', {
              method: 'POST',
              token: h.adminToken,
              body: JSON.stringify(input),
            });
          }
          return TOOLS_BY_NAME.get('publish_events')?.handler(
            directContext({
              db: h.t.db,
              workspaceId: h.workspaceId,
              writeEnabled: true,
              adminEnabled: true,
              eventsClient: () => client,
            }),
            input,
          );
        };
        expect(await recover(true)).toMatchObject({ matched: 1, published: 0, dryRun: true });
        expect(await recover(true, false)).toMatchObject({
          matched: 1,
          matchedTotal: 1,
          dryRun: true,
        });
        expect(health).not.toHaveBeenCalled();
        expect(await h.t.db.tenant(h.workspaceId, eventsDeliverySince)).toBeNull();
        expect(await recover(false)).toMatchObject({ matched: 1, published: 1, unpublished: 0 });
        const calls = publish.mock.calls.length;
        expect(await recover(true)).toMatchObject({
          matched: 1,
          published: 0,
          alreadyPublished: 1,
          dryRun: true,
        });
        expect(publish.mock.calls.length).toBe(calls);
        const { rows } = await h.t.superuser.query<{ created_at: Date }>(
          'select created_at from workspaces where id = $1',
          [h.workspaceId],
        );
        expect(await h.t.db.tenant(h.workspaceId, eventsDeliverySince)).toEqual(
          rows[0]?.created_at,
        );
        expect(
          (await h.t.db.tenant(h.workspaceId, (tx) => listEvents(tx, { status: 'unpublished' })))
            .events,
        ).toEqual([]);
        expect(await h.t.db.tenant(earlier, eventsDeliverySince)).toEqual(available);
      } finally {
        await h.close();
      }
    },
  );
});
