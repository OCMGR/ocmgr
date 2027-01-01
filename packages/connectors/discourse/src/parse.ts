/**
 * Discourse payloads → `IdentityFragment`s and `ActivityEvent`s.
 *
 * A Discourse identity's external id is the numeric user id: usernames can be
 * changed by staff and by the member, ids cannot. `handle` carries the username.
 *
 * Every reference here is profile-sourced — the bio, the website slot, a custom
 * user field, a linked login provider — so it is an `xref`/`url`: a claim the
 * account makes about itself, which core's deterministic rule may act on. The
 * one exception is `postReferences`, which reads a post *body* and therefore
 * emits `xref_mention`: prose names other people, and a reference to someone
 * else's profile that scores as a self-claim merges the two.
 */

import type { ActivityEvent, ConnectorContext, IdentityFragment } from '@ocmgr/core';
import {
  canonicalUrl,
  githubIdRef,
  isAllDigits,
  isRoleMailbox,
  normaliseEmail,
  profileRef,
  profileRefFromUrl,
  providerTimestamp,
  ssoReference,
  transientBody,
  urlKey,
} from '@ocmgr/core';
import type { DiscourseCategoryRef } from './config.js';
import { markdownUrls } from './markdown-urls.js';

type Ctx = Pick<ConnectorContext, 'connectionId' | 'ingestRunId'> & { now(): string };

// ---------------------------------------------------------------------------
// Payload shapes
// ---------------------------------------------------------------------------

/**
 * A row of `/admin/users/list/{query}.json` (`AdminUserListSerializer`).
 *
 * `email` and `secondary_emails` are present only when the call passed
 * `show_emails=true` *and* the key's `Api-Username` can check emails — i.e. the
 * key impersonates an admin. Without that they are simply absent, which is the
 * scope degradation `verify` reports.
 */
export interface DiscourseAdminUser {
  id: number;
  username: string;
  name?: string | null;
  email?: string | null;
  secondary_emails?: string[] | null;
  avatar_template?: string | null;
  title?: string | null;
  created_at?: string | null;
  last_seen_at?: string | null;
  trust_level?: number | null;
  /** Discourse's own word for "the account has been activated". See `emailVerification`. */
  active?: boolean;
  /** Invented by Discourse from an incoming mail header; nobody has ever signed in. */
  staged?: boolean;
  admin?: boolean;
  moderator?: boolean;
  approved?: boolean;
  suspended_at?: string | null;
  suspended_till?: string | null;
  silenced_till?: string | null;
  /** Only on `/admin/users/{id}.json`, and only when Discourse chose to send it. */
  associated_accounts?: Array<{ name?: string; description?: string }> | null;
  /** `/admin/users/{id}.json`, admin key only: provider name → provider uid. */
  external_ids?: Record<string, string | number> | null;
  single_sign_on_record?: {
    external_id?: string | number | null;
    external_username?: string | null;
    external_email?: string | null;
    external_name?: string | null;
  } | null;
  user_fields?: Record<string, unknown> | null;
  groups?: Array<{ id?: number; name?: string }> | null;
}

/** The `user` object of `/u/{username}.json` (`UserSerializer`). */
export interface DiscourseProfile {
  id: number;
  username: string;
  name?: string | null;
  avatar_template?: string | null;
  title?: string | null;
  created_at?: string | null;
  trust_level?: number | null;
  bio_raw?: string | null;
  bio_excerpt?: string | null;
  website?: string | null;
  website_name?: string | null;
  location?: string | null;
  user_fields?: Record<string, unknown> | null;
}

interface CategoryFields {
  category_id?: number | null;
  category_slug?: string | null;
  category_name?: string | null;
}

/** A topic as a topic list serialises it (`TopicListItemSerializer`). */
export interface DiscourseTopic extends CategoryFields {
  id: number;
  title?: string | null;
  slug?: string | null;
  created_at?: string | null;
  posts_count?: number | null;
  like_count?: number | null;
  views?: number | null;
  posters?: Array<{
    description?: string | null;
    extras?: string | null;
    user_id?: number | null;
    user?: { id?: number; username?: string; name?: string | null } | null;
  }> | null;
}

/** A post as `/posts.json` and the `post_created` webhook serialise it. */
export interface DiscoursePost extends CategoryFields {
  id: number;
  user_id?: number | null;
  username?: string | null;
  name?: string | null;
  created_at?: string | null;
  post_number?: number | null;
  reply_to_post_number?: number | null;
  post_type?: number | null;
  topic_id?: number | null;
  topic_slug?: string | null;
  topic_title?: string | null;
  raw?: string | null;
  cooked?: string | null;
  reply_count?: number | null;
  hidden?: boolean;
  deleted_at?: string | null;
}

// ---------------------------------------------------------------------------
// Fragments
// ---------------------------------------------------------------------------

export function userExternalId(id: number): string {
  return String(id);
}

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
    source: 'discourse',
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

