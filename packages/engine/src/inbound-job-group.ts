import { createHash } from 'node:crypto';
import {
  applyJsonRecord,
  configureMapping,
  jsonPointer,
  type Mapping,
} from '@ocmgr/connector-catalogue';
import { GenericConfig, genericMapping } from '@ocmgr/connector-generic';
import { pieceMapping } from '@ocmgr/pieces-host';
import { withoutNul } from './without-nul.js';

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const first = (value: unknown): unknown => (Array.isArray(value) ? value[0] : value);
const key = (value: unknown): string | undefined => {
  const text =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : '';
  return withoutNul(text) || undefined;
};
const at = (value: unknown, pointer: string) => jsonPointer(value, pointer);

/** A prepared page names its primary account before any secondary references. */
/** Not an external id: Slack ids start with a letter, so no account shares it. */
const SLACK_EXPORT_SUBJECT = '#slack-export-upload';

function pageSubject(page: unknown): string | undefined {
  for (const [field, id] of [
    ['fragments', 'externalId'],
    ['activities', 'identityExternalId'],
    ['labels', 'externalId'],
    ['presence', 'externalId'],
    ['gamification', 'externalId'],
    ['quizResults', 'externalId'],
    ['attendance', 'externalId'],
  ] as const) {
    const subject = key(object(first(object(page)[field]))[id]);
    if (subject) return subject;
  }
  return undefined;
}

/** Only map the first selected record of each stream, never run a connector or
 * hydrate a webhook. Reuse catalogue namespaces/transforms so an activity-only
 * push and a profile push for its actor land in the same group. */
function mappedSubject(
  mapping: Mapping,
  payload: unknown,
  connectionId: string,
): string | undefined {
  let activity: string | undefined;
  for (const [name, stream] of Object.entries(mapping.streams)) {
    if (stream.when && at(payload, stream.when.pointer) !== stream.when.equals) continue;
    const selected = at(payload, stream.records ?? '');
    const records = Array.isArray(selected) ? selected : [selected];
    const record = records.find(
      (value) =>
        value != null &&
        !stream.exclude_records.some((rule) => at(value, rule.pointer) === rule.equals),
    );
    if (record == null) continue;
    const out = applyJsonRecord(mapping, name, record, {
      connectionId,
      ingestRunId: connectionId,
      observedAt: '2000-01-01T00:00:00.000Z',
    });
    const fragment = key(out.fragments[0]?.externalId);
    if (fragment) return fragment;
    activity ??=
      key(out.activities[0]?.identityExternalId) ??
      (stream.kind === 'identity' ? key(out.externalId) : undefined);
  }
  return activity;
}

export interface InboundGroupInput {
  connectionId: string;
  kind: string;
  config: Record<string, unknown>;
  adapter: string;
  headers: Record<string, string>;
  payload: unknown;
  rawPayload?: Buffer | null;
}

