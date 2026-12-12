/**
 * Batched profile lookups over GraphQL: up to 100 logins per query, aliased
 * `u0..u99`. Logins that no longer exist (or are bots/orgs) resolve to `null`;
 * GraphQL reports them as per-alias `NOT_FOUND` errors alongside partial data.
 * Any other error is fatal for the batch: caching those logins as `null` would
 * silently strip profiles from every identity in it, so the page fails instead
 * and the run resumes from its cursor.
 *
 * The one exception is the token's scopes. `email` is the only field in the
 * query that needs `read:user`/`user:email`. Without those scopes, GitHub
 * answers the whole query with `INSUFFICIENT_SCOPES` and no data. A public
 * profile email is optional signal, so the batch is retried once without
 * `email` and the run continues with that field missing; the caller is told
 * through `EmailScopeState.warning()`, not through a throw.
 */
import type { GitHubClient, GraphqlError } from './client.js';
import type { Profile } from './fragments.js';

export const PROFILE_BATCH = 100;

/** Everything the query asks for except `email`, which is scope-gated. */
const PROFILE_FIELDS = `
  databaseId login name company location bio websiteUrl twitterUsername avatarUrl createdAt
  socialAccounts(first: 10) { nodes { provider url } }
`;

interface RawProfile {
  databaseId: number | null;
  login: string;
  name: string | null;
  email?: string | null;
  company: string | null;
  location: string | null;
  bio: string | null;
  websiteUrl: string | null;
  twitterUsername: string | null;
  avatarUrl: string | null;
  createdAt: string | null;
  socialAccounts: { nodes: Array<{ provider: string; url: string }> | null } | null;
}

export function profileQuery(logins: readonly string[], options: { email?: boolean } = {}): string {
  const fields = options.email === false ? PROFILE_FIELDS : `email ${PROFILE_FIELDS}`;
  const parts = logins.map(
    (login, i) => `u${i}: user(login: ${JSON.stringify(login)}) { ${fields} }`,
  );
  return `query { ${parts.join('\n')} }`;
}

/**
 * Distinct messages, in order, with a count for repeats. GitHub reports a scope
 * failure once per alias; without deduplication, a 100-login batch would repeat
 * the same sentence a hundred times.
 */
function summarise(errors: readonly GraphqlError[]): string {
  const counts = new Map<string, number>();
  for (const e of errors) counts.set(e.message, (counts.get(e.message) ?? 0) + 1);
  return [...counts].map(([message, n]) => (n > 1 ? `${message} (×${n})` : message)).join('; ');
}

export class GraphqlLookupError extends Error {
  constructor(readonly errors: readonly GraphqlError[]) {
    super(`GitHub GraphQL lookup failed: ${summarise(errors)}`);
    this.name = 'GraphqlLookupError';
  }
}

/** Per-alias errors that mean "this login is not a user", not "the query failed". */
function isMissingUser(e: GraphqlError): boolean {
  return e.type === 'NOT_FOUND' || /could not resolve to a user/i.test(e.message);
}

/**
 * The token cannot read `email`. GitHub types it `INSUFFICIENT_SCOPES`; the
 * message shape is checked too, because a proxy or an older API version can
 * send the same refusal untyped.
 */
function isEmailScopeError(e: GraphqlError): boolean {
  if (e.type === 'INSUFFICIENT_SCOPES') return /\bemail\b/i.test(e.message);
  return /not been granted the required scopes/i.test(e.message) && /\bemail\b/i.test(e.message);
}

/** Runs remembered at once; beyond this the oldest re-probes, which is only a cost. */
const MAX_TRACKED_RUNS = 16;

/**
 * Which ingest runs have tokens that cannot read `email`, so their next
 * batch skips the field instead of paying a refused request to rediscover it.
 *
 * One entry per run, not one slot. `githubConnector` is a module-level
 * singleton and ADR 0005 makes a backfill a singleton *per connection*, so a
 * worker can be draining two connections at once through this object. A single
 * slot keyed on "the current run" would have them overwrite each other: each
 * switch would reset the downgrade, so a scopeless token would re-probe on
 * every batch and `warning()` would lose the degradation from the report.
 * A run evicted from the map re-probes on its next batch.
 */
export class EmailScopeState {
  /** runId → the warning that run raised. Insertion-ordered, oldest evicted first. */
  private readonly downgraded = new Map<string, string>();

  /** Whether `email` may still be asked for on this run. */
  wantsEmail(runId: string): boolean {
    return !this.downgraded.has(runId);
  }

  downgrade(runId: string, reason: string): void {
    this.downgraded.set(runId, reason);
    while (this.downgraded.size > MAX_TRACKED_RUNS) {
      const oldest = this.downgraded.keys().next().value;
      if (oldest === undefined) break;
      this.downgraded.delete(oldest);
    }
  }

  /** The warning to put on the backfill page, or `null` while nothing degraded. */
  warning(runId: string): string | null {
    return this.downgraded.get(runId) ?? null;
  }
}

export interface FetchProfilesOptions {
  /** Shared across the pages of one run; omit and every batch asks for `email`. */
  emailScope?: EmailScopeState;
  /** Identifies the run for `emailScope`; defaults to a per-call scope. */
  runId?: string;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** Resolve profiles for `logins`; every login appears in the result, missing ones as `null`. */
export async function fetchProfiles(
  client: GitHubClient,
  logins: readonly string[],
  options: FetchProfilesOptions = {},
): Promise<Map<string, Profile | null>> {
  const out = new Map<string, Profile | null>();
  const unique = [...new Set(logins)];
  const scope = options.emailScope ?? new EmailScopeState();
  const runId = options.runId ?? 'default';
  for (let i = 0; i < unique.length; i += PROFILE_BATCH) {
    const batch = unique.slice(i, i + PROFILE_BATCH);
    let email = scope.wantsEmail(runId);
    let res = await client.graphql<Record<string, RawProfile | null>>(
      profileQuery(batch, { email }),
    );
    let fatal = res.errors.filter((e) => !isMissingUser(e));
    if (email && fatal.length > 0 && fatal.every(isEmailScopeError)) {
      const reason = `GitHub profile email is unavailable: ${summarise(fatal)}. The backfill continued without it; grant the token read:user (or user:email) to collect public profile emails.`;
      scope.downgrade(runId, reason);
      options.log?.('github: token cannot read profile email, continuing without it', {
        error: fatal[0]?.message,
      });
      email = false;
      res = await client.graphql<Record<string, RawProfile | null>>(
        profileQuery(batch, { email: false }),
      );
      fatal = res.errors.filter((e) => !isMissingUser(e));
    }
    if (fatal.length > 0 || res.data === null) {
      throw new GraphqlLookupError(fatal.length > 0 ? fatal : res.errors);
    }
    batch.forEach((login, j) => {
      const raw = res.data?.[`u${j}`] ?? null;
      if (raw === null || raw.databaseId === null) {
        out.set(login, null);
        return;
      }
      const rawEmail = raw.email ?? null;
      out.set(login, {
        databaseId: raw.databaseId,
        login: raw.login,
        name: raw.name,
        email: rawEmail === '' ? null : rawEmail,
        company: raw.company,
        location: raw.location,
        bio: raw.bio,
        websiteUrl: raw.websiteUrl === '' ? null : raw.websiteUrl,
        twitterUsername: raw.twitterUsername,
        avatarUrl: raw.avatarUrl,
        createdAt: raw.createdAt,
        socialAccounts: raw.socialAccounts?.nodes ?? [],
      });
    });
  }
  return out;
}
