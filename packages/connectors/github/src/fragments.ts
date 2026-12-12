/**
 * Turn GitHub objects into `IdentityFragment`s. A GitHub identity's external id
 * is the numeric user id (stable across renames); `handle` carries the login.
 *
 * References from the bio, website slot, Twitter field and linked social
 * accounts are `xref`/`url`: claims the account makes about itself, which core's
 * deterministic rule may act on. References from issue or comment bodies
 * must be `xref_mention`, not `xref`: prose names other people, and a reference
 * to someone else's profile that scores as a self-claim merges the two.
 */
import {
  type ConnectorContext,
  decodeGithubNoreply,
  type IdentityFragment,
  isGithubNoreply,
  normaliseEmail,
  profileRef,
  profileRefFromUrl,
} from '@ocmgr/core';

/** The user object as REST endpoints embed it. */
export interface RestUser {
  id: number;
  login: string;
  avatar_url?: string;
  html_url?: string;
  type?: string;
}

/**
 * Only human accounts become identities. REST embeds carry `type`
 * (`User | Organization | Bot | Mannequin`); GraphQL embeds do not, but bot
 * logins always end in `[bot]`.
 */
export function isHumanUser(u: Pick<RestUser, 'login' | 'type'>): boolean {
  if (u.type !== undefined && u.type !== 'User') return false;
  return !u.login.endsWith('[bot]');
}

/**
 * A GitHub noreply address decoded to what it carries: the login and, in the
 * `ID+login@` form, the numeric user id. The id is stable across renames but
 * a commit author supplied this address. A provisional author does not own
 * the numeric id or the login merely because the address names them.
 *
 * Core owns "is this a noreply address, and whose login is it"; only the
 * numeric prefix is read here, so the two cannot drift apart.
 */
export function decodeNoreply(email: string): { id: number | null; login: string } | null {
  const login = decodeGithubNoreply(email);
  if (login === null) return null;
  const prefix = /^(\d+)\+/.exec(email.trim().toLowerCase())?.[1];
  const id = prefix === undefined ? null : Number.parseInt(prefix, 10);
  return { id: id !== null && Number.isSafeInteger(id) && id > 0 ? id : null, login };
}

/** What the GraphQL batch lookup returns per login. */
export interface Profile {
  databaseId: number;
  login: string;
  name: string | null;
  email: string | null;
  company: string | null;
  location: string | null;
  bio: string | null;
  websiteUrl: string | null;
  twitterUsername: string | null;
  avatarUrl: string | null;
  createdAt: string | null;
  socialAccounts: Array<{ provider: string; url: string }>;
}

export function userExternalId(id: number): string {
  return String(id);
}

type Ctx = Pick<ConnectorContext, 'connectionId' | 'ingestRunId'> & { now(): string };

function fragment(
  ctx: Ctx,
  externalId: string,
  field: IdentityFragment['field'],
  value: string | null | undefined,
  options: { verified?: boolean; observedAt?: string } = {},
): IdentityFragment | null {
  if (value === null || value === undefined) return null;
  const v = value.trim();
  if (v.length === 0) return null;
  return {
    source: 'github',
    connectionId: ctx.connectionId,
    externalId,
    field,
    value: v,
    verified: options.verified ?? false,
    observedAt: options.observedAt ?? ctx.now(),
    ingestRunId: ctx.ingestRunId,
  };
}

function present(list: (IdentityFragment | null)[]): IdentityFragment[] {
  return list.filter((f): f is IdentityFragment => f !== null);
}

/** A URL from a bio/profile: a known platform becomes an `xref`, anything else a `url`. */
function urlFragment(ctx: Ctx, externalId: string, raw: string | null): IdentityFragment | null {
  if (raw === null) return null;
  const ref = profileRefFromUrl(raw);
  if (ref === null) return null;
  if (ref.platform === 'site') return fragment(ctx, externalId, 'url', raw);
  return fragment(ctx, externalId, 'xref', ref.ref);
}

/** Fragments every REST embed can supply: login, own profile URL, avatar. */
export function userFragments(ctx: Ctx, user: RestUser): IdentityFragment[] {
  const id = userExternalId(user.id);
  return present([
    fragment(ctx, id, 'handle', user.login),
    fragment(ctx, id, 'profile_url', user.html_url ?? `https://github.com/${user.login}`),
    fragment(ctx, id, 'avatar_url', user.avatar_url),
  ]);
}

/**
 * Fragments from the GraphQL profile. The public email is `verified`: GitHub's
 * public-email selector only offers addresses the account has already confirmed,
 * so the source itself has proved ownership. Commit-trailer addresses are a
 * different matter — anyone can write anything into `user.email` locally — and
 * are emitted as unverified `commit_email` by `commitAuthorFragments`.
 *
 * `joined_at` means "started being part of this community". GitHub's
 * `createdAt` is the day somebody opened a GitHub account, which can be years
 * before they touch the org being ingested. Pairing it with a Slack join date
 * would compare different events, and clustered account birthdays could make
 * the mass-window guard suppress unrelated matching evidence.
 *
 * Without `joined_at`, `identityStart` in `packages/core/src/activity.ts` falls
 * back to the identity's first activity in this community.
 */
