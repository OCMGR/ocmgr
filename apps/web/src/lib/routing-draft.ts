import { filterText, text } from './search-text.js';

const tones = ['positive', 'neutral', 'negative', 'mixed'] as const;
export type Tone = (typeof tones)[number];
/** The Activity filters a rule cannot hold: the key in the URL, and what to call it. */
export const OMITTED_FILTERS = {
  tone: 'tone',
  title: 'title',
  date: 'dates',
  organisation: 'organization',
  'needs-a-reply': 'needs a reply',
  'started-by-member': 'started by the member',
  'contribution-filter': 'contributions only',
  'other-events-filter': 'other events only',
  'first-contributions': 'first contributions',
  'activity-tag-exclusions': 'hidden activity tags',
  'team-only': 'team only',
} as const;

function isDraftField(value: string | undefined): value is string {
  return value !== undefined && value.length <= 256;
}

/** A member id is a UUID; anything else in a URL is dropped, not sent to the API. */
export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/**
 * A UUID search param for a route's `validateSearch`. The router spreads a
 * route's validated keys over the raw URL's rather than replacing them, so a
 * malformed value has to be overwritten with `undefined`, not merely left out,
 * or the screen still reads it.
 */
export function uuidParam<K extends string>(
  search: Record<string, unknown>,
  key: K,
): { [P in K]?: string } {
  if (isUuid(search[key])) return { [key]: search[key].toLowerCase() } as { [P in K]?: string };
  return (key in search ? { [key]: undefined } : {}) as { [P in K]?: string };
}

/** Optional URL state is untrusted: discard malformed values, never reject the page. */
export function routingDraftSearch(search: Record<string, unknown>) {
  const source = text(search.source);
  const segment = text(search.segment);
  const type = filterText(search.type);
  const tag = filterText(search.tag);
  const actorTag = filterText(search.actor_tag);
  return {
    ...(isDraftField(source) ? { source } : {}),
    // Activity types have no length cap. Dropping one would match every event.
    ...(type !== undefined ? { type } : {}),
    ...(tones.includes(search.tone as Tone) ? { tone: search.tone as Tone } : {}),
    ...(isDraftField(tag) ? { tag } : {}),
    ...(isDraftField(actorTag) ? { actor_tag: actorTag } : {}),
    ...(isDraftField(segment) ? { segment } : {}),
    ...(isUuid(search.member) ? { member: search.member.toLowerCase() } : {}),
    ...(search.team === true ? { team: true as const } : {}),
    ...(typeof search.uncarried === 'string'
      ? {
          uncarried: search.uncarried
            .split(',')
            .filter((v) => Object.hasOwn(OMITTED_FILTERS, v))
            .join(','),
        }
      : {}),
  };
}
export function activityRoutingDraft(search: Record<string, unknown>) {
  const uncarried = [
    // Activity's "unclear" is a reading of the tone, not a label a rule can
    // match: dropping it silently would make the rule fire on every tone.
    search.tone !== undefined && !tones.includes(search.tone as Tone) && 'tone',
    search.title && 'title',
    (search.since || search.until) && 'date',
    search.organisation && 'organisation',
    search.reply && 'needs-a-reply',
    search.started && 'started-by-member',
    search.is_contribution === true && 'contribution-filter',
    search.is_contribution === false && 'other-events-filter',
    search.first && 'first-contributions',
    search.exclude_activity_tag && 'activity-tag-exclusions',
    search.team === 'only' && 'team-only',
  ]
    .filter(Boolean)
    .join(',');
  const draft = routingDraftSearch({ ...search, uncarried });
  return {
    search: { section: 'routing' as const, rule: 'new' as const, ...draft },
    label: Object.entries(draft).some(([key, value]) => key !== 'uncarried' && value !== undefined)
      ? 'Save as routing rule'
      : 'New routing rule',
  };
}
