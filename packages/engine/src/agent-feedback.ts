/**
 * Feedback about Datum itself, sent by an agent or a person at a terminal.
 *
 * A message, a type and an impact, with optional task / expected / actual
 * detail. It is a channel from the community managers using Datum, through
 * their agents, to OCMGR, the team that builds it. The row stays in the
 * workspace that sent it, and an email goes to `OCMGR_FEEDBACK_EMAIL` when
 * that and `SMTP_URL` are set. Hosted instances set it to OCMGR. The caller
 * sends the email after this transaction commits, so a mail server never
 * holds a tenant transaction open.
 *
 * A self-hosted instance with no `OCMGR_FEEDBACK_EMAIL` stores feedback only:
 * nothing here phones home on its own.
 */
import type { Actor } from '@ocmgr/core';
import { maskEmail, maskEmailsIn, replaceEmailsIn } from '@ocmgr/core';
import { schema, type TenantTx, type Tx } from '@ocmgr/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DEFAULT_LIMIT, decodeCursor, encodeCursor, MAX_LIMIT } from './query-helpers.js';

export const FEEDBACK_TYPES = ['bug', 'friction', 'feature_request', 'docs', 'other'] as const;
export const FEEDBACK_IMPACTS = ['blocked', 'worked_around', 'minor', 'none'] as const;
export const FeedbackSurface = z.enum(['mcp', 'rest', 'cli', 'web']);
export type FeedbackSurface = z.infer<typeof FeedbackSurface>;

const MAX_FEEDBACK_MESSAGE = 4000;
const detail = (what: string) => z.string().trim().min(1).max(2000).describe(what);

export const SubmitFeedbackInput = z.strictObject({
  message: z
    .string()
    .trim()
    .min(1)
    .max(MAX_FEEDBACK_MESSAGE)
    .describe('What happened. Refer to members by id.'),
  type: z.enum(FEEDBACK_TYPES).describe('friction: it worked but was hard to find or use.'),
  impact: z
    .enum(FEEDBACK_IMPACTS)
    .describe('blocked: you could not finish. worked_around: you finished another way.'),
  task: detail('What you were trying to do.').optional(),
  expected: detail('What you expected.').optional(),
  actual: detail('What happened instead.').optional(),
  tools: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  agent: z
    .strictObject({
      name: z.string().trim().min(1).max(100).optional(),
      model: z.string().trim().min(1).max(100).optional(),
    })
    .optional(),
});
export type SubmitFeedbackInput = z.infer<typeof SubmitFeedbackInput>;

export const SubmitFeedbackOutput = z.object({
  submissionId: z.string().uuid(),
  receivedAt: z.string(),
  emailed: z.boolean().describe('True when the feedback was also emailed to OCMGR.'),
  hint: z.string(),
});
export type SubmitFeedbackOutput = z.infer<typeof SubmitFeedbackOutput>;

export const FeedbackRecord = z.object({
  id: z.string().uuid(),
  type: z.enum(FEEDBACK_TYPES),
  impact: z.enum(FEEDBACK_IMPACTS),
  message: z.string(),
  task: z.string().nullable(),
  expected: z.string().nullable(),
  actual: z.string().nullable(),
  tools: z.array(z.string()),
  agentName: z.string().nullable(),
  agentModel: z.string().nullable(),
  surface: FeedbackSurface,
  createdBy: z.object({ type: z.string(), id: z.string().nullable() }),
  clientId: z.string().nullable(),
  createdAt: z.string(),
});
export type FeedbackRecord = z.infer<typeof FeedbackRecord>;

export const ListFeedbackInput = z.strictObject({
  limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
  cursor: z.string().optional(),
});
export type ListFeedbackInput = z.infer<typeof ListFeedbackInput>;

export const ListFeedbackOutput = z.object({
  feedback: z.array(FeedbackRecord),
  nextCursor: z.string().nullable(),
});

const masked = (value: string | null | undefined) => (value == null ? null : maskEmailsIn(value));

/** PostgreSQL bounds the stored message in Unicode characters. A short mailbox
 * can grow when masked. If the normal rendering no longer fits, mask those
 * local parts within their original width and keep the rest of the report. */
function maskedMessage(message: string): string {
  const masked = maskEmailsIn(message);
  if ([...masked].length <= MAX_FEEDBACK_MESSAGE) return masked;
  return replaceEmailsIn(message, (email) => {
    const at = email.lastIndexOf('@');
    const width = [...email.slice(0, at)].length;
    return width < 4 ? '*'.repeat(width) + email.slice(at) : maskEmail(email);
  });
}

