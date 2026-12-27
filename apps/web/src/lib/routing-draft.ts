const tones = ['positive', 'neutral', 'negative', 'mixed'] as const;
export type Tone = (typeof tones)[number];
const omitted = [
  'tone',
  'title',
  'date',
  'organisation',
  'needs-a-reply',
  'started-by-member',
  'contribution-filter',
  'first-contributions',
  'activity-tag-exclusions',
  'team-only',
] as const;
/*
 * The router reads each raw value as JSON, so a hand-typed `?tag=2024` is the
 * number 2024: still the text somebody typed, and kept as that text.
 */
const text = (raw: unknown) => {
  const value =
    typeof raw === 'number' && Number.isFinite(raw)
      ? String(raw)
      : typeof raw === 'boolean'
        ? String(raw)
        : raw;
  return typeof value === 'string' && value.trim() && value.length <= 256 ? value : undefined;
};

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
  return {
    ...(text(search.source) ? { source: text(search.source) } : {}),
    ...(text(search.type) ? { type: text(search.type) } : {}),
    ...(tones.includes(search.tone as Tone) ? { tone: search.tone as Tone } : {}),
    ...(text(search.tag) ? { tag: text(search.tag) } : {}),
    ...(text(search.actor_tag) ? { actor_tag: text(search.actor_tag) } : {}),
    ...(text(search.segment) ? { segment: text(search.segment) } : {}),
    ...(isUuid(search.member) ? { member: search.member.toLowerCase() } : {}),
    ...(search.team === true ? { team: true as const } : {}),
    ...(typeof search.uncarried === 'string'
      ? {
          uncarried: search.uncarried
            .split(',')
            .filter((v) => omitted.includes(v as (typeof omitted)[number]))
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
    search.is_contribution !== undefined && 'contribution-filter',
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
