import type {
  ActivityEvent,
  ConnectorContext,
  IdentityFragment,
  LabelAssertion,
} from '@ocmgr/core';
import { parseUrl, preciseIsoTimestamp, profileRefFromUrl, ssoReference } from '@ocmgr/core';
import { z } from 'zod';
import type { BevyConfig } from './config.js';

type Ctx = ConnectorContext<BevyConfig>;
export type Row = Record<string, unknown>;
export const rowSchema = z.record(z.string(), z.unknown());
export function object(value: unknown): Row {
  return rowSchema.safeParse(value).data ?? {};
}
export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
/**
 * An immutable Bevy ID, or `undefined` when the value is not one.
 *
 * Zero and placeholders such as `"null"`, `"undefined"` and `"none"` are not
 * IDs, even when serialised as strings. Accepting them would fold anonymous
 * or unresolved records onto a shared identity.
 */
const ID_PLACEHOLDERS = new Set(['null', 'undefined', 'none', 'nil', 'nan', '']);
export function id(value: unknown): string | undefined {
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  if (ID_PLACEHOLDERS.has(raw.toLowerCase())) return undefined;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return undefined;
  // Strip padding without rounding long decimal IDs through a JS number.
  if (/^\d+$/.test(raw)) return raw.replace(/^0+/, '') || undefined;
  return raw;
}
export function requiredId(value: unknown): string {
  const result = id(value);
  if (!result) throw new Error('Bevy record has no valid immutable ID.');
  return result;
}
/**
 * The actor a child record names, or `undefined` when it names two.
 *
 * A merged account can leave `user.id` and `user_id` disagreeing on rows Bevy
 * keeps returning. The caller skips the row with a warning rather than
 * attributing it to either person. Throwing would strand the chapter-members
 * page and prevent the walk from reaching later chapters, events and attendees.
 */
