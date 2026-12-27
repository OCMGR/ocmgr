import { useState } from 'react';
import type { Json200 } from '../api/client.js';
import { useSinkDeliveries, useSinks } from '../api/queries.js';
import { eventVerb } from '../lib/activity-types.js';
import { dayMonthYear, sourceName } from '../lib/language.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { grouped } from '../ui/Shell.js';

const message = (err: unknown): string =>
  err instanceof Error ? err.message : 'That did not go through.';
type Attempt = Json200<'list_delivery_attempts'>['attempts'][number];
// Local routine and hold receipts keep a legacy binary status even while a
// delivery is pending or skipped. Prefer the durable state when it is available.
export const attemptOutcome = (a: Attempt) =>
  a.code === 'held_uncertain' || a.code === 'outcome_unknown'
    ? 'unconfirmed'
    : (a.deliveryStatus ?? a.status);
type Live = { disabledAt?: string | null; archivedAt?: string | null };
// Disabled and archived destinations take no retries: a routine refuses one,
// and sending again would contradict the owner who switched delivery off.
export const destinationEnabled = (d: Live | undefined): boolean =>
  !!d && !d.disabledAt && !d.archivedAt;
// Even an archived sink still owes erasures and organization cleanup.
export function sinkAcceptsRetry(
  sink: { enabled: boolean; archivedAt?: string | null } | undefined,
  action: string | undefined,
) {
  return (
    !!sink && ((sink.enabled && !sink.archivedAt) || action === 'redact' || action === 'dissolve')
  );
}
const SKIPPED_SHOWN = 20;
// The start of SINK_ERASURE_CLOSED_ERROR: the row keeps the skipped status.
const CLOSED_ERASURE = 'Closed by an owner';

/** Each refused delivery's IDs and reason: what recovery and support ask for. */
export function SkippedDeliveries({ sinkId }: { sinkId: string }) {
  const name = useSinks(true).data?.sinks.find((s) => s.id === sinkId)?.name ?? sinkId;
  const [offset, setOffset] = useState(0);
  const page = useSinkDeliveries(sinkId, 'skipped', SKIPPED_SHOWN, undefined, offset);
  const skipped = page.data;
  if (page.isError) return <ErrorLine>{message(page.error)}</ErrorLine>;
  if (!skipped) return <p role="status">Loading skipped deliveries…</p>;
  return (
    <section aria-label="Skipped deliveries" className="flex flex-col gap-3 text-base">
      <h3 className="text-section font-semibold break-all">{name}</h3>
      {skipped.deliveries.length === 0 && <p>No skipped deliveries on this page.</p>}
      <ul className="flex flex-col gap-2">
        {skipped.deliveries.map((delivery) => (
          <li key={delivery.id} className="border-b border-rule pb-2 text-fine">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 font-mono break-all">
              <dt className="font-sans text-muted">Skipped</dt>
              <dd>{dayMonthYear(delivery.updatedAt ?? delivery.createdAt)}</dd>
              <dt className="font-sans text-muted">Delivery</dt>
              <dd>{delivery.id}</dd>
              {delivery.memberId && (
                <>
                  <dt className="font-sans text-muted">Member</dt>
                  <dd>{delivery.memberId}</dd>
                </>
              )}
              {delivery.activityId && (
                <>
                  <dt className="font-sans text-muted">Activity</dt>
                  <dd>{delivery.activityId}</dd>
                </>
              )}
              {delivery.organisationId && (
                <>
                  <dt className="font-sans text-muted">Organization</dt>
                  <dd>{delivery.organisationId}</dd>
                </>
              )}
            </dl>
            {delivery.lastError?.startsWith(CLOSED_ERASURE) && (
              <p className="mt-1 font-semibold text-ink">Closed</p>
            )}
            {delivery.lastError && (
              <p className="mt-1 break-words text-muted">{delivery.lastError}</p>
            )}
          </li>
        ))}
      </ul>
      <div className="flex items-center gap-3 text-fine">
        {offset > 0 && <Control onClick={() => setOffset(offset - SKIPPED_SHOWN)}>Newer</Control>}
        {skipped.deliveries.length > 0 && (
          <span>
            {skipped.deliveries.length === 1
              ? offset + 1
              : `${offset + 1}–${offset + skipped.deliveries.length}`}{' '}
            of {grouped(skipped.total)}
          </span>
        )}
        {offset + SKIPPED_SHOWN < skipped.total && (
          <Control onClick={() => setOffset(offset + SKIPPED_SHOWN)}>Older</Control>
        )}
      </div>
    </section>
  );
}

/** The log's status words, as **Recent events** shows them. */
export const EVENT_STATUS: Record<string, string> = {
  published: 'Published',
  pending: 'Waiting',
  failed: 'Failed',
  unpublished: 'Not sent',
};

/** Changed fields whose stored name is not the word for them. */
const CHANGED_WORDS: Record<string, string> = {
  activity_90d: '90-day activity',
  first_seen: 'first seen',
  last_seen: 'last seen',
  exclusion: 'visibility',
};

const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

/**
 * A sentence for an event, from fields its payload actually carries — a
 * display name, a segment's name, an organisation's name. Nothing is invented:
 * a payload with none of them gets no sentence, and the topic stands alone.
 */
export function eventSummary(topic: string, payload: Record<string, unknown>): string | undefined {
  const profile = (payload.profile ?? {}) as Record<string, unknown>;
  const who = text(profile.name);
  const changed = Array.isArray(payload.changed)
    ? payload.changed
        .filter((c): c is string => typeof c === 'string')
        .map((c) => CHANGED_WORDS[c] ?? c.replaceAll('_', ' '))
        .join(', ')
    : '';
  const segment = text(payload.segment_name);
  const org = text(payload.name);
  const source = text(payload.source);
  switch (topic) {
    case 'member.created':
      return who && `${who} joined`;
    case 'member.merged':
      return who && `${who} merged`;
    case 'member.updated':
      return who ? `${who} changed ${changed || 'their record'}` : changed && `Changed ${changed}`;
    case 'segment.member_entered':
      return segment && (who ? `${who} entered ${segment}` : `Entered ${segment}`);
    case 'segment.member_left':
      return segment && (who ? `${who} left ${segment}` : `Left ${segment}`);
    case 'organisation.created':
      return org && `${org} appeared`;
    case 'organisation.updated':
      return org && `${org} changed${changed ? ` ${changed}` : ''}`;
    case 'organisation.dissolved':
      return org && `${org} dissolved`;
    case 'member.tagged':
      return text(payload.tag_name) && `Tagged ${text(payload.tag_name)}`;
    case 'member.untagged':
      return text(payload.tag_name) && `Untagged ${text(payload.tag_name)}`;
    case 'identity.created':
      return source && `New ${sourceName(source)} account`;
    case 'activity.created':
      return (
        text(payload.ref) ??
        [text(payload.type) && eventVerb(String(payload.type)), source && sourceName(source)]
          .filter(Boolean)
          .join(' · ')
      );
    case 'activity.tagged':
      return text(payload.tag_name) && `Tagged ${text(payload.tag_name)}`;
    case 'import.completed':
      return source && sourceName(source);
    case 'connection.unhealthy':
      return text(payload.reason);
    default:
      return undefined;
  }
}
