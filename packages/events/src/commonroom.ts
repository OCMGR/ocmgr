/**
 * Common Room's webhook payloads, rendered from ours (ADR 0022).
 *
 * Under ADR 0022, ocmgr speaks Common Room's REST API so somebody's scripts
 * keep working. This is the same argument one layer out: a customer leaving
 * Common Room has webhook *consumers* — a Zapier zap, a Lambda, a warehouse
 * loader — written against shapes they did not choose and cannot always change.
 * Handing them a new schema is handing them a rewrite, so ocmgr publishes
 * a second family of topics carrying the field names and `version` strings from
 * their webhook documentation, verbatim
 * (`../test/fixtures/commonroom-webhooks.json`).
 *
 * **These are rendered, never recorded.** `outbound_events` holds one row per
 * thing that happened, in ocmgr's own shape; a `commonroom.*` payload is a
 * projection of that row, computed at publish time. Two reasons, and the second
 * is the load-bearing one:
 *
 * 1. A second row per event doubles the table, the publish queue and the log a
 *    person reads, to say the same thing twice.
 * 2. **The personal-data gate cannot be re-applied here.** It is applied where
 *    the native payload is *built* (`eventProfile`), so a row recorded with the
 *    gate closed physically does not contain an address — and a renderer over
 *    that row cannot invent one however the setting has moved since. Rendering
 *    from the row rather than from the database is what makes that true, and it
 *    is why this file takes a payload and not a `TenantTx`.
 *
 * The consequence, and it is deliberate: a `commonroom.*` payload is as thin as
 * the native event it came from. Their contact shape has forty fields and most
 * of ours have four, because the rest are enrichment — industries, revenue
 * bands, employee counts, technology stacks, web-visit history, phone numbers,
 * lead scores — that ocmgr does not collect and will not estimate. Their
 * own compatibility policy says additive fields are not breaking and absent
 * ones must be tolerated, which is the policy this relies on.
 * `https://ocmgr.com/docs/events/operations` has the table of what never appears, and why.
 *
 * **`content` is never message text** (ADR 0007). It is the one field in their
 * activity shape that would carry what somebody said, and it is omitted rather
 * than emptied: an absent field is a field a consumer skips, and `""` is a
 * field a consumer renders as a blank message.
 */
import { z } from 'zod';

/** Their version strings, which are part of the contract and not ours to bump. */
export const COMMONROOM_CONTACT_VERSION = '202304';
export const COMMONROOM_ORGANIZATION_VERSION = '202304';
export const COMMONROOM_ACTIVITY_VERSION = '202506';

export const COMMONROOM_TOPICS = [
  'commonroom.contact',
  'commonroom.organization',
  'commonroom.activity',
  'commonroom.contacts-matching',
] as const;

export type CommonRoomTopic = (typeof COMMONROOM_TOPICS)[number];

/** Native events published a second time under an ID ending in .commonroom. */
export const COMMONROOM_TOPIC_BY_NATIVE: Readonly<Record<string, CommonRoomTopic>> = {
  'member.created': 'commonroom.contact',
  'organisation.created': 'commonroom.organization',
  'activity.created': 'commonroom.activity',
};

/**
 * The wrapper every one of their payloads arrives in.
 *
 * `source.type` is always `"workflow"` because that is the only value their
 * documentation shows, and `id` is numeric there. Ours are uuids, so `id` is a
 * stable 32-bit hash of whichever of our rows played the part of the workflow —
 * a segment, for `contacts-matching` — and `0` when nothing did. `name` is the
 * readable half and is what a consumer should actually branch on.
 */
export const CommonRoomEnvelope = z.object({
  payload: z.record(z.string(), z.unknown()),
  id: z.string(),
  source: z.object({
    type: z.literal('workflow'),
    id: z.number().int(),
    name: z.string(),
  }),
});
export type CommonRoomEnvelope = z.infer<typeof CommonRoomEnvelope>;

export interface RenderContext {
  /**
   * `OCMGR_PUBLIC_URL`, for the `commonRoom…Link` fields.
   *
   * Absent on an instance that has not been told its own address, and then the
   * link fields are absent too rather than pointing at `undefined/members/…`.
   * A link a consumer cannot open is worse than a field they already tolerate
   * missing.
   */
  publicUrl?: string | undefined;
}

/**
 * A numeric id for a uuid, because their `source.id` is a number.
 *
 * FNV-1a over the string, masked to 31 bits so it stays a positive int32 and
 * survives a consumer that parses it into one. Stable, so a workflow keeps its
 * number across restarts; not unique in the way a uuid is, which is why `name`
 * is the field to match on and this is documented as such.
 */
export function workflowId(value: string | undefined): number {
  if (value === undefined) return 0;
  let hash = 0x81_1c_9d_c5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01_00_01_93);
  }
  return (hash >>> 0) & 0x7f_ff_ff_ff;
}

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** A profile attribute that may be a string or a list; the first string of it. */
const first = (value: unknown): string | undefined =>
  Array.isArray(value) ? str(value[0]) : str(value);

