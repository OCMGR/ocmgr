import { schema } from '@ocmgr/db';
import { and, inArray, sql } from 'drizzle-orm';
import type { OperationsAccess } from './operations-access.js';

const actions = schema.communityActions,
  subjects = schema.communityActionSubjects,
  evidence = schema.communityActionEvidence;
export function visibleAction(a: OperationsAccess) {
  return and(
    sql`(${subjects.memberId} is not null or (${actions.principal}='workspace' and ${actions.kind}='slack_workflow' and ${subjects.role}='execution'))`,
    // A journey run found by a walk that is still going has no final start date.
    sql`(${actions.kind}<>'tightknit_journey' or ${actions.progressedAt} is not null)`,
    a.owner || a.operator
      ? undefined
      : sql`(${actions.principal}='workspace' or (${actions.principal}=${a.principal} and (${a.human} or ${actions.clientId}=${a.client})
      and (${actions.runId} is null or exists(
        select 1 from mcp_subscriptions s
        where s.id=${actions.sourceSubscriptionId} and s.principal=${a.principal} and (${a.human} or coalesce(s.client_id,'')=${a.client}) and s.expires_at>now() and mcp_subscription_authorized(s.id)))))`,
  );
}

const contactKinds = ['invitation', 'thanks', 'welcome', 'resource', 'contact'];
const contactStates = ['attempted', 'succeeded', 'unknown'];

/**
 * Only history reads may show outreach without disclosing its reporter. A
 * filter on the reporter must not reveal one. A filter that no shared row can
 * pass keeps the strict rule too, which can use the reporter's index.
 * `from` finds the last row of the previous page. A reporter can change a
 * shared row to failed between two pages, and that must not end the list. The
 * evidence keeps every reported state, so a row that was never shared stays
 * indistinguishable from an unknown ID. A queued CRM send is not contact: its
 * evidence says attempted while the action is still only approved.
 */
export function actionHistoryAccess(
  a: OperationsAccess,
  q: { actor?: string | undefined; kind?: string | undefined; state?: string | undefined } = {},
) {
  const strict = visibleAction(a);
  if (
    a.owner ||
    a.operator ||
    a.demo ||
    a.demoVisitor ||
    q.actor ||
    (q.kind && !contactKinds.includes(q.kind)) ||
    (q.state && !contactStates.includes(q.state))
  )
    return { where: strict, from: strict, limited: sql<boolean>`false` };
  const shared = sql`${subjects.memberId} is not null and ${actions.principal}<>'workspace' and ${inArray(actions.kind, contactKinds)}`;
  return {
    where: sql`(${strict} or (${shared} and ${inArray(actions.state, contactStates)}))`,
    from: sql`(${strict} or (${shared} and (${inArray(actions.state, contactStates)} or exists(
      select 1 from ${evidence} where ${evidence.actionId}=${actions.id} and ${evidence.source}<>'crm_queue' and ${inArray(evidence.state, contactStates)}))))`,
    limited: sql<boolean>`not coalesce(${strict}, false)`,
  };
}