function subject(input: InboundGroupInput, payload: unknown): string | undefined {
  const { adapter, config, connectionId, headers, kind } = input;
  // A Slack export page names authors across up to 1,000 messages, so concurrent
  // pages nearly always share members: each no-wait attempt is refused, and
  // after repeated deferrals a page escalates to the exclusive fence and stalls
  // the workspace. One page at a time per connection commits without contention.
  if (adapter === 'slack-export') return SLACK_EXPORT_SUBJECT;
  if (['csv-upload', 'usage-deferred'].includes(adapter)) return pageSubject(payload);
  if (adapter === 'manual') return key(at(payload, '/member_id'));
  if (adapter === 'commonroom-user') return key(at(payload, '/id'));
  if (adapter === 'commonroom-activity') return key(at(payload, '/user/id'));
  if (!['connector', 'push', 'waitlist'].includes(adapter)) return undefined;
  const connector = String(config.connector ?? kind);
  if (kind === 'generic' && connector === 'generic') {
    const settings = adapter === 'waitlist' ? {} : config;
    // Connection metadata is not part of GenericConfig's strict shape.
    return mappedSubject(
      genericMapping(
        GenericConfig.parse({
          ...(settings.mapping === undefined ? {} : { mapping: settings.mapping }),
        }),
      ),
      payload,
      connectionId,
    );
  }
  if (connector.startsWith('piece:')) {
    const mapping = pieceMapping(connector);
    if (mapping.id === 'hubspot') {
      // Hydration resolves this contact id; do not call HubSpot at intake.
      const id = key(object(first(payload)).objectId);
      return id ? `id:${id}` : undefined;
    }
    const trigger = mapping.piece.triggers.find(
      (t) => t.kind === 'WEBHOOK' || t.kind === 'gateway' || t.kind === 'signed-webhook',
    );
    if (trigger?.signature) {
      let settings = config;
      if (mapping.id === 'typeform' && config.form_mode === 'all') {
        const form = key(at(payload, '/form_response/form_id'));
        settings = form ? object(object(config.form_overrides)[form]) : {};
      }
      const configured = configureMapping(mapping, settings);
      const stream = configured.streams[trigger.stream];
      if (!stream) return undefined;
      const primary = mappedSubject(
        { ...configured, streams: { [trigger.stream]: { ...stream, records: '' } } },
        at(payload, trigger.signature.records),
        connectionId,
      );
      // All-form Typeform identities are deliberately scoped to the form,
      // including equal hidden ids and email addresses on different forms.
      const form = key(at(payload, '/form_response/form_id'));
      return primary && mapping.id === 'typeform' && config.form_mode === 'all' && form
        ? `form:${form}:${primary}`
        : primary;
    }
    // Gateway hydration recipes name their source subject without executing a piece.
    if (trigger?.hydrate) return key(at(first(payload), trigger.hydrate.id));
    return undefined;
  }
  if (kind === 'circle') {
    // The community-member -> user binding is resolved by the provider later.
    const id = key(at(payload, '/data/community_member_id'));
    return id ? `community-member:${id}` : undefined;
  }
  if (
    kind === 'luma' &&
    ['guest.registered', 'guest.updated', 'guest.refunded', 'ticket.registered'].includes(
      String(object(payload).type),
    )
  ) {
    const guest = key(at(payload, '/data/id'));
    return key(at(payload, '/data/user_id')) ?? (guest ? `guest:${guest}` : undefined);
  }
  if (kind === 'gradual') return key(at(payload, '/userId'));
  if (kind === 'gainsight-cc') {
    if (object(payload).withheld === true) return undefined;
    return (
      key(at(payload, '/userId')) ??
      key(at(payload, '/authorId')) ??
      key(at(payload, '/replyAuthorId'))
    );
  }
  if (kind === 'bettermode') {
    const data = object(object(payload).data);
    const record = object(data.object);
    if (['member.created', 'member.verified', 'member.updated'].includes(String(data.name)))
      return key(record.id);
    if (data.name === 'post.published' && record.isAnonymous !== true)
      return key(at(record, '/createdBy/member/id')) ?? key(record.createdById);
    if (['reaction.added', 'reaction.removed'].includes(String(data.name)))
      return key(object(data.actor).id);
    if (['space_membership.created', 'space_membership.deleted'].includes(String(data.name)))
      return key(record.memberId);
    return undefined;
  }
  if (kind === 'bevy') {
    const batch = object(first(payload));
    const record = object(first(batch.data));
    if (['user', 'users'].includes(String(batch.type))) return key(record.id);
    if (
      [
        'chapterMembers',
        'chaptermember',
        'chapter_member',
        'chapterTeam',
        'attendee',
        'attendees',
      ].includes(String(batch.type))
    ) {
      const nested = key(object(record.user).id),
        direct = key(record.user_id);
      if (nested && direct && nested !== direct) return undefined;
      const id = key(record.id);
      return (
        nested ??
        direct ??
        (['attendee', 'attendees'].includes(String(batch.type)) && id
          ? `attendee-${id}`
          : undefined)
      );
    }
    const id = key(record.id);
    return batch.type === 'person' && id ? `person-${id}` : undefined;
  }
  if (kind === 'vanilla') {
    // Content authors are only authoritative after hydration. Profile updates
    // already name their user; do not substitute a discussion/comment id.
    return key(at(payload, '/user/userID')) ?? key(at(payload, '/userID'));
  }
  if (kind === 'slack') {
    const event = object(object(payload).event);
    if (event.type === 'team_join' || event.type === 'user_change')
      return key(object(event.user).id);
    if (['message', 'reaction_added', 'member_joined_channel'].includes(String(event.type)))
      return key(event.user);
    return undefined;
  }
  if (kind === 'discourse') {
    switch (headers['x-discourse-event']) {
      case 'user_created':
      case 'user_updated':
        return key(at(payload, '/user/id'));
      case 'post_created':
        return key(at(payload, '/post/user_id'));
      case 'topic_created':
        return (
          key(at(payload, '/topic/created_by/id')) ??
          key(at(payload, '/topic/posters/0/user_id')) ??
          key(at(payload, '/topic/posters/0/user/id'))
        );
      case 'post_liked':
      case 'like_created':
        return key(at(payload, '/like/user/id'));
      case 'user_badge_granted':
        return key(at(payload, '/user_badge/user_id'));
      default:
        return undefined;
    }
  }
  if (kind === 'github') {
    const event = headers['x-github-event'];
    const paths: Record<string, string> = {
      star: '/sender/id',
      fork: '/forkee/owner/id',
      issues: '/issue/user/id',
      pull_request: '/pull_request/user/id',
      issue_comment: '/comment/user/id',
      pull_request_review_comment: '/comment/user/id',
      discussion: '/discussion/user/id',
      discussion_comment: '/comment/user/id',
      member: '/member/id',
    };
    if (event && paths[event]) return key(at(payload, paths[event]));
    if (event === 'push') {
      // Numeric authors require authenticated commit hydration. Use the first
      // commit's stable author key, never the sender/pusher or commit SHA.
      const author = object(at(payload, '/commits/0/author'));
      const email = key(author.email);
      const username = key(author.username);
      return email
        ? `commit-email:${email.toLowerCase()}`
        : username
          ? `commit-user:${username.toLowerCase()}`
          : undefined;
    }
  }
  return undefined;
}

