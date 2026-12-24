/** Claude Code's routine fire adapter. OCMGR sends through its own durable delivery queue. */

import { memberLabel, memberRef, textPrefix } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, gt, gte, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { CATALOGUE } from './catalogue.js';
import {
  MCP_EVENT_CATALOGUE,
  mcpEventEnvelope,
  mcpEventMatches,
  mcpEventVolume,
} from './mcp-catalogue.js';
import { safeText } from './safe-text.js';

export const ROUTINE_TOPICS = CATALOGUE.filter((t) => !t.derived).map((t) => t.topic);
export const RoutineUrl = z
  .string()
  .max(500)
  .regex(
    /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9_-]+\/fire$(?![\s\S])/,
    'Paste the exact Fire URL from Claude, without query, fragment or extra path.',
  );
export const RoutineInstructions = z.string().max(4000);
export const RoutineToken = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[\x21-\x7e]+$(?![\s\S])/, 'Token must contain only visible ASCII characters.');
export const RoutineFilters = z
  .record(z.string(), z.record(z.string(), z.string()))
  .superRefine((filters, ctx) => {
    for (const [topic, args] of Object.entries(filters)) {
      const entry = MCP_EVENT_CATALOGUE.find((e) => e.name === topic);
      if (
        !entry ||
        entry.targeted ||
        Object.keys(args).some(
          (k) => k === 'skip_self' || k === 'once_per_member' || k === 'purpose',
        ) ||
        !entry.argumentsSchema.safeParse(args).success
      )
        ctx.addIssue({
          code: 'custom',
          path: [topic],
          message: `Unsupported filters for this event topic. Allowed keys: ${
            entry && !entry.targeted
              ? Object.keys(entry.argumentsSchema.shape)
                  .filter((key) => !['skip_self', 'once_per_member', 'purpose'].includes(key))
                  .join(', ') || '(none)'
              : '(none)'
          }.`,
        });
    }
  });
export const RoutineSelection = z.strictObject({
  topics: z.union([z.literal('*'), z.array(z.enum(ROUTINE_TOPICS as [string, ...string[]]))]),
  filters: RoutineFilters.optional(),
});
export const RoutineConfig = z.strictObject({
  url: RoutineUrl,
  instructions: RoutineInstructions.optional(),
});
export const RoutineCredentials = z.strictObject({ token: RoutineToken });
export const ROUTINE_TYPE = {
  type: 'claude_routine' as const,
  label: 'Claude routine',
  configFields: [
    // Claude's own name for it, and the docs'.
    { key: 'url', label: 'Fire URL', type: 'text' as const, required: true, sensitive: false },
    {
      key: 'instructions',
      label: 'Instructions',
      type: 'text' as const,
      required: false,
      sensitive: false,
    },
  ],
  credentialFields: [
    { key: 'token', label: 'Token', type: 'text' as const, required: true, sensitive: true },
  ],
};
export function routineHeaders(token: string) {
  return {
    Authorization: `Bearer ${RoutineToken.parse(token)}`,
    'anthropic-beta': 'experimental-cc-routine-2026-04-01',
    'anthropic-version': '2023-06-01',
  };
}
export const ROUTINE_CONTEXT_LINE =
  'Fetch details with Datum get_event_context. Pass data.event_id as event_id on any Datum write tool so retries do not repeat actions.';
const summaries: Record<string, string> = {
  'member.created': 'A member joined the community.',
  'member.updated': 'A member record changed.',
  'member.merged': 'Member records were merged.',
  'member.split': 'A member record was split.',
  'member.redacted': 'A member was erased. Remove any retained copies.',
  'member.tagged': 'A tag was added to a member.',
  'member.untagged': 'A tag was removed from a member.',
  'activity.created': 'New community activity was recorded.',
  'activity.tagged': 'A tag was added to an activity.',
  'identity.created': 'A community identity was added.',
  'segment.member_entered': 'A member entered a segment.',
  'segment.member_left': 'A member left a segment.',
  'organisation.created': 'An organisation appeared in the community.',
  'organisation.updated': 'An organisation changed.',
  'organisation.dissolved': 'An organisation left the community.',
  'organisation_set.entered': 'An organisation entered a saved set.',
  'organisation_set.left': 'An organisation left a saved set.',
  'review.item_created': 'An identity match needs review.',
  'review.item_decided': 'An identity match review was decided.',
  'import.completed': 'A community import completed.',
  'connection.unhealthy': 'A source connection needs attention.',
  'routing.delivered': 'A community notification was delivered.',
};
export function routineText(
  row: {
    id: string;
    topic: string;
    occurredAt: Date;
    occurredAtIso?: string;
    payload: Record<string, unknown>;
    redactedAt?: Date | null;
  },
  includePersonalData: boolean,
  instructions = '',
  memberName?: string,
  pseudonymous = false,
) {
  const profile = row.payload.profile as Record<string, unknown> | undefined;
  const candidate = memberName ?? profile?.name;
  const name =
    includePersonalData &&
    !row.redactedAt &&
    row.topic !== 'member.redacted' &&
    typeof candidate === 'string'
      ? textPrefix(safeText(candidate), 160)
      : undefined;
  return [
    instructions ? safeText(RoutineInstructions.parse(instructions)) : undefined,
    summaries[row.topic] ?? 'A community event occurred.',
    `Topic: ${row.topic}`,
    pseudonymous && typeof row.payload.member_id === 'string'
      ? `Who: ${memberLabel(row.payload.member_id)} (${memberRef(row.payload.member_id)})`
      : name
        ? `Who: ${name}`
        : undefined,
    `When: ${row.occurredAtIso ?? row.occurredAt.toISOString()}`,
    `data.event_id: ${row.id}`,
    ROUTINE_CONTEXT_LINE,
  ]
    .filter((v) => v !== undefined)
    .join('\n');
}
export const RoutineMemberNote = z.string().trim().max(500);
export const ROUTINE_MEMBER_CONTEXT_LINE =
  'Fetch the person with Datum get_member (member_id above; ask for fields only if you need them) and their recent activity with list_activity. This was sent by hand, not by an event: there is no event_id to pass on writes.';