/**
 * Only human accounts become identities. Discourse settles this itself:
 * `User.human_user_id?(id)` is `id > 0`, and every seeded bot — `system` (-1),
 * `discobot` (-2), the automation and AI bots below them — has a non-positive
 * id. There is no flag to read and no name to match; the sign of the id *is*
 * the rule.
 */
export function isPerson(user: { id?: unknown }): boolean {
  return typeof user.id === 'number' && Number.isFinite(user.id) && user.id > 0;
}

/**
 * An avatar URL from Discourse's `avatar_template`, which is a *path template*
 * with a literal `{size}` placeholder, not a URL. It is site-relative for
 * locally stored avatars and absolute for Gravatar and CDN-hosted ones, so the
 * base is only prepended when it is relative.
 */
export function avatarUrl(template: string | null | undefined, baseUrl: string): string | null {
  if (typeof template !== 'string' || template.trim().length === 0) return null;
  const sized = template.trim().replace('{size}', '288');
  if (/^https?:\/\//i.test(sized)) return sized;
  return `${baseUrl}${sized.startsWith('/') ? sized : `/${sized}`}`;
}

export interface EmailVerification {
  /** What the `email` fragment's `verified` flag should be. */
  verified: boolean;
  /** Why, in one token, for the run log. */
  reason:
    | 'no_email'
    | 'activated'
    | 'not_activated'
    | 'unknown_activation'
    | 'staged'
    | 'role_mailbox'
    | 'not_a_person'
    | 'secondary';
}

/**
 * Whether a Discourse address may carry `verified: true` — the flag that lets
 * ADR 0006's deterministic `verified_email` rule link this identity to another
 * source at 0.99 without a human. The Slack connector had to state its standard
 * (`api-parse.ts`, `emailVerification`); this is Discourse's, and Discourse
 * gives a *different* set of facts, so the rule is different.
 *
 * ## What Discourse actually tells us
 *
 * Discourse knows perfectly well whether an address is confirmed —
 * `User#email_confirmed?` is `email_tokens.where(email:, confirmed: true).exists?
 * || email_tokens.empty? || single_sign_on_record.external_email == email` — and
 * **it serialises none of it**. No admin endpoint returns a per-address
 * confirmation flag. So the rule has to be built from the two booleans the
 * admin user serialiser does send.
 *
 * - **`active`** is Discourse's record that the account was activated. The only
 *   ordinary way an account becomes active is `User#activate`, which mints a
 *   signup `EmailToken` and confirms it — i.e. somebody followed the link sent
 *   to that address. Discourse Connect and invitations create accounts active
 *   because the IdP or the inviter asserted the address, and an admin can click
 *   "Activate" for the same reason. All three are *the forum asserting that the
 *   address belongs to this account*, which is exactly the standard already
 *   applied to a Slack workspace address and a GitHub public profile email.
 *   `active: false` is the opposite and is decisive: the confirmation mail went
 *   out and nobody clicked it. **`active` absent is a third case**, and it is
 *   not the second one: `WebHookUserSerializer` does not always carry the flag,
 *   so a webhook payload can arrive saying nothing about activation at all.
 *   That is `unknown_activation` — unverified, like `not_activated`, because
 *   nothing proved the address, but recorded under its own token so the run log
 *   does not assert a failed confirmation that never happened. The consequence
 *   is visible and deliberate: an address first seen through `user_created` is
 *   unverified until a backfill reads the same row off the admin list, which is
 *   the safe direction and is asserted in `webhook.test.ts`.
 * - **`staged`** disqualifies regardless. A staged user is not a member at all:
 *   Discourse invents one when mail arrives from an address that has no
 *   account, so the row is *an address that appeared in a mail header*, with a
 *   generated username and no sign-in ever. Discourse itself treats them as a
 *   separate class — `AdminUserListSerializer#include_email?` hands a staged
 *   user's address to any staff member without `show_emails`, because there is
 *   no account whose privacy it could be. A staged row is also frequently
 *   `active`, so this test has to come first.
 * - **Role mailboxes are never verified.** `info@`, `support@`, `hello@` are
 *   shared, so a deterministic link on one merges everybody who answers it.
 *   ADR 0006's `emailGuard` already refuses them at the rule, but `verified` is
 *   read elsewhere too — survivorship, the review card — and a fragment should
 *   not claim a verification the address cannot support.
 * - **Secondary addresses are never verified.** `secondary_emails` is a flat
 *   list of strings with no per-address status, and an admin can add one to
 *   somebody's account directly. They are still emitted, as unverified `email`
 *   observations, so they block and score; they simply may not auto-link.
 *
 * ## Where this is wrong, and why it is still the right rule
 *
 * An admin who clicks "Activate" on an account whose address was never
 * confirmed produces `active: true` on an unproven address. That is the same
 * exposure Slack's `workspace_account` branch carries for an SSO-provisioned
 * address, and it is bounded the same way: it takes a staff member deliberately
 * vouching for the account. The alternative — treating every address on a forum
 * as unverified — is the export-only Slack outcome, where a workspace has no
 * deterministic tier at all and every duplicate goes to review.
 */
export function emailVerification(
  user: DiscourseAdminUser,
  options: { secondary?: boolean } = {},
): EmailVerification {
  // A secondary address is never verified whatever else is true, so it answers
  // before anything is read off the primary — the caller is asking about a
  // different address than `user.email`, and reporting `no_email` for it
  // because the account happens to have no primary would be a lie about which
  // address was judged.
  if (options.secondary === true) return { verified: false, reason: 'secondary' };
  const raw = user.email;
  const email = typeof raw === 'string' ? normaliseEmail(raw) : null;
  if (email === null) return { verified: false, reason: 'no_email' };
  if (isRoleMailbox(email)) return { verified: false, reason: 'role_mailbox' };
  if (!isPerson(user)) return { verified: false, reason: 'not_a_person' };
  if (user.staged === true) return { verified: false, reason: 'staged' };
  if (user.active === undefined) return { verified: false, reason: 'unknown_activation' };
  if (user.active !== true) return { verified: false, reason: 'not_activated' };
  return { verified: true, reason: 'activated' };
}

/**
 * When the source last stated this profile. Discourse's user payloads carry no
 * `updated_at`, so there is nothing better than the ingest clock — unlike Slack,
 * whose `updated` epoch lets a stale export be ranked below a fresh reading.
 * `created_at` is deliberately *not* used: it is when the account was made, not
 * when the forum last said this about it.
 */

export interface UserFragmentOptions {
  /** Forum root, for absolute avatar and profile URLs. */
  baseUrl: string;
}

/**
 * Fragments from an admin user row: the identity's own handle, name, profile
 * URL, avatar, title, join date and addresses.
 *
 * `joined_at` **is** emitted here, unlike the GitHub connector's `createdAt`
 *. The difference is what the date means: a GitHub account
 * birthday is when somebody first used GitHub, years before they touched the
 * org being ingested, whereas a Discourse account is created *on this forum* —
 * the community being ingested is the whole of what the account is for. So it
 * is a real arrival date and the temporal signal may use it.
 */
export function userFragments(
  ctx: Ctx,
  user: DiscourseAdminUser,
  options: UserFragmentOptions,
): IdentityFragment[] {
  const id = userExternalId(user.id);
  const verdict = emailVerification(user);
  const out = present([
    fragment(ctx, id, 'handle', user.username),
    fragment(ctx, id, 'name', user.name),
    fragment(ctx, id, 'profile_url', `${options.baseUrl}/u/${user.username}`),
    fragment(ctx, id, 'email', user.email, { verified: verdict.verified }),
    fragment(ctx, id, 'title', user.title),
    fragment(ctx, id, 'avatar_url', avatarUrl(user.avatar_template, options.baseUrl)),
    fragment(
      ctx,
      id,
      'joined_at',
      providerTimestamp(user.created_at) ? user.created_at : undefined,
    ),
  ]);
  for (const secondary of user.secondary_emails ?? []) {
    if (typeof secondary !== 'string') continue;
    out.push(...present([fragment(ctx, id, 'email', secondary, { verified: false })]));
  }
  return out;
}

/**
 * Fragments from `/u/{username}.json`: the free-text profile slots, which are
 * where a forum member writes down who else they are.
 *
 * `website` is the single most valuable field on a Discourse profile — it is a
 * URL the member typed about themselves, so a github.com/twitter.com/linkedin.com
 * link there becomes an `xref` the deterministic rule can act on, and anything
 * else becomes a `url` that still blocks and scores.
 */
export function profileFragments(
  ctx: Ctx,
  profile: DiscourseProfile,
  options: UserFragmentOptions,
): IdentityFragment[] {
  const id = userExternalId(profile.id);
  const bio = profile.bio_raw?.trim() ? profile.bio_raw : (profile.bio_excerpt ?? null);
  const out = present([
    fragment(ctx, id, 'name', profile.name),
    fragment(ctx, id, 'title', profile.title),
    fragment(ctx, id, 'bio', bio),
    fragment(ctx, id, 'avatar_url', avatarUrl(profile.avatar_template, options.baseUrl)),
    // Discourse's location is one free-text line; core normalises it and
    // compares it as a city, exactly as it does GitHub's.
    fragment(ctx, id, 'location_city', profile.location),
    referenceFragment(ctx, id, profile.website),
  ]);
  out.push(...userFieldFragments(ctx, id, profile.user_fields));
  // A bio is prose the member wrote about themselves, so the links in it are
  // self-claims — the same reading `profileFieldFragments` gives a Slack custom
  // field, and the opposite of `postReferences`.
  if (bio !== null) {
    for (const url of markdownUrls(bio)) {
      out.push(...present([referenceFragment(ctx, id, url)]));
    }
  }
  return out;
}

/** A URL from a profile slot: a known platform becomes an `xref`, anything else a `url`. */
function referenceFragment(
  ctx: Ctx,
  externalId: string,
  raw: string | null | undefined,
): IdentityFragment | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  const ref = profileRefFromUrl(raw);
  if (ref === null) return null;
  if (ref.platform === 'site') return fragment(ctx, externalId, 'url', raw);
  return fragment(ctx, externalId, 'xref', ref.ref);
}

