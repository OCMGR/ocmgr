import {
  type ActivityEvent,
  adClickIds,
  adNetworkFrom,
  attributionFrom,
  type CommunityEvent,
  type ConnectorContext,
  compareInstants,
  type IdentityFragment,
  instantMillis,
} from '@ocmgr/core';
import { z } from 'zod';
import type { LumaConfig } from './config.js';

const time = z.iso.datetime({ offset: true });
// An explicit allowlist: Zod strips vendor extensions before any cursor or payload exists.
export const VendorEvent = z.object({
  id: z.string().min(1),
  name: z.string(),
  start_at: time,
  end_at: time.nullish(),
  timezone: z.string().nullish(),
  url: z.string().nullish(),
  // A string, not an enum: Luma adding a platform (Teams, say) must not fail
  // the page and every later poll. `communityEvent` maps the values Luma
  // documents and leaves any other value's venue unknown. Nullish for the
  // same reason: a null must not fail the page either.
  location_type: z.string().nullish(),
});
/**
 * The marketing parameters Luma saw on the registration URL, kept as the closed
 * attribution vocabulary. An ad click ID becomes its network's name here, before
 * any stored webhook copy exists. Reading its own output gives the same answer,
 * because a stored webhook is parsed again on replay. Never fails the guest.
 */
function marketing(raw: unknown) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const params = raw as Record<string, unknown>;
  const clickIds = adClickIds(params);
  const trimmed = (key: string) => {
    const value = params[key];
    // A template can copy the click ID into a UTM. That one is dropped too.
    if (typeof value !== 'string') return undefined;
    const label = value.trim();
    const copied = clickIds.some((id) => label === id || (id.length >= 8 && label.includes(id)));
    return copied ? undefined : label;
  };
  const read = attributionFrom({
    utmSource: trimmed('utm_source'),
    utmMedium: trimmed('utm_medium'),
    utmCampaign: trimmed('utm_campaign'),
    utmContent: trimmed('utm_content'),
    utmTerm: trimmed('utm_term'),
    adNetwork: adNetworkFrom(params) ?? params.ad_network,
  });
  if (!read) return null;
  return {
    ...(read.utmSource ? { utm_source: read.utmSource } : {}),
    ...(read.utmMedium ? { utm_medium: read.utmMedium } : {}),
    ...(read.utmCampaign ? { utm_campaign: read.utmCampaign } : {}),
    ...(read.utmContent ? { utm_content: read.utmContent } : {}),
    ...(read.utmTerm ? { utm_term: read.utmTerm } : {}),
    ...(read.adNetwork ? { ad_network: read.adNetwork } : {}),
  };
}
export const Guest = z.object({
  id: z.string().min(1),
  user_id: z.string().nullish(),
  user_email: z.string().nullish(),
  user_name: z.string().nullish(),
  user_first_name: z.string().nullish(),
  user_last_name: z.string().nullish(),
  // Carried through as Luma's word; a status Luma adds later is read, not
  // refused, and given no meaning of ours.
  approval_status: z.string(),
  registered_at: time.nullable(),
  invited_at: time.nullable(),
  joined_at: time.nullable(),
  event_tickets: z.array(z.object({ checked_in_at: time.nullable() })),
  attribution_params: z.unknown().transform(marketing).optional(),
});
export type Guest = z.infer<typeof Guest>;
/** Luma's documented online platforms, `unknown` (an unrecognised link) included. */
const ONLINE_LOCATION_TYPES = new Set([
  'zoom',
  'meet',
  'discord',
  'twitch',
  'twitter',
  'youtube',
  'unknown',
]);
export function communityEvent(raw: unknown): CommunityEvent {
  const e = VendorEvent.parse(raw);
  const location = e.location_type ?? null;
  return {
    externalId: e.id,
    threadRef: `luma:event:${e.id}`,
    title: e.name,
    startsAt: e.start_at,
    endsAt: e.end_at ?? null,
    timezone: e.timezone ?? null,
    // Luma's own definition (EventForManage.location_type): `offline` is in
    // person; an online event carries its platform, or `unknown` when Luma does
    // not recognise the meeting link (Teams, Webex, a custom URL); `missing` is
    // an event with no location set. So `unknown` is online and `missing`
    // leaves the venue unknown. A value Luma has not documented is not guessed
    // at: its venue is unknown. The platform column keeps Luma's word.
    venue:
      location === 'offline'
        ? 'in_person'
        : location !== null && ONLINE_LOCATION_TYPES.has(location)
          ? 'online'
          : 'unknown',
    platform: location,
    url: e.url ?? null,
    // Luma's event object has no cancellation flag; only `event.canceled` says
    // one was cancelled. So this `scheduled` means "not known to be cancelled",
    // and a stored cancellation stands.
    status: 'scheduled',
    cancellationKnown: false,
  };
}
/**
 * The key of one registration occurrence: the guest and the source's own
 * `registered_at`, normalised so a poll and a webhook that format the same
 * instant differently still agree. Different registered_at values retain
 * separate occurrences. Re-registration can reuse the original timestamp:
 * that case is indistinguishable from a duplicate in this snapshot. Never
 * invent a source registration time from delivery order.
 */
