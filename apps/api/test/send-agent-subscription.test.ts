import { parseApiKey, schema } from '@ocmgr/db';
import type { EventsClient, PublishInput } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const published: PublishInput[] = [];
const client = {
  async publish(input: PublishInput) {
    published.push(input);
    return { destinationIds: input.destinationId ? [input.destinationId] : [], duplicate: false };
  },
  attempts: async () => ({ attempts: [] }),
} as unknown as EventsClient;

describe.skipIf(databaseUrl() === null)(
  'sending a member to an agent subscription over REST',
  () => {
    let h: ApiHarness;
    let memberId: string;
    beforeAll(async () => {
      h = await apiHarness({ eventsClient: () => client });
      // The admin key's own member.sent subscription: `api:<key id>` owns it.
      const keyId = parseApiKey(h.adminToken)?.id as string;
      memberId = await h.t.db.tenant(h.workspaceId, async (tx) => {
        await tx.insert(schema.mcpSubscriptions).values({
          id: 'sub_rest_admin',
          principal: `api:${keyId}`,
          eventName: 'member.sent',
          arguments: {},
          callbackHash: 'test',
          expiresAt: new Date(Date.now() + 86_400_000),
        });
        const source = await seedConnection(tx, 'github');
        return (await seedIdentity(tx, source, { externalId: 'rest-sub' })).memberId;
      });
    });
    afterAll(async () => {
      await h?.close();
    });

    it('sends once, then answers 429 with Retry-After inside the minute', async () => {
      const send = () =>
        h.request(`/v1/members/${memberId}/send-agent`, {
          method: 'POST',
          body: JSON.stringify({ destination_id: 'sub_rest_admin', note: 'look at this' }),
          token: h.adminToken,
        });
      const first = await send();
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({ sent: true, destinationId: 'sub_rest_admin' });
      expect(published).toHaveLength(1);
      const second = await send();
      expect(second.status).toBe(429);
      expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(published).toHaveLength(1);
    });

    it('gives the note to the subscription’s owner through get_event_context, and nobody else', async () => {
      const other = await h.t.db.tenant(h.workspaceId, async (tx) => {
        const source = await seedConnection(tx, 'github');
        return (await seedIdentity(tx, source, { externalId: 'rest-sub-note' })).memberId;
      });
      published.length = 0;
      const sent = await h.request(`/v1/members/${other}/send-agent`, {
        method: 'POST',
        body: JSON.stringify({ destination_id: 'sub_rest_admin', note: 'draft a welcome' }),
        token: h.adminToken,
      });
      const { eventId } = (await sent.json()) as { eventId: string };
      // The published event points; it does not carry the note.
      const event = published[0] as PublishInput;
      expect(JSON.stringify(event)).not.toContain('draft a welcome');
      expect((event.data as { data: { has_note: boolean } }).data.has_note).toBe(true);
      // Agents read it by the MCP event id they were delivered.
      const owner = await h.request(`/v1/events/context/${encodeURIComponent(event.id)}`, {
        token: h.adminToken,
      });
      expect(owner.status).toBe(200);
      expect(await owner.json()).toMatchObject({
        eventId,
        name: 'member.sent',
        untrusted_data: { member_id: other, note: 'draft a welcome' },
      });
      const stranger = await h.request(`/v1/events/context/${eventId}`, { token: h.readToken });
      expect(stranger.status).toBe(404);
    });

    it('lists it as the caller’s own, live subscription', async () => {
      const listed = await h.request('/v1/events/subscriptions', { token: h.adminToken });
      const body = (await listed.json()) as {
        subscriptions: { id: string; mine: boolean; active: boolean }[];
      };
      expect(body.subscriptions.find((s) => s.id === 'sub_rest_admin')).toMatchObject({
        mine: true,
        active: true,
      });
    });
  },
);