const all = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && v !== '')
    : typeof value === 'string' && value !== ''
      ? [value]
      : [];

type Profile = Record<string, unknown>;

/**
 * The networks their contact shape names, and the host that identifies each.
 *
 * A profile URL is matched by host rather than by which source the identity
 * came from, because the two are not the same question: a GitHub profile can
 * carry a LinkedIn URL, and a member on Slack alone can have a Twitter link in
 * their profile. `discord` is in the list and will rarely match, because
 * Discord profile URLs are not a thing people paste.
 */
const NETWORKS: { key: string; urlKey: string; hosts: string[] }[] = [
  { key: 'github', urlKey: 'githubUrl', hosts: ['github.com'] },
  { key: 'linkedIn', urlKey: 'linkedInUrl', hosts: ['linkedin.com'] },
  { key: 'twitter', urlKey: 'twitterUrl', hosts: ['twitter.com', 'x.com'] },
  { key: 'youtube', urlKey: 'youtubeUrl', hosts: ['youtube.com'] },
  { key: 'discord', urlKey: 'discordUrl', hosts: ['discord.com'] },
];

/**
 * `https://github.com/msanford` → `{ github: 'msanford', githubUrl: … }`.
 *
 * The handle is the last path segment, which is right for GitHub, Twitter and
 * YouTube and wrong for LinkedIn — whose own example is `in/msanford`, the last
 * *two*. So LinkedIn keeps the path, minus its leading slash, which reproduces
 * their example exactly.
 */
function socials(profile: Profile): Record<string, string> {
  const out: Record<string, string> = {};
  const urls = [...all(profile.profile_url), ...all(profile.url), ...all(profile.xref)];
  for (const raw of urls) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    const host = parsed.hostname.replace(/^www\./, '');
    const network = NETWORKS.find((n) => n.hosts.some((h) => host === h || host.endsWith(`.${h}`)));
    if (network === undefined || out[network.urlKey] !== undefined) continue;
    const path = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    if (path === '') continue;
    out[network.urlKey] = raw;
    out[network.key] = network.key === 'linkedIn' ? path : (path.split('/').pop() as string);
  }
  return out;
}

/**
 * The contact block: `commonroom.contact`'s whole payload, and the `member`
 * block inside an activity.
 *
 * With the personal-data gate closed this is `type`, `version`, `fullName`,
 * `title`, `organization` and the link — enough for a consumer to file the
 * person and come back for the address with a credential.
 */
function contactBody(
  memberId: string,
  profile: Profile | undefined,
  ctx: RenderContext,
): Record<string, unknown> {
  const p = profile ?? {};
  const emails = [...all(p.email), ...all(p.commit_email)].filter((e, i, a) => a.indexOf(e) === i);
  const company = first(p.company);
  const link =
    ctx.publicUrl === undefined
      ? undefined
      : `${ctx.publicUrl.replace(/\/+$/, '')}/members/${memberId}`;
  return {
    type: 'member',
    version: COMMONROOM_CONTACT_VERSION,
    ...(first(p.name) !== undefined ? { fullName: first(p.name) } : {}),
    ...(first(p.title) !== undefined ? { title: first(p.title) } : {}),
    // Their `organization` is a company record with a domain and a location.
    // Ours is a name derived from an email domain, so the object has one key.
    ...(company !== undefined ? { organization: { name: company } } : {}),
    ...(link !== undefined ? { commonRoomContactLink: link } : {}),
    /*
     * The gate is not re-applied here, and that is the design rather than an
     * omission. `eventProfile` applied it when the row was *written*, so a
     * payload recorded with `events_include_personal_data` off physically has
     * no `email`, `avatar_url` or profile URL in it — there is nothing for a
     * renderer to leak, whatever the setting says by the time this runs. A
     * second check here would be a second place for the two to disagree.
     */
    ...(emails[0] !== undefined ? { primaryEmail: emails[0] } : {}),
    ...(emails.length > 0 ? { allEmails: emails } : {}),
    ...(first(p.avatar_url) !== undefined ? { avatarUrl: first(p.avatar_url) } : {}),
    ...socials(p),
  };
}

/**
 * `github.issue_opened` → `GithubIssueOpened`, `slack.message` → `SlackMessage`.
 *
 * Their `activityType` values are PascalCase (`DiscordThreadCreated`), so ours
 * are cased to match. The vocabulary is still ours — nothing here pretends a
 * ocmgr activity type is one of theirs — and a consumer switching on the
 * string will see names it does not know, which is the honest outcome of a
 * different set of connectors.
 */
