import {
  type FeedbackRecord,
  type FeedbackSender,
  feedbackEmailText,
  ListFeedbackInput,
  ListFeedbackOutput,
  listFeedback,
  SubmitFeedbackInput,
  SubmitFeedbackOutput,
  submitFeedback,
} from '@ocmgr/engine';
import type { ToolContext } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ } from './shared.js';

/** The one mailer call the notifier needs; `@ocmgr/auth`'s `Mailer` satisfies it. */
export interface FeedbackMailer {
  sendAgentFeedback(input: {
    to: string;
    subject: string;
    text: string;
    submissionId: string;
    replyTo?: string | undefined;
  }): Promise<{ emailed: boolean }>;
}

interface FeedbackNotifyOptions {
  to: string | undefined;
  publicUrl: string;
  /**
   * The signed-in person behind a `user` actor in the submitting workspace.
   * Their name and address go in the email, and the address is its Reply-To,
   * so OCMGR can answer them. Absent at a terminal, which has nobody signed in.
   */
  sender?:
    | ((userId: string, workspaceId: string) => Promise<FeedbackSender | undefined>)
    | undefined;
}

/**
 * Feedback email attempts per sender (workspace and actor) and workspace, per process. Read scope is
 * enough to submit feedback, and on a live demo anybody who can receive a
 * sign-in link has read scope, so the email is bounded here: past it the
 * submission is still stored and listed, only not emailed. The workspace cap
 * also bounds visitors creating new demo accounts. Restarts reset both caps;
 * replicas have independent budgets.
 */
const intervalMs = 60 * 60 * 1000;
export const FEEDBACK_EMAILS_PER_SENDER = { limit: 10, intervalMs } as const;
export const FEEDBACK_EMAILS_PER_WORKSPACE = { limit: 100, intervalMs } as const;

/** Module state, because a notifier is built per request. Fixed windows per key. */
const feedbackEmailWindows = new Map<string, { start: number; count: number }>();

function takeFeedbackEmail(
  workspaceId: string,
  actor: FeedbackRecord['createdBy'],
  now = performance.now(),
): boolean {
  const budgets = [
    { key: JSON.stringify([workspaceId]), ...FEEDBACK_EMAILS_PER_WORKSPACE },
    {
      key: JSON.stringify([workspaceId, actor.type, actor.id ?? null]),
      ...FEEDBACK_EMAILS_PER_SENDER,
    },
  ];
  // Equal-duration windows start in insertion order. Existing entries keep their
  // position as their counts change, so cleanup stops at the first live entry.
  for (const [key, window] of feedbackEmailWindows) {
    if (now - window.start < intervalMs) break;
    feedbackEmailWindows.delete(key);
  }
  const windows = budgets.map(({ key, limit }) => ({
    key,
    limit,
    window: feedbackEmailWindows.get(key) ?? { start: now, count: 0 },
  }));
  if (windows.some(({ window, limit }) => window.count >= limit)) return false;
  // Still full of live windows: fail closed for newcomers rather than grow.
  const missing = windows.filter(({ key }) => !feedbackEmailWindows.has(key)).length;
  if (feedbackEmailWindows.size + missing > 10_000) return false;
  // Check both before spending either. Reserve synchronously before any await,
  // including sender lookup; failed mail attempts also consume the budgets.
  for (const { key, window } of windows) {
    window.count += 1;
    feedbackEmailWindows.set(key, window);
  }
  return true;
}

/**
 * The binding's `feedbackNotify`: email `to` (`OCMGR_FEEDBACK_EMAIL`, which
 * hosted instances set to OCMGR) about each submission. Undefined, and so store-only,
 * when either the address or the mailer is missing.
 */
export function feedbackNotifier(
  mailer: FeedbackMailer | undefined,
  options: FeedbackNotifyOptions,
): ToolContext['feedbackNotify'] {
  const to = options.to?.trim();
  if (!mailer || !to) return undefined;
  return async (record: FeedbackRecord, workspaceId: string) => {
    try {
      if (!takeFeedbackEmail(workspaceId, record.createdBy)) return false;
      const userId = record.createdBy.type === 'user' ? record.createdBy.id : null;
      // A lookup that fails still sends the feedback, just without a reply address.
      const sender =
        userId && options.sender
          ? await options.sender(userId, workspaceId).catch(() => undefined)
          : undefined;
      const { subject, text } = feedbackEmailText(record, {
        workspaceId,
        publicUrl: options.publicUrl,
        sender,
      });
      return (
        await mailer.sendAgentFeedback({
          to,
          subject,
          text,
          submissionId: record.id,
          replyTo: sender?.email,
        })
      ).emailed;
    } catch {
      return false;
    }
  };
}

/** `feedbackNotifier` as a spreadable `directContext` option. */
export function feedbackNotifyOption(
  mailer: FeedbackMailer | undefined,
  options: FeedbackNotifyOptions,
): { feedbackNotify?: NonNullable<ToolContext['feedbackNotify']> } {
  const notify = feedbackNotifier(mailer, options);
  return notify ? { feedbackNotify: notify } : {};
}

export const submit_feedback = defineTool({
  name: 'submit_feedback',
  privacy: TOOL_PRIVACY.submit_feedback,
  title: 'Send feedback about Datum',
  description:
    "Send feedback about Datum to OCMGR, the team that builds it: a bug, a hard-to-use or missing tool, or unclear docs. Use it when a call fails or surprises you, you need a workaround, or the user asks. Give the task, expected and actual results. Refer to members by id, never by name or email. Any access level can send it. OCMGR gets the user's name and email to reply. Tell the user the submissionId.",
  input: SubmitFeedbackInput,
  output: SubmitFeedbackOutput,
  annotations: {
    title: 'Send feedback about Datum',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  write: false,
  cli: 'ocmgr feedback send',
  route: 'POST /v1/feedback',
  handler: async (ctx, input) => {
    const record = await ctx.run((tx) =>
      submitFeedback(tx, input, {
        actor: ctx.actor,
        surface: ctx.surface ?? 'mcp',
      }),
    );
    // After the commit: a mail server must never hold a tenant transaction open.
    const emailed = ctx.feedbackNotify
      ? await ctx.feedbackNotify(record, ctx.workspaceId).catch(() => false)
      : false;
    return {
      submissionId: record.id,
      receivedAt: record.createdAt,
      emailed,
      hint: emailed
        ? `Feedback ${record.id} was sent to OCMGR. Tell the user you sent it and give them this id.`
        : `Feedback ${record.id} was stored in this workspace but was not emailed to OCMGR. Email may be unconfigured, temporarily capped or unavailable. Tell the user and give them this id.`,
    };
  },
});

export const list_feedback = defineTool({
  name: 'list_feedback',
  privacy: TOOL_PRIVACY.list_feedback,
  title: 'List feedback about Datum',
  description:
    'Feedback about Datum sent from this workspace with submit_feedback, newest first. Viewers see only their own submissions. Email addresses in the text were masked when it was stored.',
  input: ListFeedbackInput,
  output: ListFeedbackOutput,
  annotations: READ('List feedback about Datum'),
  write: false,
  cli: 'ocmgr feedback list',
  route: 'GET /v1/feedback',
  handler: async (ctx, input) => {
    const ownActor = await ctx.workspaceAccess?.historyActor?.();
    return ctx.run((tx) => listFeedback(tx, input, ownActor));
  },
});