/** The primary source account a delivery names, before hashing: the same key
 * `identities.external_id` holds for most sources, so a lookup can find the
 * member it belongs to. Unknown/subjectless/malformed envelopes have none. */
export function inboundJobSubject(input: InboundGroupInput): string | undefined {
  try {
    const payload = input.rawPayload
      ? JSON.parse(input.rawPayload.toString('utf8'))
      : input.payload;
    return subject(input, payload);
  } catch {
    // Validation and reporting still belong to the ordinary delivery processor.
    return undefined;
  }
}

/** The pieces whose signed deliveries hold a person's own record. */
export const PERSON_PIECES = ['piece:typeform', 'piece:calendly'];
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A Bevy id as its connector stores it: trimmed, and a number without its zeros. */
function bevyId(value: unknown): string | undefined {
  const id = key(typeof value === 'string' ? value.trim() : value);
  if (!id || !/^\d+$/.test(id)) return id;
  return Number(id) > 0 ? String(Number(id)) : undefined;
}

const BEVY_ATTENDEE = ['attendee', 'attendees'];
/** The Bevy records whose `user` and `user_id` name an account. */
const BEVY_USER_RECORDS = [
  ...['chapterMembers', 'chaptermember', 'chapter_member', 'chapterTeam'],
  ...BEVY_ATTENDEE,
];
/** Every account a Bevy batch names. A record with two different users names
 * both: the parser takes it for neither, so nothing else would clear it. */