type KnownPlatform = 'github' | 'twitter' | 'linkedin';

/**
 * Labels a *human* wrote on a custom profile question — "GitHub username",
 * "your linked-in", "X / Twitter". Fuzzy on purpose: nobody agrees on how to
 * spell a field label, and a wrong guess here costs one weak observation.
 *
 * These must never be pointed at a **provider name**. See `PROVIDER_PLATFORMS`.
 */
const FIELD_LABELS: Array<[RegExp, KnownPlatform]> = [
  [/github/i, 'github'],
  [/twitter|(^|[^a-z])x($|[^a-z])/i, 'twitter'],
  [/linked\s*-?in/i, 'linkedin'],
];

/**
 * A login provider's name → the namespace its account *handle* belongs in.
 * Exact, and deliberately not the fuzzy `FIELD_LABELS` test above.
 *
 * A provider name is a machine token an authenticator plugin chose, and the
 * substring test read `github_enterprise` — a self-hosted GitHub Enterprise
 * server, a different population of logins on a different host — as `github`,
 * minting `github:<login>` for an account that is not on github.com. That value
 * is a self-claim in core's `github:` namespace, so the deterministic `xref`
 * rule links the forum member to whoever holds that login on github.com, at
 * 0.99, with no human. `ssoRef` below has always compared exactly for the same
 * reason; this is the other half of it.
 *
 * The cost of exactness is a provider we have not listed falling through to
 * `sso-v2:<provider>:<value>`, which is a real ref in its own right — it just does
 * not claim to be a github.com login. Add a row when a provider is confirmed to
 * hand back that platform's own handle.
 */
