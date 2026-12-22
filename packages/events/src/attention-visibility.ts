import { type SQL, sql } from 'drizzle-orm';

// Shared by Needs attention reads and notifications (@ocmgr/engine) and the
// Outbox list, so an agent loses sight of its workflow and gateway_call items
// everywhere at once when its subscription or grant ends.
//
// Dispatch expiry leaves occurrences intact. Erasure can remove an entire
// episode and close the item while retaining earlier episodes (0375). Don't
// authorise a read or notification for that empty episode from the binding.
export function visibleWorkflowItem(i: SQL) {
  return sql`((${i}.closed_at is null or exists(
 select 1 from issue_occurrences o where o.item_id=${i}.id and o.episode=${i}.episode))
 and exists(select 1 from mcp_subscriptions s where s.id=${i}.subscription_id
 and s.principal=${i}.principal and coalesce(s.client_id,'')=${i}.client_id
 and s.expires_at>now() and mcp_subscription_authorized(s.id)))`;
}
