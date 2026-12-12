import type { EventsClient } from '@ocmgr/events';
import { directContext, ListEventsOutput, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { describe, expect, it, vi } from 'vitest';
import { insertPublicationFixtures } from '../../../packages/events/test/publication-fixture.js';
import { apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('event backlog read', () => {
  it.each([false, true])(
    'REST and MCP expose opt-in workspace counts with read scope (configured: %s)',
    async (configured) => {
      const health = vi.fn();
      const client = configured ? ({ health } as unknown as EventsClient) : null;
      const h = await apiHarness({ eventsClient: () => client });
      try {
        await h.t.db.tenant(h.workspaceId, (tx) =>
          insertPublicationFixtures(tx, [
            { topic: 'member.created', payload: {} },
            { topic: 'member.updated', payload: {}, unpublishedAt: new Date() },
          ]),
        );
        const plain = await h.json('/v1/events', { token: h.readToken });
        expect(plain).not.toHaveProperty('summary');
        const response = await h.request('/v1/events?summary=true&topic=member.updated&limit=1', {
          token: h.readToken,
        });
        expect(response.status).toBe(200);
        const body = ListEventsOutput.parse(await response.json());
        expect(body.events).toHaveLength(1);
        expect(body.summary).toEqual({
          configured,
          pending: 1,
          failedRetrying: 0,
          stopped: 0,
          unpublished: 1,
          oldestPendingSeconds: expect.any(Number),
        });
        const mcp = await TOOL_DEFINITIONS.list_events.handler(
          directContext({
            db: h.t.db,
            workspaceId: h.workspaceId,
            eventsClient: () => client,
          }),
          { summary: true, topic: 'member.updated', limit: 1 },
        );
        expect(mcp.summary).toEqual({ ...body.summary, oldestPendingSeconds: expect.any(Number) });
        expect(health).not.toHaveBeenCalled();
        expect(await h.json('/v1/events?summary=false', { token: h.readToken })).not.toHaveProperty(
          'summary',
        );
      } finally {
        await h.close();
      }
    },
  );
});