/**
 * A sender's note as any agent receives it: no addresses, no control
 * characters, and never past 500 characters. Each address becomes a longer
 * placeholder, so the limit is applied again after the filter.
 */
export function safeAgentNote(note: string) {
  return textPrefix(safeText(RoutineMemberNote.parse(note)).trim(), 500);
}
/**
 * The text for one member sent to a routine by a person, not by an event.
 *
 * Same rules as {@link routineText}: the destination's own instructions first,
 * a name only when the workspace includes personal data in events, and the
 * sender's note through the same filter as a name — no addresses, no control
 * characters — because it is free text that leaves this instance.
 */
export function routineMemberText(
  memberId: string,
  includePersonalData: boolean,
  instructions = '',
  memberName?: string,
  note?: string,
  activity?: RoutineActivity,
  pseudonymous = false,
  scrub: (text: string) => string = (text) => text,
) {
  const name =
    includePersonalData && typeof memberName === 'string'
      ? textPrefix(safeText(memberName), 160)
      : undefined;
  const line =
    note === undefined
      ? ''
      : pseudonymous
        ? safeText(scrub(RoutineMemberNote.parse(note))).trim()
        : safeAgentNote(note);
  return [
    instructions ? safeText(RoutineInstructions.parse(instructions)) : undefined,
    activity
      ? 'A teammate sent you one community member and one of their activities to look at.'
      : 'A teammate sent you one community member to look at.',
    line ? `Their note: ${line}` : undefined,
    pseudonymous
      ? `Who: ${memberLabel(memberId)} (${memberRef(memberId)})`
      : name
        ? `Who: ${name}`
        : undefined,
    `member_id: ${memberId}`,
    ...(activity ? routineActivityLines(activity, scrub) : []),
    ROUTINE_MEMBER_CONTEXT_LINE,
  ]
    .filter((v) => v !== undefined)
    .join('\n');
}

export const ROUTINE_OUTCOME_CONTEXT_LINE =
  'Fetch the person with Datum get_member (member_id above; ask for fields only if you need them) and their recent activity with list_activity. An outcome started this, not an event: there is no event_id to pass on writes.';
/** The text for one member who qualified for an outcome that starts this workflow. */
export function routineOutcomeText(
  entry: { memberId: string; activityId?: string | null },
  includePersonalData: boolean,
  instructions = '',
  memberName?: string,
  pseudonymous = false,
) {
  const name =
    includePersonalData && typeof memberName === 'string'
      ? textPrefix(safeText(memberName), 160)
      : undefined;
  return [
    instructions ? safeText(RoutineInstructions.parse(instructions)) : undefined,
    'A community member qualified for an outcome that starts this workflow.',
    pseudonymous
      ? `Who: ${memberLabel(entry.memberId)} (${memberRef(entry.memberId)})`
      : name
        ? `Who: ${name}`
        : undefined,
    `member_id: ${entry.memberId}`,
    entry.activityId ? `activity_id: ${entry.activityId}` : undefined,
    ROUTINE_OUTCOME_CONTEXT_LINE,
  ]
    .filter((v) => v !== undefined)
    .join('\n');
}

/**
 * The activity a member send led with: its id, kind, title and link. Titles
 * and metadata only, never message text (ADR 0007) — the caller hands over
 * the title the card would show, not a payload. The title is a string a
 * stranger wrote, so it goes through the same filter as a name and the card's
 * 300-character clip; the link is kept only when it is plain http(s).
 */
