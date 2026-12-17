/** The one routing test-send use case, independent of terminal or tool transport. */
import { type Actor, type Connector, MessageDeliveryError } from '@ocmgr/core';
import { RequestRefusedError } from './errors.js';
import { idempotentPost } from './idempotency.js';
import { resolveConnectionCredentials } from './oauth.js';
import { previewTransaction } from './preview.js';
import { assertDmDestinationIsTeam, connectionForRouting } from './routing/destinations.js';
import { getRoutingRule } from './routing/rules.js';
import type { RoutingRuleView } from './routing/shared.js';
import type { TenantRunner } from './routing/slack.js';
import {
  claimRoutingTest,
  claimUserTest,
  type SendRoutingTestOptions,
  type SendRoutingTestResult,
  sendRoutingTest,
  sendUserTest,
  testMessage,
} from './routing/test-send.js';

type Connection = NonNullable<Awaited<ReturnType<typeof connectionForRouting>>>;
export type RoutingTestRequest = { rule: string } | { connectionId: string; userId: string };
export type RoutingTestPlan = (
  | { kind: 'rule'; rule: RoutingRuleView }
  | { kind: 'user'; connectionId: string; userId: string }
) & { claimed: boolean };

/**
 * Read the destination, without credentials or network I/O. `claim` keeps the
 * tools' read and claim in one transaction; the terminal claims separately in
 * execute, after inspecting the plan.
 */
export async function prepareRoutingTest(
  run: TenantRunner,
  request: RoutingTestRequest,
  options: { claim?: boolean } = {},
): Promise<RoutingTestPlan> {
  const claimed = options.claim === true;
  // No rule: the "can this instance reach me in Slack?" question, asked before
  // any rule exists. The cooldown is per (connection, person), which is the
  // granularity that protects somebody's direct messages.
  if ('connectionId' in request) {
    // Unclaimed, the team gate is still asked: `claimUserTest` applies it first
    // thing, and a dry run that said yes to somebody the real send refuses
    // would be a preview of a message that can never be sent.
    await run((tx) =>
      claimed
        ? claimUserTest(tx, request.connectionId, request.userId)
        : assertDmDestinationIsTeam(tx, request.connectionId, request.userId),
    );
    return { kind: 'user', ...request, claimed };
  }
  const rule = await run(async (tx) => {
    const found = await getRoutingRule(tx, request.rule);
    if (found.deletedAt !== undefined)
      throw new RequestRefusedError('CONFLICT', 'This routing rule is archived.');
    // The cooldown is taken before anything reaches Slack, so a refused caller
    // has cost the conversation nothing. It is per rule, not per key: the
    // thing being protected is somebody's channel.
    if (claimed) await claimRoutingTest(tx, found.id);
    return found;
  });
  return { kind: 'rule', rule, claimed };
}

export interface RoutingTestRuntime {
  dryRun?: boolean;
  idempotency_key?: string;
  event_id?: string;
  actor: Actor;
  connectorFor(row: Pick<Connection, 'kind' | 'config'>): Connector | undefined;
  posterFor(
    row: Connection,
    credentials: Record<string, string>,
  ):
    | ReturnType<SendRoutingTestOptions['posterFor']>
    | Awaited<ReturnType<SendRoutingTestOptions['posterFor']>>;
}

/** Reserve before reading mutable routing state, so completed retries survive rule edits. */
export async function runRoutingTest(
  run: TenantRunner,
  request: RoutingTestRequest,
  runtime: RoutingTestRuntime,
): Promise<SendRoutingTestResult> {
  const input =
    'rule' in request
      ? { rule: request.rule.trim() }
      : { connectionId: request.connectionId, userId: request.userId.trim() };
  if (runtime.dryRun) {
    const plan = await prepareRoutingTest(run, input);
    await previewTransaction(run, (tx) =>
      plan.kind === 'rule'
        ? claimRoutingTest(tx, plan.rule.id)
        : claimUserTest(tx, plan.connectionId, plan.userId),
    );
    const connectionId =
      plan.kind === 'rule' ? plan.rule.destination.connectionId : plan.connectionId;
    const row = await run((tx) => connectionForRouting(tx, connectionId));
    const destination =
      row === undefined
        ? { skip: `connection ${connectionId} is not in this workspace` }
        : await runtime.posterFor(
            row,
            await resolveConnectionCredentials(run, row, runtime.connectorFor, { dryRun: true }),
          );
    return {
      ...(plan.kind === 'rule'
        ? { ruleId: plan.rule.id, channelId: plan.rule.destination.channelId ?? '' }
        : { userId: plan.userId, channelId: '' }),
      sent: false,
      dryRun: true,
      wouldSend: !('skip' in destination),
      ...('skip' in destination ? { reason: destination.skip } : {}),
      preview: testMessage({
        now: new Date(),
        source:
          plan.kind === 'rule'
            ? (plan.rule.source ?? (plan.rule.segment ? 'segment' : 'member'))
            : 'github',
        ...(plan.kind === 'rule' && plan.rule.eventTypes[0]
          ? { eventType: plan.rule.eventTypes[0] }
          : {}),
        ...(plan.kind === 'rule' && plan.rule.filter.needs_reply
          ? { replyHours: plan.rule.filter.needs_reply.after_hours }
          : {}),
        title: 'Routing preview',
        ...(plan.kind === 'rule' && plan.rule.template ? { template: plan.rule.template } : {}),
      }),
    };
  }
  let retryable = false;
  return idempotentPost(
    run,
    {
      tool: 'send_routing_test',
      key: runtime.idempotency_key,
      eventId: runtime.event_id,
      actor: runtime.actor,
      input,
    },
    async () =>
      executeRoutingTest(run, await prepareRoutingTest(run, input), runtime, (error) => {
        retryable = !(error instanceof MessageDeliveryError) || error.retryable;
      }),
    { outcome: (result) => (!result.sent && retryable ? 'retry' : 'complete') },
  );
}
export async function executeRoutingTest(
  run: TenantRunner,
  plan: RoutingTestPlan,
  runtime: RoutingTestRuntime,
  onFailure?: (error: unknown) => void,
): Promise<SendRoutingTestResult> {
  if (!plan.claimed) {
    await run((tx) =>
      plan.kind === 'rule'
        ? claimRoutingTest(tx, plan.rule.id)
        : claimUserTest(tx, plan.connectionId, plan.userId),
    );
  }
  // Read the credential in short tenant transactions, close them, then talk
  // to Slack. A transaction held across a vendor call is the mistake deliver
  // is built to avoid, and a test message is not exempt from it.
  const wire: SendRoutingTestOptions = {
    run,
    onFailure,
    // A DM with no rule behind it is attributed to whoever asked, not "ocmgr".
    actor: runtime.actor,
    posterFor: async (connectionId) => {
      const row = await run((tx) => connectionForRouting(tx, connectionId));
      return row === undefined
        ? { skip: `connection ${connectionId} is not in this workspace` }
        : runtime.posterFor(
            row,
            await resolveConnectionCredentials(run, row, runtime.connectorFor),
          );
    },
  };
  return plan.kind === 'rule'
    ? sendRoutingTest(plan.rule, wire)
    : sendUserTest({ connectionId: plan.connectionId, userId: plan.userId }, wire);
}