function bevyAccounts(payload: unknown): (string | undefined)[] {
  const users = (record: Record<string, unknown>) => [
    bevyId(object(record.user).id),
    bevyId(record.user_id),
  ];
  const prefixed = (prefix: string, value: unknown) => {
    const id = bevyId(value);
    return id && `${prefix}-${id}`;
  };
  return list(payload).flatMap((batch) => {
    const { type, data } = object(batch);
    // One record may come without its array.
    return (Array.isArray(data) ? data : [data]).flatMap((raw) => {
      const record = object(raw);
      const kind = String(type);
      const named = BEVY_USER_RECORDS.includes(kind) ? users(record) : [];
      if (kind === 'user' || kind === 'users') named.push(bevyId(record.id));
      if (kind === 'person') named.push(prefixed('person', record.id));
      // A guest has no user account, so their own record is their account.
      if (BEVY_ATTENDEE.includes(kind) && !named.some(Boolean))
        named.push(prefixed('attendee', record.id));
      const team = [record, object(record.chapter)].flatMap((chapter) =>
        list(chapter.chapter_team),
      );
      return [
        ...named,
        bevyId(object(record.published_by).id),
        ...team.flatMap((member) => users(object(member))),
        ...list(record.key_persons).map((person) => prefixed('person', object(person).person_id)),
      ];
    });
  });
}

/** What a connector puts before the vendor's id: the connection's own site. */
function sites(kind: string, config: Record<string, unknown>): string[] {
  if (kind === 'gradual') {
    // The connector keeps the spelling it first saw, with or without `www.`.
    const host = new URL(String(config.baseUrl)).host.replace(/^www\./, '');
    return [`${host}:`, `www.${host}:`];
  }
  if (kind === 'bettermode') return [`${config.region ?? 'us'}:${config.networkId}:`];
  return [''];
}

/**
 * The accounts a connector's own delivery is about, as `identities.external_id`
 * holds them, for erasure to attribute one that processing has not: its
 * subject, the author that a Discourse like or a Slack edit embeds, and
 * everyone in a Bevy batch. Empty for a custom mapping, which erasure never
 * interprets, and for a piece whose delivery holds only references (HubSpot),
 * where an id may be a company's.
 */
export function inboundAccounts(input: InboundGroupInput): string[] {
  const { adapter, config, kind } = input;
  if (adapter !== 'connector') return [];
  if (kind === 'generic' && !PERSON_PIECES.includes(String(config.connector))) return [];
  try {
    const payload = input.rawPayload
      ? JSON.parse(input.rawPayload.toString('utf8'))
      : input.payload;
    const accounts = kind === 'bevy' ? bevyAccounts(payload) : [subject(input, payload)];
    // The author, whatever the event: a forum can send some that Datum ignores.
    if (kind === 'discourse')
      accounts.push(
        key(at(payload, '/post/user_id')),
        key(at(payload, '/topic/created_by/id')),
        key(at(payload, '/like/post/user_id')),
      );
    if (kind === 'vanilla') {
      // A comment can come with its discussion, which is somebody else's.
      const flat = object(payload);
      const post = flat.commentID || flat.discussionID ? flat : undefined;
      accounts.push(key(object(flat.comment ?? flat.discussion ?? post).insertUserID));
    }
    if (kind === 'slack')
      accounts.push(
        key(at(payload, '/event/message/user')),
        key(at(payload, '/event/previous_message/user')),
      );
    const named = new Set(accounts.filter((id) => id !== undefined));
    return sites(kind, config).flatMap((site) => [...named].map((id) => site + id));
  } catch {
    // Unreadable, so the ordinary processor reports it.
    return [];
  }
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Scheduling hint only: never changes parsing, matching or member locking.
 * Hash the subject so queue metadata carries neither email addresses nor source
 * identifiers. Connection ids are global UUIDs and isolate tenants and sources.
 * Unknown/subjectless/malformed envelopes deliberately have no group. */
export function inboundJobGroup(input: InboundGroupInput): string | undefined {
  const primary = inboundJobSubject(input);
  return primary ? identityJobGroup(input.connectionId, primary) : undefined;
}

export function identityJobGroup(connectionId: string, subject: string): string {
  return `${connectionId}:${sha256(subject)}`;
}

/** The group for every delivery about one known member, whichever source or
 * account it arrived from: they all lock that member's row, so running them
 * one at a time costs nothing and frees the other slots. Member ids are global
 * UUIDs, so the group cannot span workspaces. */
export function memberJobGroup(memberId: string): string {
  return `member:${sha256(memberId)}`;
}
