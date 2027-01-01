/**
 * Does this rule want this event? — the pure half of routing.
 *
 * Everything a rule can ask is decided here, against a `RoutingCandidate` that
 * the database half has already assembled. No transaction, no clock, no Slack:
 * a rule's semantics are the thing most likely to surprise somebody at 9am
 * ("why did this not fire?"), and semantics that need a Postgres to exercise
 * are semantics nobody exercises.
 *
 * The filter is a jsonb column and this is what stops that being a licence.
 * `RoutingFilter` is `.strict()`, so a rule saved with `channel_id` (singular,
 * a plausible typo) is refused at the call that made it rather than silently
 * matching nothing for a fortnight.
 */
import type { RoutingFilter, SourceKind } from '@ocmgr/core';

export { RoutingFilter } from '@ocmgr/core';

/** Everything a rule may ask about one activity event, gathered once. */
export interface RoutingCandidate {
  /**
   * The event's tone label when it is sure (`toneIsSure`); null when it is
   * unjudged *or unclear*, so an unsure label never fires a tone rule.
   * `routingCandidate` applies the threshold in its query.
   */
  tone?: import('@ocmgr/core').ToneLabel | null;
  activityId: string;
  source: SourceKind;
  /** The connector's own type word: `message`, `issue_opened`, `topic_created`. */
  type: string;
  /**
   * When the thing happened, ISO 8601 — *not* when we heard about it.
   *
   * Read by `evaluateActivity`, not by `matchesRule`: it is what a rule is
   * held to when it decides whether an event predates it. See the backfill
   * guard there.
   */
  occurredAt: string;
  /**
   * When the *connection* this event arrived on was made, ISO 8601.
   *
   * The second anchor, and read by `evaluateActivity` for the same reason the
   * first one is: a source connected after a rule was written arrives with its
   * whole back catalogue, and the part of that catalogue which happens to
   * postdate the rule would otherwise be announced. Optional because matching
   * has no opinion about it — a candidate assembled by hand in a test is still
   * a valid thing to match.
   */
  connectionCreatedAt?: string;
  memberId: string;
  identityId: string;
  /** Slack's `C…`, from the event payload. */
  channelId?: string;
  /** Slack's channel name, without the `#`. */
  channelName?: string;
  /** Discourse's numeric category id, as a string. */
  categoryId?: string;
  /** Legacy category field (usually the slug) and the discovery label. */
  categoryName?: string;
  categoryDisplayName?: string;
  /** GitHub's `owner/name`. */
  repoName?: string;
  /** The member's tags, lowercased. */
  tags: string[];
  activityTags?: string[];
  organisationTags?: string[];
  /** Age of an unanswered, unhandled community root, in hours. */
  needsReplyAgeHours?: number;
  /** Whether the actor is one of the workspace's own. */
  team: boolean;
  /** Whether this is the actor's first activity on this source. */
  firstOnSource: boolean;
}

/** The rule fields matching cares about; the row carries more. */
export interface RoutingRuleMatcher {
  source?: SourceKind;
  /** Empty means every type. */
  eventTypes: readonly string[];
  filter: RoutingFilter;
}

const lower = (s: string): string => s.trim().toLowerCase();