export function activityTypeName(type: string): string {
  return type
    .split(/[._\-\s]+/)
    .filter((part) => part !== '')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/** `github` → `GitHub`, `slack-export` → `Slack Export`. Their `serviceName`. */
export function serviceName(source: string): string {
  const known: Record<string, string> = {
    github: 'GitHub',
    slack: 'Slack',
    'slack-export': 'Slack',
    discourse: 'Discourse',
    csv: 'CSV',
  };
  return (
    known[source] ??
    source
      .split(/[-_\s]+/)
      .filter((part) => part !== '')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  );
}

/**
 * Render one native event as a Common Room payload, or `undefined`.
 *
 * `undefined` is the answer for most topics and is not a gap: a merge, a split,
 * an erasure, a review decision and a routing delivery have no counterpart in
 * their format at all, and inventing one would be publishing a shape their
 * consumers have never parsed.
 */
export function renderCommonRoom(
  topic: string,
  payload: Record<string, unknown>,
  ctx: RenderContext = {},
): { topic: CommonRoomTopic; body: CommonRoomEnvelope } | undefined {
  const eventId = str(payload.event_id);
  if (eventId === undefined) return undefined;
  const base = { workflow: { type: 'workflow' as const, id: 0, name: 'ocmgr' } };

  if (topic === 'member.created') {
    const memberId = str(payload.member_id);
    if (memberId === undefined) return undefined;
    return {
      topic: 'commonroom.contact',
      body: {
        payload: contactBody(memberId, payload.profile as Profile | undefined, ctx),
        id: eventId,
        source: { ...base.workflow, name: 'New contact' },
      },
    };
  }

  if (topic === 'organisation.created') {
    const key = str(payload.key);
    const name = str(payload.name);
    if (key === undefined || name === undefined) return undefined;
    const domain = str(payload.domain);
    const link =
      ctx.publicUrl === undefined
        ? undefined
        : `${ctx.publicUrl.replace(/\/+$/, '')}/organisations?open=${encodeURIComponent(key)}`;
    return {
      topic: 'commonroom.organization',
      body: {
        payload: {
          type: 'organization',
          version: COMMONROOM_ORGANIZATION_VERSION,
          name,
          ...(domain !== undefined ? { domain } : {}),
          ...(link !== undefined ? { commonRoomOrgLink: link } : {}),
          // `employeeCount` is deliberately absent even when we hold one: ours
          // is a count of *community members* at that organisation, and theirs
          // is a headcount. The same number in the same field meaning two
          // different things is the worst of the three options.
        },
        id: eventId,
        source: { ...base.workflow, name: 'New organization' },
      },
    };
  }

  if (topic === 'activity.created') {
    const activityId = str(payload.activity_id);
    const memberId = str(payload.member_id);
    const type = str(payload.type);
    const source = str(payload.source);
    const at = str(payload.activity_at);
    if (activityId === undefined || memberId === undefined || type === undefined) return undefined;
    const ref = str(payload.ref);
    /*
     * There is no per-activity page in the web UI, so the link goes to the
     * member whose feed the activity is in. A `commonRoomActivityUrl` pointing
     * at a route that 404s would be worse than one pointing a level up.
     */
    const link =
      ctx.publicUrl === undefined
        ? undefined
        : `${ctx.publicUrl.replace(/\/+$/, '')}/members/${memberId}`;
    return {
      topic: 'commonroom.activity',
      body: {
        payload: {
          type: 'activity',
          version: COMMONROOM_ACTIVITY_VERSION,
          /*
           * `activity.created` carries ids and no profile, so the member block
           * is the link and the ids behind it. Their own note says the block is
           * empty for anonymous web visits, so a thin one is inside the shape
           * rather than a violation of it — and enriching it here would mean a
           * profile read per activity at publish time, on the path a backfill
           * of two hundred thousand rows takes.
           */
          member: contactBody(memberId, undefined, ctx),
          activityType: activityTypeName(type),
          ...(source !== undefined ? { serviceName: serviceName(source) } : {}),
          ...(ref !== undefined ? { title: ref } : {}),
          ...(link !== undefined ? { commonRoomActivityUrl: link } : {}),
          ...(at !== undefined ? { timestamp: at } : {}),
        },
        id: eventId,
        source: { ...base.workflow, name: 'New activity' },
      },
    };
  }

  return undefined;
}

/**
 * The "contacts that meet criteria" payload: a contact, attributed to the
 * segment that matched rather than to "new contact".
 *
 * Separate from {@link renderCommonRoom} because it is not rendered from an
 * event — there is no native topic for "a segment still matches these people",
 * and the trigger it mirrors is a daily sweep rather than a change. It is
 * implemented and contract-tested here, and **not yet emitted**: a daily job
 * per segment per workspace needs a scheduled read across workspaces, which
 * `ocmgr_sweeper` deliberately cannot do — its metadata grants exclude
 * community profiles and segment definitions.
 */
export function renderContactsMatching(
  member: { memberId: string; profile?: Record<string, unknown> | undefined },
  segment: { id: string; name: string },
  eventId: string,
  ctx: RenderContext = {},
): CommonRoomEnvelope {
  return {
    payload: contactBody(member.memberId, member.profile, ctx),
    id: eventId,
    source: { type: 'workflow', id: workflowId(segment.id), name: segment.name },
  };
}
