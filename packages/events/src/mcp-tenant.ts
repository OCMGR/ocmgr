import { createHash } from 'node:crypto';
import type { AttemptView } from './destinations.js';
import type { EventsClient } from './outpost.js';

/** A principal can belong to several workspaces; neither boundary may be omitted. */
export function mcpTenantId(workspaceId: string, principal: string) {
  return `mcp_${createHash('sha256').update(`${workspaceId.toLowerCase()}\0${principal}`).digest('hex')}`;
}

/** Outpost deduplicates by tenant and event ID, even across targeted destinations. */
export function mcpLiveEventId(
  workspaceId: string,
  eventId: string,
  tenant: string,
  destination: string,
) {
  return `mcp.${workspaceId}.${eventId}.${tenant}.${destination}`;
}

/** Page once per tenant (or destination), never once per event/subscription. */
/** Returns all statuses so replay can reuse the same batch for retry decisions. */
export async function mcpAcknowledgements(
  client: EventsClient,
  tenant: string,
  destinationId?: string,
  since?: Date,
) {
  const attempts: AttemptView[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.attempts(tenant, {
      pageLimit: 1000,
      ...(since ? { since } : {}),
      ...(destinationId ? { destinationId } : {}),
      ...(cursor ? { cursor } : {}),
    });
    attempts.push(...page.attempts);
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('MCP acknowledgement pagination repeated');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return attempts;
}