export interface RoutineActivity {
  id: string;
  /** The connector's type word, e.g. `issue_opened`. */
  type: string;
  source?: string;
  title?: string;
  url?: string;
}
const ROUTINE_TITLE_MAX = 300;
function routineActivityLines(
  activity: RoutineActivity,
  scrub: (text: string) => string,
): string[] {
  const lines = [`activity_id: ${activity.id}`];
  const kind = [activity.source, activity.type]
    .filter((v): v is string => typeof v === 'string' && v !== '')
    .map((v) => textPrefix(safeText(v), 120))
    .join(' ');
  if (kind) lines.push(`Activity: ${kind}`);
  if (activity.title) {
    const title = safeText(scrub(activity.title)).trim();
    if (title)
      lines.push(
        `Title: ${title.length > ROUTINE_TITLE_MAX ? `${textPrefix(title, ROUTINE_TITLE_MAX - 1)}…` : title}`,
      );
  }
  const link = routineLink(activity.url);
  if (link) lines.push(`Link: ${link}`);
  return lines;
}
/** An http(s) link with no credentials in it and no room to break a line, or nothing. */
function routineLink(url: string | undefined) {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    const href = parsed.href;
    return href.length > 500 || /[\s@]/.test(href) ? undefined : href;
  } catch {
    return undefined;
  }
}

export const ROUTINE_ORGANISATION_CONTEXT_LINE =
  'Fetch the company with Datum get_organisation (organisation_id above; team: false leaves your own staff out) and its people’s recent activity with list_activity. This was sent by hand, not by an event: there is no event_id to pass on writes.';
/**
 * The text for one organisation sent to a routine by a person.
 *
 * An organisation's name is usually not personal data: it is derived from a
 * domain or a GitHub org (`OrganisationUpdated` says why). A one-person
 * organisation's can be, though: a vanity domain like `ada-lovelace.com` is
 * derived into "Ada Lovelace". So the caller decides `includeName`: always for
 * a company with more than one person in the community, and for a smaller one
 * only when the workspace includes personal data in events. Either way the
 * name and domain go through the same filter as a member's name, because a
 * GitHub org's display name is still a string somebody chose. The note follows
 * the member send's rules exactly.
 */
export function routineOrganisationText(
  organisation: { id: string; name: string; domain?: string | null },
  instructions = '',
  note?: string,
  includeName = true,
) {
  const line = note === undefined ? '' : safeAgentNote(note);
  const name = includeName ? textPrefix(safeText(organisation.name).trim(), 160) : '';
  const domain =
    includeName && organisation.domain ? textPrefix(safeText(organisation.domain).trim(), 160) : '';
  return [
    instructions ? safeText(RoutineInstructions.parse(instructions)) : undefined,
    'A teammate sent you one organisation in the community to look at.',
    line ? `Their note: ${line}` : undefined,
    name ? `Organisation: ${name}${domain && domain !== name ? ` (${domain})` : ''}` : undefined,
    `organisation_id: ${organisation.id}`,
    ROUTINE_ORGANISATION_CONTEXT_LINE,
  ]
    .filter((v) => v !== undefined)
    .join('\n');
}
/** Only this bounded public URL may escape the otherwise withheld receiver response. */
export function routineSessionUrl(response: unknown): string | undefined {
  try {
    const body = typeof response === 'string' ? JSON.parse(response) : response;
    const url = body?.claude_code_session_url;
    if (
      body?.claude_code_session_id !== undefined &&
      url !== `https://claude.ai/code/${body.claude_code_session_id}`
    )
      return undefined;
    return typeof url === 'string' &&
      /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9_-]{1,200}$(?![\s\S])/.test(url)
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}
/** Share MCP's normalization, membership lookup and evaluator; no second compiler. */
export async function routineMatches(
  tx: TenantTx,
  row: typeof schema.outboundEventRead.$inferSelect,
  filters: Record<string, string> = {},
) {
  if (row.redactedAt || !row.payload) return false;
  const envelope = await mcpEventEnvelope(
    tx,
    row,
    'https://ocmgr.invalid',
    '0',
    undefined,
    filters,
  );
  return mcpEventMatches(row.topic, filters, envelope.data);
}
export async function routineVolume(tx: TenantTx, raw: z.infer<typeof RoutineSelection>) {
  const input = RoutineSelection.parse(raw);
  const topics = input.topics === '*' ? ROUTINE_TOPICS : input.topics;
  let total = 0;
  let after: string | undefined;
  for (;;) {
    const rows = await tx
      .select()
      .from(schema.outboundEventRead)
      .where(
        and(
          gte(schema.outboundEventRead.occurredAt, new Date(Date.now() - 7 * 86400_000)),
          isNull(schema.outboundEventRead.redactedAt),
          inArray(schema.outboundEventRead.topic, topics),
          after ? gt(schema.outboundEventRead.id, after) : undefined,
        ),
      )
      .orderBy(schema.outboundEventRead.id)
      .limit(500);
    for (const row of rows) if (await routineMatches(tx, row, input.filters?.[row.topic])) total++;
    if (rows.length < 500) break;
    const last = rows.at(-1);
    if (!last) break;
    after = last.id;
  }
  return mcpEventVolume('routine', { routine: total });
}