/** Insert one submission. Email addresses in the text are masked first. */
export async function submitFeedback(
  tx: TenantTx,
  input: SubmitFeedbackInput,
  context: { actor: Actor; surface: FeedbackSurface },
): Promise<FeedbackRecord> {
  const parsed = SubmitFeedbackInput.parse(input);
  const [row] = await tx
    .insert(schema.agentFeedback)
    .values({
      type: parsed.type,
      impact: parsed.impact,
      message: maskedMessage(parsed.message),
      task: masked(parsed.task),
      expected: masked(parsed.expected),
      actual: masked(parsed.actual),
      tools: (parsed.tools ?? []).map(maskEmailsIn),
      agentName: masked(parsed.agent?.name),
      agentModel: masked(parsed.agent?.model),
      surface: context.surface,
      createdByType: context.actor.type,
      createdById: context.actor.id ?? null,
      clientId: context.actor.clientId ?? null,
    })
    .returning();
  if (!row) throw new Error('agent_feedback insert returned no row');
  return view(row);
}

export const FEEDBACK_SWEEP_BATCH_SIZE = 1000;

/** One year, as the hosted privacy notice says. Called only through db.sweeper(); RLS repeats the cutoff. */
export async function sweepFeedback(tx: Tx): Promise<number> {
  const removed = await tx.execute(sql`
    delete from agent_feedback where id in (
      select id from agent_feedback where created_at < now() - interval '1 year'
      order by created_at, id limit ${FEEDBACK_SWEEP_BATCH_SIZE}
    ) returning id`);
  return removed.rows.length;
}

export async function listFeedback(
  tx: TenantTx,
  input: ListFeedbackInput,
  ownActor?: Actor,
): Promise<z.infer<typeof ListFeedbackOutput>> {
  const limit = input.limit ?? DEFAULT_LIMIT;
  const offset = decodeCursor(input.cursor);
  const t = schema.agentFeedback;
  const rows = await tx
    .select()
    .from(t)
    .where(
      ownActor
        ? and(
            eq(t.createdByType, ownActor.type),
            ownActor.id ? eq(t.createdById, ownActor.id) : sql`false`,
          )
        : undefined,
    )
    .orderBy(desc(t.createdAt), desc(t.id))
    .limit(limit + 1)
    .offset(offset);
  return {
    feedback: rows.slice(0, limit).map(view),
    nextCursor: rows.length > limit ? encodeCursor(offset + limit) : null,
  };
}

function view(row: typeof schema.agentFeedback.$inferSelect): FeedbackRecord {
  return {
    id: row.id,
    type: row.type as FeedbackRecord['type'],
    impact: row.impact as FeedbackRecord['impact'],
    // Insert-only rows can predate the current mailbox recognizer.
    message: maskedMessage(row.message),
    task: masked(row.task),
    expected: masked(row.expected),
    actual: masked(row.actual),
    tools: row.tools.map(maskEmailsIn),
    agentName: masked(row.agentName),
    agentModel: masked(row.agentModel),
    surface: row.surface as FeedbackSurface,
    createdBy: { type: row.createdByType, id: row.createdById },
    clientId: row.clientId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The signed-in person who sent a submission, so OCMGR can reply to them. */
export interface FeedbackSender {
  name: string | null;
  email: string;
}

/**
 * What the email to OCMGR carries. Plain text, no HTML. `sender` is the
 * signed-in person behind a `user` actor, looked up when the mail is sent and
 * never stored on the row; an API key or a terminal has nobody to name.
 */
export function feedbackEmailText(
  record: FeedbackRecord,
  context: { workspaceId: string; publicUrl: string; sender?: FeedbackSender | undefined },
): { subject: string; text: string } {
  const sender = context.sender;
  const firstLine = record.message.split('\n')[0] ?? '';
  const subject = `Datum feedback: ${record.type.replace('_', ' ')} (${record.impact.replace('_', ' ')}) ${
    firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine
  }`;
  const lines = [
    `Submission: ${record.id}`,
    `Instance: ${context.publicUrl}`,
    `Workspace: ${context.workspaceId}`,
    `Type: ${record.type}`,
    `Impact: ${record.impact}`,
    `Surface: ${record.surface}`,
    ...(sender
      ? [`From: ${sender.name ? `${oneLine(sender.name)} <${sender.email}>` : sender.email}`]
      : []),
    `Sent by: ${record.createdBy.type}${record.createdBy.id ? ` ${record.createdBy.id}` : ''}`,
    ...(record.clientId ? [`OAuth client: ${record.clientId}`] : []),
    ...(record.agentName || record.agentModel
      ? [`Agent: ${[record.agentName, record.agentModel].filter(Boolean).join(' / ')}`]
      : []),
    ...(record.tools.length ? [`Tools: ${record.tools.join(', ')}`] : []),
    '',
    'Message:',
    record.message,
    ...(record.task ? ['', 'Task:', record.task] : []),
    ...(record.expected ? ['', 'Expected:', record.expected] : []),
    ...(record.actual ? ['', 'Actual:', record.actual] : []),
    '',
    `Read all feedback with: ocmgr feedback list --workspace ${context.workspaceId}`,
  ];
  return { subject: subject.replace(/[\r\n]+/g, ' '), text: lines.join('\n') };
}

const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();
