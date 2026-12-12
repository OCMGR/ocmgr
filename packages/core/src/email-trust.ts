/**
 * Whether a connection, **as it is configured now**, lets an email sighting it
 * recorded stand as verified.
 *
 * `verified` on an email observation is what ADR 0006's deterministic
 * `verified_email` rule links on at 0.99, and observations are append-only
 * (ADR 0016). When a source's trust is withdrawn, stored sightings keep
 * `verified: true`. Without a read-time check, those flags would keep accounts
 * auto-linking on unconfirmed addresses. Vanilla, for example, reports every
 * address as confirmed when a forum does not require confirmation; its
 * `trustEmailConfirmed` flag therefore defaults off.
 *
 * Nothing is rewritten. The connector asks this function when it decides what
 * a new sighting claims, and the engine asks it again whenever it reads
 * sightings back for matching or enrichment, so a stored `verified: true`
 * counts only while the connection that recorded it would still say so. A
 * connection whose trust has not changed passes its stored flag through.
 *
 * Only decisions that follow from the connection's **configuration** can be
 * re-made here. A decision that depends on the source record itself (Slack's
 * per-account `is_stranger` / `is_invited_user`) is not carried by the
 * observation and stays as it was recorded.
 */
/**
 * The connection kinds whose email verification depends on a configuration
 * flag, and the flag. The TypeScript rule below and the engine's SQL predicate
 * (`verifiedSightingSql`) are both built from this table, so the matcher and
 * every SQL reader of `observations.verified` cannot disagree. A flag counts
 * only when it is the JSON value `true`.
 */
export const EMAIL_TRUST_FLAGS: ReadonlyArray<{ kind: string; flag: string }> = [
  // Vanilla's `emailConfirmed` defaults to true on every forum that does not
  // require confirmation; it is evidence only when the operator says so.
  { kind: 'vanilla', flag: 'trustEmailConfirmed' },
];

export function connectionTrustsEmailVerification(
  kind: string,
  config: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  const rule = EMAIL_TRUST_FLAGS.find((r) => r.kind === kind);
  return rule === undefined || config?.[rule.flag] === true;
}

/**
 * Sources whose verification is decided per account at ingest, from fields of
 * the source record that an observation does not keep (Slack export: whether
 * the account is the workspace's own signed-in member). Configuration cannot
 * re-decide those, so for them the **newest** sighting of an address on an
 * identity is the connector's current answer, and a re-import after a rule
 * change can supersede an older verified sighting.
 *
 * `whenUnset` covers rows without a `connector` selector: a `slack` row
 * without one is a Slack export (the registry's
 * `LEGACY_SOURCE_KINDS`).
 */
export const NEWEST_SIGHTING_SOURCES: ReadonlyArray<{
  kind: string;
  connector: string;
  whenUnset: boolean;
}> = [{ kind: 'slack', connector: 'slack-export', whenUnset: true }];

/** Whether the newest sighting of an address decides its verification on this connection. */
export function newestSightingDecides(
  kind: string,
  config: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  const selector = config?.connector;
  return NEWEST_SIGHTING_SOURCES.some(
    (r) =>
      r.kind === kind && (typeof selector === 'string' ? selector === r.connector : r.whenUnset),
  );
}

/** How one connection's stored email verifications are read. */
export interface EmailTrustPolicy {
  /** `connectionTrustsEmailVerification` for the connection. */
  trusted: boolean;
  /** `newestSightingDecides` for the connection. */
  newestDecides: boolean;
}

export function emailTrustPolicy(
  kind: string,
  config: Readonly<Record<string, unknown>> | null | undefined,
): EmailTrustPolicy {
  return {
    trusted: connectionTrustsEmailVerification(kind, config),
    newestDecides: newestSightingDecides(kind, config),
  };
}

/**
 * The effective `verified` of each of one identity's sightings, in order: the
 * stored flag, unless it is an email sighting and the connection no longer
 * trusts its verifications, or the newest-sighting rule applies and a newer
 * sighting of the same address on this identity is unverified.
 *
 * "Newer" is a later `observedAt`, or the same `observedAt` and a later
 * `insertedAt` (the row's `created_at`); with no `insertedAt`, a later
 * position in `sightings`. The tie matters because a Slack
 * export stamps a sighting with the profile's own `updated` time, so a
 * re-import of an unchanged profile carries the same instant as the import it
 * corrects. The engine's `verifiedSightingSql` is the same rule in SQL, with
 * `created_at` as the tie-break.
 *
 * `order`, when every sighting carries it, replaces both instants: the pair
 * `[observed_at, created_at]` as fixed-width UTC text to the microsecond,
 * compared as strings. Postgres keeps both columns to the microsecond and a
 * JavaScript `Date` keeps milliseconds, so two sightings from one statement
 * (`created_at` is `clock_timestamp()`) could tie here but be ordered in SQL.
 * The loader passes `order` to keep both readers consistent; a caller with
 * only ISO instants need not.
 */
export function effectiveEmailVerification(
  sightings: ReadonlyArray<{
    field: string;
    valueNorm: string;
    verified: boolean;
    observedAt: string;
    insertedAt?: string;
    order?: readonly [string, string];
  }>,
  policy: EmailTrustPolicy,
): boolean[] {
  const key = (o: { field: string; valueNorm: string }): string => `${o.field}\u0000${o.valueNorm}`;
  const precise = sightings.length > 0 && sightings.every((o) => o.order !== undefined);
  type Rank = readonly [number | string, number | string];
  const rank = (
    o: { observedAt: string; insertedAt?: string; order?: readonly [string, string] },
    index: number,
  ): Rank =>
    precise && o.order !== undefined
      ? o.order
      : [Date.parse(o.observedAt), o.insertedAt !== undefined ? Date.parse(o.insertedAt) : index];
  const later = (x: Rank, y: Rank): boolean => x[0] > y[0] || (x[0] === y[0] && x[1] > y[1]);
  const newestUnverified = new Map<string, Rank>();
  if (policy.newestDecides) {
    sightings.forEach((o, index) => {
      if (!isEmailField(o.field) || o.verified) return;
      const r = rank(o, index);
      const prev = newestUnverified.get(key(o));
      if (prev === undefined || later(r, prev)) newestUnverified.set(key(o), r);
    });
  }
  return sightings.map((o, index) => {
    if (!o.verified) return false;
    if (!isEmailField(o.field)) return true;
    if (!policy.trusted) return false;
    const u = newestUnverified.get(key(o));
    return u === undefined || !later(u, rank(o, index));
  });
}

/** The fields whose `verified` flag `connectionTrustsEmailVerification` governs. */
export function isEmailField(field: string): boolean {
  return field === 'email' || field === 'commit_email';
}