export function registrationKey(guest: Pick<Guest, 'id' | 'registered_at'>): string | null {
  return guest.registered_at
    ? `guest:${guest.id}:${new Date(instantMillis(guest.registered_at)).toISOString()}`
    : null;
}
export function checkedInAt(guest: Pick<Guest, 'event_tickets'>): string | undefined {
  return guest.event_tickets
    .flatMap((t) => (t.checked_in_at ? [t.checked_in_at] : []))
    .sort(compareInstants)[0];
}
export function parseGuest(
  ctx: ConnectorContext<LumaConfig>,
  event: CommunityEvent,
  raw: unknown,
): { fragments: IdentityFragment[]; activities: ActivityEvent[] } {
  const g = Guest.parse(raw);
  const checkIn = checkedInAt(g);
  // A host's invitation nobody answered is not a registration, and a host can
  // type any address: no identity, name or email exists for it at all.
  if (!g.registered_at && !checkIn && !g.joined_at) return { fragments: [], activities: [] };
  const identity = g.user_id || `guest:${g.id}`;
  const name = g.user_name || [g.user_first_name, g.user_last_name].filter(Boolean).join(' ');
  const fragments: IdentityFragment[] = [];
  for (const [field, value] of [
    ['name', name],
    ['email', g.user_email],
  ] as const) {
    if (value)
      fragments.push({
        source: 'luma',
        connectionId: ctx.connectionId,
        ingestRunId: ctx.ingestRunId,
        externalId: identity,
        field,
        value,
        observedAt: ctx.now(),
        verified:
          field === 'email' && ctx.config.trustEmails && !!g.user_id && g.invited_at === null,
      });
  }
  const activities: ActivityEvent[] = [];
  const registration = registrationKey(g);
  const from = g.attribution_params;
  const attribution = from
    ? attributionFrom({
        utmSource: from.utm_source,
        utmMedium: from.utm_medium,
        utmCampaign: from.utm_campaign,
        utmContent: from.utm_content,
        utmTerm: from.utm_term,
        adNetwork: from.ad_network,
      })
    : undefined;
  const add = (kind: 'registered' | 'attended', occurredAt: string, extra = {}) =>
    activities.push({
      source: 'luma',
      connectionId: ctx.connectionId,
      ingestRunId: ctx.ingestRunId,
      // Attendance is one fact per guest per event (the earliest check-in);
      // a registration is one fact per occurrence.
      externalId:
        kind === 'registered' && registration
          ? `${registration}:registered`
          : `guest:${g.id}:${kind}`,
      identityExternalId: identity,
      type: `event_${kind}`,
      occurredAt,
      ...(event.url ? { ref: event.url } : {}),
      ...(kind === 'registered' && attribution ? { attribution } : {}),
      payload: {
        title: event.title,
        event_id: event.externalId,
        thread_ref: event.threadRef,
        status: g.approval_status,
        ...extra,
      },
    });
  if (g.registered_at) add('registered', g.registered_at);
  if (checkIn || g.joined_at)
    add('attended', checkIn ?? (g.joined_at as string), {
      attendance_basis: checkIn ? 'checked_in' : 'joined_link',
    });
  return { fragments, activities };
}
