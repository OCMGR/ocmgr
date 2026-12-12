/**
 * A poll walk nothing else depends on.
 *
 * All of a piece's poll triggers commit in one transaction, so an uncaught throw
 * would discard every other walk's pages and cursors. Zoom's all-occurrences
 * walk is an opt-in on top of registrants and latest attendance: a token granted
 * before the opt-in, a failure reading a series, or a checkpoint past its bound
 * must cost that walk and nothing else. Required walks still fail the poll.
 *
 * A failed walk keeps its cursor, so it resumes where it stopped. Three outcomes:
 *
 * - A credential refusal holds nothing. The scope check runs before any request,
 *   so asking again each poll costs nothing, and a reconnect takes effect on the
 *   next poll rather than when a timer runs out.
 * - A rate limit waits for as long as the vendor asked, and is not a failure.
 * - Anything else waits for the walk's cadence, and the failure stays recorded.
 *
 * The hold key starts `ocmgr:due:` so that a config change, which clears those
 * keys, retries the walk straight away.
 *
 * The failure is recorded in `piece_states.last_error`, which setup status lists
 * under `warnings`. It never touches last-verify: that is the result of a real
 * check, and health, cutover evidence and the setup steps all read it.
 *
 * Zoom's two per-resource walks also skip what cannot be read so that it cannot
 * hold up what is behind it, and report it the same way. Zoom Events is a required
 * walk, so anything else it hits still fails the poll.
 */
import { ConnectorRateLimitError, PieceCredentialError } from '@ocmgr/core';
import { z } from 'zod';

const Hold = z.strictObject({ until: z.iso.datetime(), error: z.string().nullable() });

const MAX_RATE_LIMIT_HOLD_SECONDS = 86_400;

const holdKey = (name: string) => `ocmgr:due:${name}:held`;

export function isOptionalWalk(trigger: { recipe?: { walk?: string | undefined } | undefined }) {
  return trigger.recipe?.walk === 'zoom-webinar-instances';
}

/** The hold still in force for this walk, if any. */
export function heldWalk(store: Record<string, unknown>, name: string, now: Date) {
  const hold = Hold.safeParse(store[holdKey(name)]);
  if (!hold.success) return null;
  const until = new Date(hold.data.until);
  return until > now ? { until, error: hold.data.error } : null;
}

/** What a failed walk leaves behind: the message to record, and any hold to store. */
export function failedWalk(
  trigger: { name: string; cadence_minutes: number },
  error: unknown,
  now: Date,
): { message: string | null; until: Date | null; patch: Record<string, unknown> } {
  if (error instanceof PieceCredentialError)
    return { message: error.message, until: null, patch: {} };
  const limited = error instanceof ConnectorRateLimitError;
  const seconds = limited
    ? Math.max(1, Math.min(MAX_RATE_LIMIT_HOLD_SECONDS, error.retryAfterSeconds))
    : trigger.cadence_minutes * 60;
  const until = new Date(now.getTime() + seconds * 1000);
  // A fixed message and at most a status: never the error's own text, which can
  // carry a vendor's response.
  const status = (error as { status?: unknown } | null)?.status;
  const message = limited
    ? null
    : `Past webinar occurrences could not be read${
        typeof status === 'number' ? ` (HTTP ${status})` : ''
      }; registrants and latest attendance continue, and this retries on its own.`;
  return {
    message,
    until,
    patch: { [holdKey(trigger.name)]: { until: until.toISOString(), error: message } },
  };
}

const skipKey = (name: string) => `ocmgr:due:${name}:skipped`;
const Skips = z.strictObject({
  current: z.number().int(),
  last: z.number().int(),
  refusedCurrent: z.number().int().default(0),
  refusedLast: z.number().int().default(0),
  /** The last complete cycle: a kind of read was refused and never answered. */
  refusedAll: z.boolean().default(false),
});

/** The walks that skip what cannot be read, and report it through `walkSkipWarning`. */
export function walkSkipNoun(trigger: { recipe?: { walk?: string | undefined } | undefined }) {
  if (trigger.recipe?.walk === 'zoom-webinar-instances')
    return 'past webinar series or occurrences';
  return trigger.recipe?.walk === 'zoom-events' ? 'Zoom Events reports' : null;
}

/**
 * What the walk skipped: because Zoom no longer has it, or because Zoom refused it.
 * Kept for the cycle in progress and the last complete one, so the warning stays
 * between cycles and a new cycle does not blank it before reaching the same series
 * again. A cycle that was refused everything keeps its own wording until a later
 * cycle reads something, because that one may mean the grant lost access.
 */
export function walkSkipWarning(store: Record<string, unknown>, name: string, noun: string) {
  const skips = Skips.safeParse(store[skipKey(name)]);
  if (!skips.success) return null;
  const count = Math.max(skips.data.current, skips.data.last);
  const refused = Math.max(skips.data.refusedCurrent, skips.data.refusedLast);
  const said = [
    ...(skips.data.refusedAll
      ? [
          `Zoom refused every read of at least one kind of ${noun} in its last walk (HTTP 403, ${refused} in all), so the connection may have lost access: reconnect Zoom if this stays. Nothing was imported for them, and each walk asks again.`,
        ]
      : refused > 0
        ? [
            `${refused} ${noun} were refused by Zoom (HTTP 403) and skipped; the rest were still read, and each walk asks again.`,
          ]
        : []),
    ...(count > 0
      ? [
          `${count} ${noun} could not be found at Zoom (deleted, or not held yet) and were skipped; nothing was imported for them.`,
        ]
      : []),
  ];
  return said.length ? said.join(' ') : null;
}

export function noteWalkSkips(
  store: Record<string, unknown>,
  name: string,
  stats: Readonly<Record<string, number>>,
  finished: boolean,
) {
  const parsed = Skips.safeParse(store[skipKey(name)]);
  const skips = parsed.success
    ? parsed.data
    : { current: 0, last: 0, refusedCurrent: 0, refusedLast: 0, refusedAll: false };
  const total =
    skips.current +
    (stats.seriesUnavailable ?? 0) +
    (stats.occurrencesUnavailable ?? 0) +
    (stats.reportsUnavailable ?? 0);
  const refused =
    skips.refusedCurrent +
    (stats.seriesRefused ?? 0) +
    (stats.occurrencesRefused ?? 0) +
    (stats.reportsRefused ?? 0);
  const next = finished
    ? {
        current: 0,
        last: total,
        refusedCurrent: 0,
        refusedLast: refused,
        refusedAll: (stats.walkRefusedAll ?? 0) > 0,
      }
    : { ...skips, current: total, refusedCurrent: refused };
  if (next.current === 0 && next.last === 0 && next.refusedCurrent === 0 && next.refusedLast === 0)
    return parsed.success ? { ...store, [skipKey(name)]: null } : store;
  return { ...store, [skipKey(name)]: next };
}

/** A walk that ran leaves no hold behind. */
export function clearWalkHold(store: Record<string, unknown>, name: string) {
  return (store[holdKey(name)] ?? null) === null ? store : { ...store, [holdKey(name)]: null };
}
