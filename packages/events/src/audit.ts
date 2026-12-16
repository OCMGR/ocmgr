import type { Actor } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import type { EventsClient } from './outpost.js';
import type { TenantRunner } from './publish.js';

/**
 * One audit row after each successful external mutation. Only identifiers and
 * a fixed action name cross this boundary: never input config, credentials,
 * response bodies, signing secrets or a signed portal URL. Network calls do
 * not hold a tenant transaction. An audit failure is surfaced to the caller;
 * the external service and this database cannot share an atomic commit.
 */
export function auditedEventsClient(
  client: EventsClient,
  run: TenantRunner,
  actor: Actor,
): EventsClient {
  async function record(action: string, subjects: { destinationId?: string; eventId?: string }) {
    await run(async (tx) => {
      await tx.insert(schema.auditEvents).values({
        actorType: actor.type,
        actorId: actor.id ?? null,
        action,
        subjects,
      });
    });
  }
  return {
    ...client,
    async createDestination(ws, input) {
      const result = await client.createDestination(ws, input);
      await record('destination.created', { destinationId: result.destination.id });
      return result;
    },
    async updateDestination(ws, id, patch) {
      const result = await client.updateDestination(ws, id, patch);
      await record('destination.updated', { destinationId: id });
      return result;
    },
    async deleteDestination(ws, id) {
      if ((await client.destination(ws, id)).archivedAt) return { success: true };
      const result = await client.deleteDestination(ws, id);
      await record('destination.archived', { destinationId: id });
      return result;
    },
    async setDestinationEnabled(ws, id, enabled) {
      if (!enabled) {
        const current = await client.destination(ws, id, { stateOnly: true });
        if (current.archivedAt) return current;
      }
      const result = await client.setDestinationEnabled(ws, id, enabled);
      await record(enabled ? 'destination.enabled' : 'destination.disabled', { destinationId: id });
      return result;
    },
    async rotateWebhookSecret(ws, id) {
      const result = await client.rotateWebhookSecret(ws, id);
      await record('destination.secret_rotated', { destinationId: id });
      return result;
    },
    async retry(ws, eventId, destinationId, beforeRetry) {
      const result = await client.retry(ws, eventId, destinationId, beforeRetry);
      await record('destination.delivery_retried', { destinationId, eventId });
      return result;
    },
    async portalUrl(ws, theme) {
      const result = await client.portalUrl(ws, theme);
      await record('destination.portal_created', {});
      return result;
    },
  };
}