/** `#support` and `support` are the same channel; `C0123` is its id. */
const channelKey = (s: string): string => lower(s).replace(/^#/, '');

/**
 * Does any of `wanted` name `candidates`?
 *
 * A clause is satisfied when *one* of its values matches *any* of the things
 * the event could be called — a Slack rule may have stored an id and the event
 * may only carry a name, or the other way about, and a rule that silently
 * matched nothing because the two halves spoke different dialects would be
 * indistinguishable from a rule that is working and has had nothing to say.
 */
function anyOf(
  wanted: readonly string[],
  candidates: readonly (string | undefined)[],
  key = lower,
): boolean {
  const have = new Set(candidates.filter((c): c is string => c !== undefined).map(key));
  return wanted.some((w) => have.has(key(w)));
}

/**
 * Whether a rule wants this event.
 *
 * Every clause a rule sets must hold: the clauses are an AND, and each list
 * within a clause is an OR. That is the shape people expect from every filter
 * UI they have ever used, and the alternative — a rule where adding a
 * repository broadened the match — is the one nobody predicts.
 */
export function matchesRule(rule: RoutingRuleMatcher, candidate: RoutingCandidate): boolean {
  if (rule.source !== undefined && rule.source !== candidate.source) return false;
  if (
    rule.filter.member !== undefined &&
    rule.filter.member.toLowerCase() !== candidate.memberId.toLowerCase()
  )
    return false;
  if (
    rule.eventTypes.length > 0 &&
    !rule.eventTypes.some((t) => lower(t) === lower(candidate.type))
  ) {
    return false;
  }
  const f = rule.filter;
  if (
    f.needs_reply &&
    !(
      candidate.needsReplyAgeHours !== undefined &&
      candidate.needsReplyAgeHours > f.needs_reply.after_hours
    )
  )
    return false;
  if (
    f.organisation_tags?.length &&
    !f.organisation_tags.some((tag) =>
      (candidate.organisationTags ?? []).some((id) => lower(id) === lower(tag)),
    )
  )
    return false;
  if (f.tone?.length && (candidate.tone == null || !f.tone.includes(candidate.tone))) return false;
  if (f.activity_tags?.length && !anyOf(f.activity_tags, candidate.activityTags ?? []))
    return false;
  if (f.not_team && candidate.team) return false;
  if (f.first_time_contributor && !candidate.firstOnSource) return false;
  if (
    f.channel_ids !== undefined &&
    f.channel_ids.length > 0 &&
    !anyOf(f.channel_ids, [candidate.channelId, candidate.channelName], channelKey)
  ) {
    return false;
  }
  if (
    f.category_ids !== undefined &&
    f.category_ids.length > 0 &&
    !anyOf(f.category_ids, [
      candidate.categoryId,
      candidate.categoryName,
      candidate.categoryDisplayName,
    ])
  ) {
    return false;
  }
  if (
    f.repo_names !== undefined &&
    f.repo_names.length > 0 &&
    !anyOf(f.repo_names, [candidate.repoName])
  ) {
    return false;
  }
  if (f.tags !== undefined && f.tags.length > 0) {
    const have = new Set(candidate.tags.map(lower));
    if (!f.tags.some((t) => have.has(lower(t)))) return false;
  }
  return true;
}

/**
 * The channel, category or repository an event happened in, out of its payload.
 *
 * One reader for every source rather than one per connector, for the same
 * reason `threadRefOf` is one function: a rule's `repo_names` clause has to
 * mean the same thing whether the row came from a backfill or a webhook, and a
 * convention each connector re-implements is a convention that diverges.
 *
 * Named keys only — never a scan of the blob. `payload` is where a connector
 * puts whatever it has, and on a workspace that has switched `store_message_text`
 * on that includes the text of the message. Reading `payload.channel` cannot
 * leak it; reading "the first string that looks like a channel" eventually can.
 */
export function locationOf(
  source: SourceKind,
  ref: string | null,
  payload: unknown,
): Pick<
  RoutingCandidate,
  'channelId' | 'channelName' | 'categoryId' | 'categoryName' | 'categoryDisplayName' | 'repoName'
> {
  const p = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<
    string,
    unknown
  >;
  const str = (k: string): string | undefined => {
    const v = p[k];
    if (typeof v === 'string' && v !== '') return v;
    if (typeof v === 'number') return String(v);
    return undefined;
  };
  if (source === 'slack') {
    // The export importer sets `ref` to `#name` and the payload to the id; the
    // Web API connector carries both. Taking the name from `ref` is what makes
    // a rule written against an export work unchanged against the API.
    const fromRef = ref?.startsWith('#') === true ? ref.slice(1) : undefined;
    const channelId = str('channel');
    const channelName = str('channel_name') ?? fromRef;
    return {
      ...(channelId !== undefined ? { channelId } : {}),
      ...(channelName !== undefined ? { channelName } : {}),
    };
  }
  if (source === 'discourse') {
    const categoryId = str('category_id');
    const categoryName = str('category');
    const categoryDisplayName = str('category_name');
    return {
      ...(categoryId !== undefined ? { categoryId } : {}),
      ...(categoryName !== undefined ? { categoryName } : {}),
      ...(categoryDisplayName !== undefined ? { categoryDisplayName } : {}),
    };
  }
  if (source === 'github') {
    const repoName = str('repo');
    return { ...(repoName !== undefined ? { repoName } : {}) };
  }
  return {};
}