export function profileFragments(ctx: Ctx, p: Profile): IdentityFragment[] {
  const id = userExternalId(p.databaseId);
  const out = present([
    fragment(ctx, id, 'handle', p.login),
    fragment(ctx, id, 'profile_url', `https://github.com/${p.login}`),
    fragment(ctx, id, 'name', p.name),
    fragment(ctx, id, 'email', p.email, { verified: true }),
    fragment(ctx, id, 'company', p.company?.replace(/^@/, '') ?? null),
    // GitHub's location is free text; core normalises it and compares as a city.
    fragment(ctx, id, 'location_city', p.location),
    fragment(ctx, id, 'bio', p.bio),
    fragment(ctx, id, 'avatar_url', p.avatarUrl),
    urlFragment(ctx, id, p.websiteUrl),
    p.twitterUsername !== null
      ? fragment(ctx, id, 'xref', profileRef('twitter', p.twitterUsername))
      : null,
  ]);
  for (const s of p.socialAccounts) out.push(...present([urlFragment(ctx, id, s.url)]));
  return out;
}

export interface CommitAuthor {
  /** The GitHub user GitHub resolved the commit to, if any. */
  user: RestUser | null;
  name: string | null;
  email: string | null;
  date: string;
}

export interface CommitAuthorResult {
  /** Identity the commit belongs to on this connection. */
  externalId: string;
  fragments: IdentityFragment[];
  /** Values stated in an unattached commit's noreply address, for inspection. */
  unresolvedLogin: string | null;
  unresolvedId: number | null;
}

/**
 * Commit authors: a resolved user gets its commit email (or, for a noreply
 * address, an explicit login reference). An unresolved author stays under
 * a provisional key, separate from accounts returned by GitHub. A public
 * profile lookup for that login cannot verify who authored the commit.
 */
export function commitAuthorFragments(
  ctx: Ctx,
  author: CommitAuthor,
  commitId?: string,
): CommitAuthorResult | null {
  const at = { observedAt: author.date };
  const email = author.email === null ? null : normaliseEmail(author.email);
  const noreply = email === null ? null : decodeNoreply(email);

  if (author.user !== null) {
    if (!isHumanUser(author.user)) return null;
    const id = userExternalId(author.user.id);
    const fragments = userFragments(ctx, author.user);
    if (email !== null) {
      if (noreply !== null) {
        // Only when the address names the account GitHub resolved the commit
        // to. A noreply address carries the login the author had *when they
        // committed*, and GitHub releases a login when its owner renames or
        // leaves, so a stale one can belong to somebody else today. Emitting it
        // would put a reference to a stranger's profile on this identity, and
        // core's deterministic rule links "X references what Y is" at 0.99 —
        // it would read as a fact and merge two people. Only the login GitHub
        // attributes to the commit's attached account is confirmed.
        if (noreply.login.toLowerCase() === author.user.login.toLowerCase()) {
          fragments.push(
            ...present([fragment(ctx, id, 'xref', profileRef('github', noreply.login), at)]),
          );
        }
      } else {
        fragments.push(...present([fragment(ctx, id, 'commit_email', email, at)]));
      }
    }
    return { externalId: id, fragments, unresolvedLogin: null, unresolvedId: null };
  }

  if (email === null) return null;
  // A GitHub App's own noreply address (`49699333+dependabot[bot]@…`). Core
  // does not decode it — `[` is not a login character — so without this it
  // would become an email-keyed "person" when GitHub did not attach the app.
  if (/\[bot\]@users\.noreply\.github\.com$/.test(email)) return null;
  if (noreply !== null) {
    // Preserve managed-user authors' address keys so reimports keep the same
    // identity even when their noreply login is recognised.
    const id = noreply.login.includes('_')
      ? `email:${email}`
      : noreply.id !== null
        ? `noreply:${noreply.id}+${noreply.login}`
        : `login:${noreply.login}`;
    return {
      externalId: id,
      fragments: present([
        fragment(ctx, id, 'xref_mention', profileRef('github', noreply.login), at),
        fragment(ctx, id, 'name', author.name, at),
      ]).map((f) => (commitId ? { ...f, originActivityExternalId: commitId } : f)),
      unresolvedLogin: noreply.login,
      unresolvedId: noreply.id,
    };
  }
  const id = `email:${email}`;
  return {
    externalId: id,
    fragments: present([
      fragment(ctx, id, 'commit_email', email, at),
      fragment(ctx, id, 'name', author.name, at),
    ]),
    unresolvedLogin: null,
    unresolvedId: null,
  };
}

export { isGithubNoreply };