function relatedUser(row: Row, out: Parsed): string | undefined {
  const nested = id(object(row.user).id);
  const direct = id(row.user_id);
  if (nested && direct && nested !== direct) {
    out.warnings.push(
      'Bevy record has conflicting user IDs; it was skipped rather than attributed to either account.',
    );
    return undefined;
  }
  return nested ?? direct;
}
function date(value: unknown): string | undefined {
  return typeof value === 'string' &&
    /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined;
}
function url(value: unknown, base: string): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  try {
    const target = new URL(raw, base);
    return ['http:', 'https:'].includes(target.protocol) && !target.username && !target.password
      ? target.toString()
      : undefined;
  } catch {
    return undefined;
  }
}
export interface Parsed {
  fragments: IdentityFragment[];
  activities: ActivityEvent[];
  labels: LabelAssertion[];
  warnings: string[];
  /** Rows Bevy returned that carry no usable identity, parent or ID. */
  skipped: number;
}
export function empty(): Parsed {
  return { fragments: [], activities: [], labels: [], warnings: [], skipped: 0 };
}
/** Drop one row, with a reason, instead of taking the page down with it. */
function skip(out: Parsed, reason: string): Parsed {
  out.skipped++;
  out.warnings.push(reason);
  return out;
}
function fragment(
  ctx: Ctx,
  out: Parsed,
  externalId: string,
  field: IdentityFragment['field'],
  value: string | undefined,
): void {
  if (value)
    out.fragments.push({
      source: 'bevy',
      connectionId: ctx.connectionId,
      ingestRunId: ctx.ingestRunId,
      externalId,
      field,
      value,
      verified: false,
      observedAt: ctx.now(),
    });
}
function profile(ctx: Ctx, out: Parsed, row: Row, externalId = requiredId(row.id)): string {
  fragment(
    ctx,
    out,
    externalId,
    'xref',
    ssoReference('bevy', externalId, new URL(ctx.config.baseUrl).origin),
  );
  fragment(
    ctx,
    out,
    externalId,
    'name',
    text(row.full_name) ??
      ([text(row.first_name), text(row.last_name)].filter(Boolean).join(' ') || undefined),
  );
  const email = text(row.email);
  if (email && !email.includes('*') && z.email().safeParse(email).success)
    fragment(ctx, out, externalId, 'email', email);
  else if (email?.includes('*'))
    out.warnings.push(
      'Bevy masked email addresses; enable authorised email access to improve identity coverage.',
    );
  for (const [field, value] of [
    ['company', row.company],
    ['title', row.title],
    ['location_city', row.city],
    ['location_country', row.country],
  ] as const)
    fragment(ctx, out, externalId, field, text(value));
  fragment(ctx, out, externalId, 'joined_at', date(row.date_joined));
  fragment(
    ctx,
    out,
    externalId,
    'avatar_url',
    url(object(row.avatar).url ?? object(row.picture).url, ctx.config.baseUrl),
  );
  // The user-controlled profile slots ADR 0007 blesses, through the *same*
  // canonicaliser every other connector uses (`github/src/fragments.ts`,
  // `discourse/src/parse.ts`). Emitting these as plain `url` would give the
  // same LinkedIn address a `url:` on one side and `xref: linkedin:…` on the
  // other, preventing the deterministic xref rule from matching the accounts.
  for (const value of [row.profile_url, row.website, row.linkedin, row.facebook]) {
    const raw = text(value);
    if (!raw) continue;
    // A bare profile host is external. Keep relative paths on the community.
    const external = /^[^/.:?#]+\./.test(raw) ? parseUrl(raw) : null;
    const absolute = external?.href ?? url(raw, ctx.config.baseUrl);
    if (!absolute) continue;
    const ref = profileRefFromUrl(absolute);
    if (ref === null) continue;
    if (ref.platform === 'site') fragment(ctx, out, externalId, 'url', absolute);
    else fragment(ctx, out, externalId, 'xref', ref.ref);
  }
  if (Array.isArray(row.authentication_providers))
    for (const item of row.authentication_providers) {
      const provider = object(item);
      const name = text(provider.provider);
      const subject =
        typeof provider.provider_user_id === 'string'
          ? provider.provider_user_id
          : typeof provider.provider_user_id === 'number' &&
              Number.isSafeInteger(provider.provider_user_id)
            ? String(provider.provider_user_id)
            : undefined;
      if (name && subject && name !== 'bevy')
        fragment(
          ctx,
          out,
          externalId,
          'xref',
          ssoReference(name, subject, ctx.config.idp ?? new URL(ctx.config.baseUrl).origin),
        );
    }
  return externalId;
}
function emit(
  ctx: Ctx,
  out: Parsed,
  actor: string,
  key: string,
  type: string,
  at: unknown,
  payload: Row,
  ref?: string,
): void {
  const millis = date(at);
  if (!millis || typeof at !== 'string') {
    if (at !== null && at !== undefined)
      out.warnings.push(`Bevy ${type} has an invalid timestamp; no activity invented.`);
    return;
  }
  out.activities.push({
    source: 'bevy',
    connectionId: ctx.connectionId,
    ingestRunId: ctx.ingestRunId,
    identityExternalId: actor,
    externalId: key,
    type,
    // Keep date()'s millisecond spelling in historical external IDs for replay.
    occurredAt: preciseIsoTimestamp(at, millis),
    payload,
    ...(ref ? { ref } : {}),
  });
}
function label(out: Parsed, actor: string, key: string, value: string): void {
  out.labels.push({
    kind: 'custom',
    externalId: actor,
    key,
    value,
    valueType: 'string',
    providedBy: 'bevy',
  });
}
function chapter(ctx: Ctx, out: Parsed, row: Row): void {
  const chapterId = id(row.id);
  if (!chapterId) {
    skip(out, 'Bevy chapter has no valid immutable ID; its team was skipped.');
    return;
  }
  if (Array.isArray(row.chapter_team))
    for (const team of row.chapter_team)
      parseRow(ctx, 'chapterTeam', { ...object(team), chapter_id: chapterId }, out);
}
/**
 * One row to fragments, activities and labels — or, for a row this connector
 * cannot use, one skip and one warning.
 *
 * Unusable records are skipped because the cursor only advances on a page
 * that returns. Throwing would pin the checkpoint and replay the identical row
 * on every retry. For a webhook it would make Bevy re-deliver an unchanged body,
 * discarding the valid batches beside the bad one each time.
 */
export function parseRow(ctx: Ctx, kind: string, row: Row, out: Parsed = empty()): Parsed {
  const recordId = id(row.id);
  if (!recordId) return skip(out, `Bevy ${kind} record has no valid immutable ID.`);
  switch (kind) {
    case 'users':
    case 'user': {
      const actor = profile(ctx, out, row);
      emit(ctx, out, actor, `user:${recordId}:joined`, 'community_joined', row.date_joined, {});
      if (date(row.deleted_date)) {
        emit(
          ctx,
          out,
          actor,
          `user:${recordId}:deleted:${date(row.deleted_date)}`,
          'community_account_deleted',
          row.deleted_date,
          {},
        );
        out.warnings.push(
          'Bevy account deletion was recorded; source deletion does not perform a Datum erasure request.',
        );
      }
      break;
    }
    case 'chapters':
    case 'chapter':
      chapter(ctx, out, row);
      break;
    case 'chapterMembers':
    case 'chaptermember':
    case 'chapter_member': {
      const user = object(row.user);
      const actorId = relatedUser(row, out);
      if (!actorId) {
        skip(out, 'Bevy chapter membership has no user ID.');
        break;
      }
      const chapterId = id(object(row.chapter).id) ?? id(row.chapter_id);
      if (!chapterId) {
        skip(out, 'Bevy chapter membership has no chapter ID.');
        break;
      }
      const actor = profile(ctx, out, user, actorId);
      const payload = { chapterId };
      emit(
        ctx,
        out,
        actor,
        `chaptermember:${recordId}:joined`,
        'chapter_joined',
        row.created_date,
        payload,
        url(object(row.chapter).url, ctx.config.baseUrl),
      );
      emit(
        ctx,
        out,
        actor,
        `chaptermember:${recordId}:left:${date(row.deleted_date)}`,
        'chapter_left',
        row.deleted_date,
        payload,
      );
      // A custom snapshot never asserts that a member who left is currently in a segment.
      label(out, actor, `bevy.chapter.${chapterId}`, date(row.deleted_date) ? 'left' : 'member');
      break;
    }
    case 'chapterTeam': {
      const user = object(row.user);
      const actorId = relatedUser(row, out);
      if (!actorId) {
        skip(out, 'Bevy chapter team entry has no user ID.');
        break;
      }
      const chapterId = id(row.chapter_id ?? object(row.chapter).id);
      if (!chapterId) {
        skip(out, 'Bevy chapter team entry has no chapter ID.');
        break;
      }
      const actor = profile(ctx, out, user, actorId);
      label(
        out,
        actor,
        `bevy.chapter_team.${chapterId}`,
        text(object(row.role).name) ?? text(row.title) ?? 'organizer',
      );
      emit(
        ctx,
        out,
        actor,
        `chapterteam:${recordId}:joined`,
        'chapter_team_joined',
        row.created_date,
        { chapterId },
      );
      break;
    }
    case 'attendees':
    case 'attendee': {
      const user = object(row.user);
      const conflicts = out.warnings.length;
      const actorId = relatedUser(row, out);
      // A guest registration legitimately has no user; a *conflicting* pair of
      // user IDs is a row that must not be attributed to either of them.
      if (!actorId && out.warnings.length > conflicts) {
        out.skipped++;
        break;
      }
      const eventId = id(row.event_id ?? object(row.event).id);
      if (!eventId) {
        skip(out, 'Bevy attendee record names no event.');
        break;
      }
      // For a *registered* attendee the identity fields come from the `user`
      // embed and nowhere else. `{...row, ...user}` collapses to the bare
      // attendee row whenever the embed is absent or sparse, and then the
      // registration form's `email`, `name`, `company`, `title`, `city` and
      // `country` land as identity observations on the Bevy user — so an
      // organiser who registers a colleague with their own address makes that
      // address an `email` observation on the colleague, which the matcher can
      // merge two people on. A guest has no user to speak for it and keeps the
      // form data on its own throwaway identity, which is the `!actorId`
      // branch below.
      const actor = profile(ctx, out, actorId ? user : row, actorId ?? `attendee-${recordId}`);
      if (!actorId)
        out.warnings.push(
          'Bevy guest attendee retained separately; no verified email or registered-user identity inferred.',
        );
      const chapterId = id(row.event_chapter_id ?? object(row.event).chapter_id);
      const payload = {
        eventId,
        ...(chapterId ? { chapterId } : {}),
        ...(text(row.ticket_title) ? { ticketTitle: text(row.ticket_title) } : {}),
        ...(text(row.ticket_audience_type_enum_value)
          ? { venueType: text(row.ticket_audience_type_enum_value) }
          : {}),
      };
      const ref = url(object(row.event).url ?? row.event_url, ctx.config.baseUrl);
      emit(
        ctx,
        out,
        actor,
        `attendee:${recordId}:registered`,
        'event_registered',
        row.created_date,
        payload,
        ref,
      );
      emit(
        ctx,
        out,
        actor,
        `attendee:${recordId}:checked-in:${date(row.checkin_date)}`,
        'event_attended',
        row.checkin_date,
        payload,
        ref,
      );
      emit(
        ctx,
        out,
        actor,
        `attendee:${recordId}:cancelled:${date(row.deleted_date)}`,
        'event_registration_cancelled',
        row.deleted_date,
        payload,
        ref,
      );
      if (row.status === 'checked-in' && !date(row.checkin_date))
        out.warnings.push(
          'Bevy checked-in attendee lacks checkin_date; attendance time is unknown.',
        );
      break;
    }
    case 'events':
    case 'event': {
      const owner = object(row.published_by);
      if (id(owner.id)) {
        const actor = profile(ctx, out, owner);
        emit(
          ctx,
          out,
          actor,
          `event:${recordId}:published`,
          'event_published',
          row.publish_date,
          { eventId: recordId },
          url(row.url, ctx.config.baseUrl),
        );
      }
      if (id(object(row.chapter).id)) chapter(ctx, out, object(row.chapter));
      if (Array.isArray(row.key_persons))
        for (const raw of row.key_persons) {
          const person = object(raw);
          const personId = id(person.person_id);
          if (!personId) continue;
          const actor = profile(ctx, out, person, `person-${personId}`);
          label(out, actor, `bevy.event_role.${recordId}`, text(person.role) ?? 'speaker');
        }
      break;
    }
    case 'person':
      profile(ctx, out, row, `person-${recordId}`);
      break;
    case 'eventsurveyentry':
      out.warnings.push(
        'Bevy survey submission omitted: the documented payload has no occurrence timestamp; survey answers are not retained.',
      );
      break;
    default:
      // Bevy retries an unchanged body, so throwing here would reject the same
      // delivery forever and discard the valid batches beside it each time.
      skip(out, `Unsupported Bevy object type: ${kind}`);
  }
  return out;
}

/** Bevy emits arrays; its chaptermember example also permits a single data object. */
export function parseWebhook(ctx: Ctx, input: unknown): Parsed {
  const batches = z
    .array(
      z.object({
        type: z.string().min(1),
        data: z.union([z.array(rowSchema).max(10000), rowSchema]),
      }),
    )
    .max(1000)
    .parse(input);
  const out = empty();
  for (const batch of batches)
    for (const row of Array.isArray(batch.data) ? batch.data : [batch.data])
      parseRow(ctx, batch.type, row, out);
  out.warnings = [...new Set(out.warnings)];
  return out;
}