const PROVIDER_PLATFORMS: ReadonlyMap<string, KnownPlatform> = new Map([
  ['github', 'github'],
  ['twitter', 'twitter'],
  ['linkedin', 'linkedin'],
  // `omniauth-linkedin-oauth2` and Discourse's newer OIDC strategy.
  ['linkedin_oidc', 'linkedin'],
]);

const HANDLE = /^@?[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * Custom user fields. Discourse lets a forum add its own profile questions, and
 * "GitHub username" is the single most common one on a developer community — so
 * a bare handle under a platform-shaped label becomes that platform's ref, and
 * anything URL-shaped is read as a reference whatever its label says.
 *
 * The payload keys are the field's **numeric id** (`user_fields: {"1": "…"}`),
 * not its name, on both `/u/{username}.json` and `/admin/users/{id}.json`. That
 * is why the label test runs on the *value* shape as well: on a forum whose
 * field ids we cannot name, a URL is still unambiguous even when the label is
 * not available.
 */
export function userFieldFragments(
  ctx: Ctx,
  externalId: string,
  fields: Record<string, unknown> | null | undefined,
  labels: Record<string, string> = {},
): IdentityFragment[] {
  const out: IdentityFragment[] = [];
  if (fields === null || fields === undefined || typeof fields !== 'object') return out;
  for (const [key, raw] of Object.entries(fields)) {
    const values = Array.isArray(raw) ? raw : [raw];
    for (const one of values) {
      if (typeof one !== 'string') continue;
      const value = one.trim();
      if (value.length === 0) continue;
      if (canonicalUrl(value) !== null && /[./]/.test(value)) {
        out.push(...present([referenceFragment(ctx, externalId, value)]));
        continue;
      }
      const label = labels[key] ?? '';
      const platform = FIELD_LABELS.find(([re]) => re.test(label))?.[1];
      if (platform !== undefined && HANDLE.test(value)) {
        out.push(
          ...present([
            fragment(ctx, externalId, 'xref', profileRef(platform, value.replace(/^@/, ''))),
          ]),
        );
      }
    }
  }
  return out;
}

/**
 * A login provider's own id for this account, as a cross-reference.
 *
 * `sso-v2:<provider>:<uid>` is the general form: it is scoped by provider so two
 * providers' numeric ids can never collide, and it meets the same value emitted
 * by any other forum the person signed into with the same account. Discourse
 * Connect (a customer's own IdP) uses the provider word `discourse_connect`, so
 * a customer's internal user id bridges their forum to anything else that
 * carries it.
 *
 * **GitHub is the exception, and it is the point.** Discourse stores an OAuth
 * account's `provider_uid`, and for GitHub that is the numeric GitHub user id —
 * which is exactly what our GitHub connector keys its identities on, and which
 * core publishes as `github-id:<id>` for a live GitHub identity. This is
 * distinct from a profile login, even a digit-only one. The pair links
 * through the deterministic `self_verified` rule with no human and no email address at
 * all. That is the one signal a forum can offer that Slack cannot.
 *
 * Twitter and the rest deliberately stay under `sso-v2:` — their `provider_uid`s
 * are numeric too, but our `twitter:` namespace holds *handles*, and putting a
 * numeric id in it would mint a ref that means nothing to anyone.
 *
 * Every ref but a global provider's is scoped to the estate its uid is unique
 * in; `SsoScope` below is the whole argument for why.
 */
export function externalIdFragments(
  ctx: Ctx,
  externalId: string,
  externalIds: Record<string, string | number> | null | undefined,
  scope: SsoScope,
): IdentityFragment[] {
  const out: IdentityFragment[] = [];
  if (externalIds === null || externalIds === undefined || typeof externalIds !== 'object') {
    return out;
  }
  for (const [provider, uid] of Object.entries(externalIds)) {
    const value = typeof uid === 'number' ? String(uid) : uid;
    if (typeof value !== 'string' || value.trim().length === 0) continue;
    if (
      provider.trim().toLowerCase() === 'github' &&
      (!isAllDigits(value.trim()) || (typeof uid === 'number' && !Number.isSafeInteger(uid)))
    )
      continue;
    // Discourse records GitHub's numeric account ID after OAuth sign-in,
    // so the provider has proved control of this account.
    out.push(
      ...present([
        fragment(ctx, externalId, 'xref', ssoRef(provider, value, scope.idp), {
          verified: provider.trim().toLowerCase() === 'github',
        }),
      ]),
    );
  }
  return out;
}

/**
 * How far an `sso-v2:` ref reaches.
 *
 * An `sso-v2:<provider>:<uid>` is a **globally** comparable value: core's `selfRefs`
 * publishes it as something the account *is*, and the deterministic `sso` rule
 * merges any two identities that carry the same one, at 0.99, with no anchor
 * requirement and no review. That is only safe while the uid means the same
 * person everywhere it can be read, and for most of the providers a Discourse
 * forum reports it does not:
 *
 * - `discourse_connect`, `oidc`, `saml` and friends are the *customer's own*
 *   authenticator, configured per forum. Two forums each running Discourse
 *   Connect against a different IdP both number their members from 1, so
 *   `sso-v2:discourse_connect:1042` is two different people — and with two forums
 *   of a few thousand members each, nearly every id above the three-character
 *   floor collides. `ambiguous_target_n` cannot see it either: a collision
 *   between two forums is two identities, and that guard starts at three.
 * - an `associated_accounts` provider we do not know hands back a *username*,
 *   which collides across two servers of the same software by nature.
 *
 * So a ref leaves this connector scoped to the estate its uid is unique in,
 * `sso-v2:<provider>@<scope>:<uid>`, and only a provider that is a single global
 * service (`GLOBAL_UID_PROVIDERS`) keeps the bare form. Two forums bridge when
 * the operator says they share an identity provider by setting the same `idp`
 * on both connections — which is a thing only the operator knows, and a thing
 * the payload never says.
 */
export interface SsoScope {
  /**
   * The identity estate this forum's *logins* belong to: `config.idp` when the
   * operator named one, else the forum's own host, which shares with nothing.
   */
  idp: string;
  /**
   * The forum itself. A handle from an unknown provider is scoped to this and
   * never to `idp`: "these two forums share an authenticator" is a statement
   * about logins, not a promise that every `mastodon:` username their members
   * list is the same person's.
   */
  forum: string;
}

/** The scopes a connection's config implies. */
export function ssoScope(config: { baseUrl: string; idp?: string | undefined }): SsoScope {
  let forum: string;
  try {
    forum = new URL(config.baseUrl).host;
  } catch {
    forum = config.baseUrl;
  }
  const idp = config.idp === undefined || config.idp.trim().length === 0 ? forum : config.idp;
  return { idp, forum };
}

/**
 * Providers whose uid is unique across every install of every forum: one
 * company runs the authenticator, and the uid is that company's own account id.
 * A ref from one of these needs no scope, and scoping it would stop two forums
 * linking a person who signed into both with the same Google account.
 *
 * `github` is not here because it never reaches `sso-v2:` at all (see `ssoRef`),
 * and neither is `apple` (a `sub` is per developer team), `gitlab` or
 * `github_enterprise` (both have self-hosted installs behind the same provider
 * word). The rule for adding one: the provider is a single hosted service, and
 * its uid is that service's own account id rather than a handle.
 */
const GLOBAL_UID_PROVIDERS: ReadonlySet<string> = new Set([
  'google_oauth2',
  'facebook',
  'twitter',
  'discord',
  'linkedin_oidc',
  'microsoft_office365',
]);

/**
 * The `xref` value for one provider's id, in the namespace it is unique in.
 * Exported because the docs quote it.
 *
 * Deliberately **not** `PROVIDER_PLATFORMS`: that map is about a provider's own
 * *handle*, and this is about its *uid*. GitHub is the only provider whose uid
 * is a value core already holds (a GitHub identity's external id is that
 * number), so it is the only one that may leave the `sso-v2:` namespace. A numeric
 * Twitter or LinkedIn uid in `twitter:`/`linkedin:`, which hold handles, would
 * be a ref that means nothing to anyone. The comparison is exact for the same
 * reason `PROVIDER_PLATFORMS` is: `github_enterprise` is not github.com.
 *
 * `scope` is what makes the rest of it safe to compare across two forums:
 * everything but a `GLOBAL_UID_PROVIDERS` provider comes out as
 * `sso-v2:<provider>@<scope>:<uid>`, so a uid only its own IdP numbers can only
 * ever meet another ref from that IdP. See `SsoScope`.
 */
export function ssoRef(provider: string, uid: string, scope: string): string {
  const p = provider.trim().toLowerCase();
  if (p === 'github') return githubIdRef(uid);
  return ssoReference(p, uid, GLOBAL_UID_PROVIDERS.has(p) ? undefined : scope);
}

/**
 * `associated_accounts` — `[{name: 'github', description: 'torvalds'}]` — where
 * the description is the provider's own *human* name for the account: a handle
 * for GitHub and Twitter, an address for Google.
 *
 * It is the richer of the two linked-account fields and the only one that
 * carries a login rather than a numeric id, so it is read whenever it is
 * present. It usually is not: `AdminUserListSerializer` aliases
 * `include_associated_accounts?` to `include_email?`, and
 * `Admin::UsersController#show` never sets `emails_desired`, so on stock
 * Discourse the field arrives only for a *staged* user or for the API key's own
 * account. `external_ids` is the field to depend on; this one is a bonus, and
 * the connector is written so that having neither, one or both is fine.
 */
export function associatedAccountFragments(
  ctx: Ctx,
  externalId: string,
  accounts: Array<{ name?: string; description?: string }> | null | undefined,
  scope: SsoScope,
): IdentityFragment[] {
  const out: IdentityFragment[] = [];
  if (!Array.isArray(accounts)) return out;
  for (const account of accounts) {
    const provider = typeof account?.name === 'string' ? account.name.trim().toLowerCase() : '';
    const description = typeof account?.description === 'string' ? account.description.trim() : '';
    if (provider.length === 0 || description.length === 0) continue;
    const email = normaliseEmail(description);
    if (email !== null) {
      // Google and friends describe the account by its address. The provider
      // proved the person controls it; *we* did not, and neither did the forum,
      // so it is an unverified `email` — it blocks and scores, and cannot
      // auto-link on its own.
      out.push(...present([fragment(ctx, externalId, 'email', email, { verified: false })]));
      continue;
    }
    const platform = PROVIDER_PLATFORMS.get(provider);
    if (platform !== undefined && HANDLE.test(description)) {
      // Linked-login descriptions name the account authenticated by this provider.
      out.push(
        ...present([
          fragment(ctx, externalId, 'xref', profileRef(platform, description.replace(/^@/, '')), {
            verified: true,
          }),
        ]),
      );
      continue;
    }
    if (provider === 'github') continue; // An unrecognised description is never a provider_uid.
    // The forum's own scope, not the estate's: this is a username at a service
    // we could not name, and two servers of that software share usernames.
    out.push(
      ...present([fragment(ctx, externalId, 'xref', ssoRef(provider, description, scope.forum))]),
    );
  }
  return out;
}

/** The Discourse Connect record: a customer's own IdP id for this member. */
export function ssoRecordFragments(
  ctx: Ctx,
  externalId: string,
  record: DiscourseAdminUser['single_sign_on_record'],
  scope: SsoScope,
): IdentityFragment[] {
  if (record === null || record === undefined || typeof record !== 'object') return [];
  const id = record.external_id;
  const value = typeof id === 'number' ? String(id) : id;
  const out = present([
    typeof value === 'string' && value.trim().length > 0
      ? fragment(ctx, externalId, 'xref', ssoRef('discourse_connect', value, scope.idp))
      : null,
    fragment(ctx, externalId, 'name', record.external_name),
    // The IdP's address for the account. The forum did not confirm it — its own
    // `email_confirmed?` treats a matching SSO address as confirmation, but we
    // cannot see whether it matches — so it is stated, unverified.
    fragment(ctx, externalId, 'email', record.external_email, { verified: false }),
  ]);
  return out;
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

/**
 * The author of a topic, from a topic list's `posters`.
 *
 * `posters[0]` is the topic's own author, and that is a property of how
 * Discourse builds the list rather than a guess: `TopicPostersSummary#user_ids`
 * is `[topic.user_id, topic.last_post_user_id, *featured_user_ids]`, and the
 * only reordering it does — `shuffle_last_poster_to_back_in` — moves the *last*
 * poster to the end and never touches the head. The localised `description`
 * ("Original Poster") is deliberately not read: it is translated per forum.
 * Topic lists send `user_id`, with user details in the response's separate
 * `users` array; also accept payloads that embed the user directly.
 */
export function topicAuthorId(topic: DiscourseTopic): number | null {
  const poster = topic.posters?.[0];
  const id = poster?.user_id ?? poster?.user?.id;
  return typeof id === 'number' && Number.isFinite(id) && id > 0 ? id : null;
}

export interface ActivityOptions {
  baseUrl: string;
  /** Discovery records, or just slugs for callers with an older listing. */
  categoryNames?: ReadonlyMap<number, string | Pick<DiscourseCategoryRef, 'slug' | 'name'>>;
}

function categoryPayload(row: CategoryFields, options: ActivityOptions) {
  const id = typeof row.category_id === 'number' ? row.category_id : undefined;
  const listed = id === undefined ? undefined : options.categoryNames?.get(id);
  const slug = typeof listed === 'string' ? listed : listed?.slug;
  const name = typeof listed === 'string' ? undefined : listed?.name;
  // Keep the existing slug (or numeric fallback) for segments and older rules.
  const category =
    slug || (typeof row.category_slug === 'string' && row.category_slug.trim()) || id?.toString();
  const displayName = name || (typeof row.category_name === 'string' && row.category_name.trim());
  return {
    ...(id !== undefined ? { category_id: id } : {}),
    ...(category ? { category } : {}),
    ...(displayName ? { category_name: displayName } : {}),
  };
}

/**
 * A topic's creation.
 *
 * The external id is `topic:<id>` and nothing else ever uses it: the topic
 * walk, the post walk's `post_number === 1` case and the `topic_created`
 * webhook all mint exactly this, so the three paths can overlap freely and the
 * event is stored once (ingest keys activity on `(connection_id, external_id)`).
 */
export function topicActivity(
  ctx: Ctx,
  topic: DiscourseTopic,
  authorId: number,
  options: ActivityOptions,
): ActivityEvent {
  const occurredAt = providerTimestamp(topic.created_at);
  if (!occurredAt) throw new Error('Invalid Discourse activity timestamp');
  return {
    source: 'discourse',
    connectionId: ctx.connectionId,
    externalId: `topic:${topic.id}`,
    identityExternalId: userExternalId(authorId),
    type: 'topic_created',
    occurredAt,
    ref: topicUrl(topic, options.baseUrl),
    payload: {
      topic_id: topic.id,
      ...(typeof topic.title === 'string' && topic.title.trim() ? { title: topic.title } : {}),
      ...categoryPayload(topic, options),
    },
    ingestRunId: ctx.ingestRunId,
  };
}

export function topicUrl(topic: Pick<DiscourseTopic, 'id' | 'slug'>, baseUrl: string): string {
  const slug = typeof topic.slug === 'string' && topic.slug.length > 0 ? topic.slug : 'topic';
  return `${baseUrl}/t/${slug}/${topic.id}`;
}

export function postUrl(post: DiscoursePost, baseUrl: string): string {
  const slug =
    typeof post.topic_slug === 'string' && post.topic_slug.length > 0 ? post.topic_slug : 'topic';
  const number = typeof post.post_number === 'number' ? post.post_number : 1;
  return `${baseUrl}/t/${slug}/${post.topic_id ?? 0}/${number}`;
}

/**
 * Discourse post types (`Post.types`): `regular` 1, `moderator_action` 2,
 * `small_action` 3, `whisper` 4. Only a regular post is community activity — a
 * small action is the "closed this topic" line, and a whisper is staff-only.
 */
export const REGULAR_POST_TYPE = 1;

export interface ParsedPost {
  fragments: IdentityFragment[];
  activities: ActivityEvent[];
  skipped: boolean;
}

/**
 * One post → its activity, plus the references its text carries.
 *
 * A post whose `post_number` is 1 *is* its topic, so it is emitted as the same
 * `topic:<id>` event the topic walk would produce rather than as a second,
 * separately-counted `post_created`. That is what lets the two streams overlap
 * without inflating anybody's activity count.
 *
 * The text travels transiently beside the event and is never stored (ADR 0007). What is
 * kept from it either way is `xref_mention` — the profile refs it names, which
 * are a claim about *whoever is being talked about* and so may never satisfy a
 * deterministic rule.
 */
export function parsePost(
  ctx: Ctx,
  post: DiscoursePost,
  options: ActivityOptions & { storeText: boolean },
): ParsedPost {
  const empty: ParsedPost = { fragments: [], activities: [], skipped: true };
  const authorId = post.user_id;
  if (typeof authorId !== 'number' || authorId <= 0) return empty;
  if (typeof post.id !== 'number') return empty;
  if (
    post.post_type !== undefined &&
    post.post_type !== null &&
    post.post_type !== REGULAR_POST_TYPE
  ) {
    return empty;
  }
  if (post.deleted_at !== null && post.deleted_at !== undefined) return empty;

  const identityExternalId = userExternalId(authorId);
  const occurredAt = providerTimestamp(post.created_at);
  if (!occurredAt) return empty;
  const isFirst = post.post_number === 1;
  const text = typeof post.raw === 'string' ? post.raw : null;

  const activity: ActivityEvent = {
    source: 'discourse',
    connectionId: ctx.connectionId,
    externalId: isFirst ? `topic:${post.topic_id}` : `post:${post.id}`,
    identityExternalId,
    ...transientBody(text),
    type: isFirst ? 'topic_created' : 'post_created',
    occurredAt,
    ref: postUrl(post, options.baseUrl),
    payload: {
      post_id: post.id,
      ...(typeof post.topic_id === 'number' ? { topic_id: post.topic_id } : {}),
      ...(typeof post.post_number === 'number' ? { post_number: post.post_number } : {}),
      ...(Number.isSafeInteger(post.reply_to_post_number) && (post.reply_to_post_number ?? 0) > 0
        ? { reply_to_post_number: post.reply_to_post_number }
        : {}),
      ...(typeof post.topic_title === 'string' && post.topic_title.trim()
        ? { title: post.topic_title }
        : {}),
      ...categoryPayload(post, options),
    },
    ingestRunId: ctx.ingestRunId,
  };

  return {
    fragments: text === null ? [] : postReferences(ctx, identityExternalId, text, occurredAt),
    activities: [activity],
    skipped: false,
  };
}

/**
 * Profile references found in a post body. Every one of them is an
 * `xref_mention`, never an `xref`: the poster is usually talking about somebody
 * else, and the URL's shape cannot tell the two apart.
 */
export function postReferences(
  ctx: Ctx,
  externalId: string,
  text: string,
  observedAt: string,
): IdentityFragment[] {
  const out: IdentityFragment[] = [];
  const seen = new Set<string>();
  for (const url of markdownUrls(text)) {
    const key = urlKey(url, 'mention');
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    out.push(...present([fragment(ctx, externalId, 'xref_mention', key, { observedAt })]));
  }
  return out;
}

/**
 * A like, from the `post_liked` webhook. There is no backfill counterpart:
 * Discourse's only "who liked what" endpoint is `/user_actions.json`, which
 * `UserActionsController#index` *requires* a `username` for, so a full likes
 * backfill is one request per member against a 60-a-minute key. The webhook is
 * where likes come from; see the README.
 */
export function likeActivity(
  ctx: Ctx,
  post: DiscoursePost,
  likerId: number,
  options: ActivityOptions & { occurredAt?: string | null },
): ActivityEvent {
  return {
    source: 'discourse',
    connectionId: ctx.connectionId,
    externalId: `like:${post.id}:${likerId}`,
    identityExternalId: userExternalId(likerId),
    type: 'like',
    // Discourse's WebHookLikeSerializer sends only post and user, with no
    // date. Use receipt time unless the delivery supplies a validated date.
    occurredAt: options.occurredAt ?? ctx.now(),
    ref: postUrl(post, options.baseUrl),
    payload: {
      post_id: post.id,
      ...(typeof post.topic_id === 'number' ? { topic_id: post.topic_id } : {}),
      ...categoryPayload(post, options),
      ...(typeof post.user_id === 'number' ? { liked_user_id: post.user_id } : {}),
    },
    ingestRunId: ctx.ingestRunId,
  };
}

/** A badge as `/badges.json` lists it: the enabled ones the forum shows. */
export interface DiscourseBadge {
  id: number;
  name: string;
  slug?: string | null;
  grant_count?: number | null;
}

/** One grant (`UserBadgeSerializer`), the same in a listing and in a webhook. */
export interface DiscourseUserBadge {
  id?: number;
  badge_id?: number;
  user_id?: number;
  granted_at?: string | null;
}

/**
 * A badge a member was given. `null` for a grant to a bot or a malformed row.
 *
 * Something the forum did, usually by itself, so it is not a contribution
 * (`NON_CONTRIBUTION_TYPES`). Neither who granted it nor the post it was
 * granted for is kept: the post can be a personal message.
 */
export function badgeActivity(
  ctx: Ctx,
  grant: DiscourseUserBadge,
  badge: DiscourseBadge | undefined,
  options: { baseUrl: string },
): ActivityEvent | null {
  const { id, badge_id: badgeId, user_id: userId, granted_at: grantedAt } = grant;
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(badgeId)) return null;
  if (!isPerson({ id: userId }) || typeof userId !== 'number') return null;
  const occurredAt = providerTimestamp(grantedAt);
  if (!occurredAt) return null;
  const slug = typeof badge?.slug === 'string' && badge.slug.length > 0 ? badge.slug : '-';
  return {
    source: 'discourse',
    connectionId: ctx.connectionId,
    externalId: `badge:${id}`,
    identityExternalId: userExternalId(userId),
    type: 'badge_granted',
    occurredAt,
    ref: `${options.baseUrl}/badges/${badgeId}/${encodeURIComponent(slug)}`,
    payload: { badge_id: badgeId, ...(badge ? { title: badge.name } : {}) },
    ingestRunId: ctx.ingestRunId,
  };
}

/**
 * A suspension is a fact about a member the graph should carry, and there is no
 * observation field for account standing — so, like a deactivated Slack
 * account, it is recorded as an activity: append-only, and visible on the
 * member's timeline like any other event.
 */
export function suspensionActivity(ctx: Ctx, user: DiscourseAdminUser): ActivityEvent | null {
  const occurredAt = providerTimestamp(user.suspended_at);
  if (!occurredAt) return null;
  return {
    source: 'discourse',
    connectionId: ctx.connectionId,
    externalId: `suspended:${user.id}:${user.suspended_at}`,
    identityExternalId: userExternalId(user.id),
    type: 'suspended',
    occurredAt,
    payload: {
      ...(typeof user.suspended_till === 'string' ? { until: user.suspended_till } : {}),
    },
    ingestRunId: ctx.ingestRunId,
  };
}
