import { parseApiKey, schema } from '@ocmgr/db';
import type { EventsClient, PublishInput } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity, seedWorkspace } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const published: PublishInput[] = [];
const client = {
  async publish(input: PublishInput) {
    published.push(input);
    return { destinationIds: input.destinationId ? [input.destinationId] : [], duplicate: false };
  },
  attempts: async () => ({ attempts: [] }),
} as unknown as EventsClient;

/**
 * The organisation half of the "send to" family over REST, and
 * the activity a member send can carry: admin-only, refused before anything is
 * sent, and the organisation's id or key in the path.
 */
describe.skipIf(databaseUrl() === null)('sending organisations and activities over REST', () => {
  let h: ApiHarness;
  let organisationId: string;
  let memberId: string;
  let activityId: string;
  beforeAll(async () => {
    h = await apiHarness({ eventsClient: () => client });
    const keyId = parseApiKey(h.adminToken)?.id as string;
    ({ organisationId, memberId, activityId } = await h.t.db.tenant(h.workspaceId, async (tx) => {
      for (const [id, eventName] of [
        ['sub_rest_org', 'organisation.sent'],
        ['sub_rest_member', 'member.sent'],
      ] as const)
        await tx.insert(schema.mcpSubscriptions).values({
          id,
          principal: `api:${keyId}`,
          eventName,
          arguments: {},
          callbackHash: 'test',
          expiresAt: new Date(Date.now() + 86_400_000),
        });
      const source = await seedConnection(tx, 'github');
      const person = await seedIdentity(tx, source, { externalId: 'rest-org-person' });
      const [event] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: source,
          externalId: 'rest-org-issue',
          identityId: person.id,
          type: 'issue_opened',
          occurredAt: new Date(),
          payload: { title: 'Help' },
        })
        .returning();
      const [org] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:rest.test', kind: 'email_domain', name: 'Rest', memberCount: 1 })
        .returning();
      if (!org || !event) throw new Error('seed failed');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: org.id, memberId: person.memberId });
      return { organisationId: org.id, memberId: person.memberId, activityId: event.id };
    }));
  });
  afterAll(async () => {
    await h?.close();
  });

  it('is admin-only: a read or write key is refused before anything is sent', async () => {
    const routes = [
      [
        `/v1/organisations/${organisationId}/send-card`,
        { connection_id: crypto.randomUUID(), channel_id: 'C1' },
      ],
      [`/v1/organisations/${organisationId}/send-agent`, { destination_id: 'cr_does_not_matter' }],
      [
        `/v1/members/${memberId}/send-agent`,
        { destination_id: 'cr_does_not_matter', activity_id: activityId },
      ],
    ] as const;
    for (const [path, body] of routes) {
      for (const token of [h.readToken, h.token]) {
        const response = await h.request(path, {
          method: 'POST',
          body: JSON.stringify(body),
          token,
        });
        expect(response.status).toBe(403);
      }
    }
    expect(published).toEqual([]);
  });

  it('sends an organisation by key to the caller’s own organisation.sent subscription', async () => {
    published.length = 0;
    const sent = await h.request('/v1/organisations/domain:rest.test/send-agent', {
      method: 'POST',
      body: JSON.stringify({ destination_id: 'sub_rest_org', note: 'brief me' }),
      token: h.adminToken,
    });
    expect(sent.status).toBe(200);
    const body = (await sent.json()) as { eventId: string; organisationId: string };
    expect(body).toMatchObject({ sent: true, organisationId });
    const event = published[0] as PublishInput;
    expect(event.topic).toBe('mcp.organisation.sent');
    expect(JSON.stringify(event)).not.toContain('brief me');
    const context = await h.request(`/v1/events/context/${encodeURIComponent(event.id)}`, {
      token: h.adminToken,
    });
    expect(await context.json()).toMatchObject({
      eventId: body.eventId,
      name: 'organisation.sent',
      untrusted_data: { organisation_id: organisationId, note: 'brief me' },
    });
    // Anybody but the subscription's owner or an admin gets nothing: a read
    // key and a read/write key are both other principals here.
    for (const token of [h.readToken, h.token]) {
      for (const id of [encodeURIComponent(event.id), body.eventId]) {
        const stranger = await h.request(`/v1/events/context/${id}`, { token });
        expect(stranger.status).toBe(404);
        expect(JSON.stringify(await stranger.json())).not.toContain('brief me');
      }
    }
    const again = await h.request(`/v1/organisations/${organisationId}/send-agent`, {
      method: 'POST',
      body: JSON.stringify({ destination_id: 'sub_rest_org' }),
      token: h.adminToken,
    });
    expect(again.status).toBe(429);
  });

  it('carries the activity id on a member send', async () => {
    published.length = 0;
    const sent = await h.request(`/v1/members/${memberId}/send-agent`, {
      method: 'POST',
      body: JSON.stringify({ destination_id: 'sub_rest_member', activity_id: activityId }),
      token: h.adminToken,
    });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ sent: true, activityId });
    expect(
      (published[0]?.data as { data: Record<string, unknown> } | undefined)?.data,
    ).toMatchObject({
      member_id: memberId,
      activity_id: activityId,
    });
  });

  it('answers 404 for an organisation in another workspace', async () => {
    const other = await seedWorkspace(h.t.system);
    const elsewhere = await h.t.db.tenant(other, async (tx) => {
      const [org] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:else.test', kind: 'email_domain', name: 'Else', memberCount: 1 })
        .returning();
      if (!org) throw new Error('seed failed');
      return org.id;
    });
    for (const path of [
      `/v1/organisations/${elsewhere}/send-agent`,
      `/v1/organisations/${elsewhere}/send-card`,
    ]) {
      const response = await h.request(path, {
        method: 'POST',
        body: JSON.stringify(
          path.endsWith('send-agent')
            ? { destination_id: 'sub_rest_org' }
            : { connection_id: crypto.randomUUID(), channel_id: 'C1' },
        ),
        token: h.adminToken,
      });
      expect(response.status).toBe(404);
    }
  });

  it('answers a card inside the organisation’s minute with 429, Retry-After and its own hint', async () => {
    // A claim another send holds: the card's minute is per organisation.
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.auditEvents).values({
        actorType: 'user',
        action: 'routing.organisation_card_claim',
        subjects: { organisationId, claimId: crypto.randomUUID() },
        after: { status: 'claimed' },
      }),
    );
    const response = await h.request(`/v1/organisations/${organisationId}/send-card`, {
      method: 'POST',
      body: JSON.stringify({ connection_id: crypto.randomUUID(), channel_id: 'C1' }),
      token: h.adminToken,
    });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    const body = (await response.json()) as { error: { message: string; hint: string } };
    expect(body.error.message).toMatch(/^A card about Rest was sent less than a minute ago/);
    expect(body.error.hint).toContain('one per organisation');
    expect(body.error.hint).not.toContain('per rule');
  });
});
