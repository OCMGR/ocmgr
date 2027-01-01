/**
 * Common Room's `ApiUser` and `ApiActivity` onto our identity model (ADR 0022).
 *
 * Every documented field is accounted for. Most become identity fragments;
 * the ones the graph has no field for are kept verbatim in `pushed_attributes`
 * rather than dropped, because a drop-in migration that silently loses the
 * customer's tags is not one. Nothing is invented and nothing is guessed.
 *
 * Three rules run through the whole file:
 *
 * 1. **The caller is asserting, not proving.** An `email` is `verified: false`
 *    unless the connection is marked trusted (ADR 0022), and the social handles
 *    are `xref` — the claim *this system* makes about the person, which is what
 *    lets them be matched on without being treated as proof.
 * 2. **Message words are never stored** (ADR 0007). An activity's `content` becomes a length, a type and any URLs
 *    it referenced; the words themselves are discarded on the way in.
 * 3. **No field is silently ignored.** What has no observation field goes to
 *    `held`, which the caller can read back through `GET /members` — so a
 *    customer can see everything they pushed, not just the parts we model.
 */
import type { ActivityEvent, IdentityFragment, ObservationField } from '@ocmgr/core';
import {
  canonicalHost,
  extractUrls,
  GITHUB_RESERVED,
  isRoleAddress,
  linkedinProfileSlug,
  parseUrl,
  preciseIsoTimestamp,
  profileRef,
  stripTrailingCharacters,
  TWITTER_HOSTS,
  TWITTER_RESERVED,
  transientBody,
} from '@ocmgr/core';
import { activityRefUrl, joinedItems } from '@ocmgr/engine';
import type { CompatConnection } from './connection.js';
import type { ApiActivity, ApiUser } from './schemas.js';

export interface HeldAttribute {
  namespace: 'tag' | 'custom' | 'profile';
  key: string;
  value: string | null;
  valueType?: string;
  /** What an array held; `value` joins it. */
  items?: readonly unknown[];
}

export interface MappedUser {
  externalId: string;
  fragments: IdentityFragment[];
  /** Tags, custom fields and profile fields the graph cannot model yet. */
  held: HeldAttribute[];
}

interface MapContext {
  connection: CompatConnection;
  ingestRunId: string;
  observedAt: string;
}

const SOURCE = 'generic' as const;

function fragment(
  ctx: MapContext,
  externalId: string,
  field: ObservationField,
  value: string,
  verified = false,
): IdentityFragment {
  return {
    source: SOURCE,
    connectionId: ctx.connection.id,
    externalId,
    field,
    value,
    verified,
    observedAt: ctx.observedAt,
    ingestRunId: ctx.ingestRunId,
  };
}

const text = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed === '' ? undefined : trimmed;
};

/**
 * A social account as a canonical cross-reference: `github:octocat`.
 *
 * The form matters — core's matcher compares `xref` values as canonical profile
 * refs, so `@octocat`, `octocat` and `https://github.com/octocat` have to land
 * on the same string or the same person on two sources will not be recognised.
 *
 * Exported because the *lookup* side has to agree with it exactly:
 * `GET /members?github=…` builds its comparison value with this same function,
 * so "however the caller writes the handle" is one rule rather than two that
 * drift.
 */
export function canonicalXref(platform: string, handle: string): string | undefined {
  let h = handle.trim().replace(/^@+/, '');
  if (!h) return undefined;
  if (h.includes('/') && !(platform === 'linkedin' && /^in\//i.test(h))) {
    const url = parseUrl(h);
    if (!url) return undefined;
    const host = canonicalHost(url);
    const path = stripTrailingCharacters(url.pathname.slice(1), '/');
    if (platform === 'linkedin') {
      if (!(host === 'linkedin.com' || host.endsWith('.linkedin.com')) || !path.startsWith('in/'))
        return undefined;
    } else {
      const profileHost =
        (platform === 'github' && host === 'github.com') ||
        (platform === 'twitter' && TWITTER_HOSTS.has(host));
      if (!profileHost || path.includes('/')) return undefined;
    }
    try {
      h = decodeURIComponent(path);
    } catch {
      return undefined;
    }
  }
  if (platform === 'linkedin') {
    const slug = linkedinProfileSlug(h);
    return slug ? `linkedin:${slug}` : undefined;
  }
  if (platform === 'github') {
    if (!/^[a-z\d_-]+(?:\[bot\])?$/i.test(h) || GITHUB_RESERVED.has(h.toLowerCase()))
      return undefined;
    if (/^\d+$/.test(h)) return profileRef('github', h);
  }
  if (platform === 'twitter') {
    h = h.replace(/^@/, '');
    if (!/^\w+$/.test(h) || TWITTER_RESERVED.has(h.toLowerCase())) return undefined;
  }
  return h === '' ? undefined : `${platform}:${h}`;
}

/**
 * Discord's `{username, discriminator}`. Discriminator `0` means the account
 * uses the unique-username scheme, where `name#0` is not a thing
 * anybody would recognise.
 */
function discordHandle(username: string, discriminator: unknown): string | undefined {
  const name = text(username);
  if (name === undefined) return undefined;
  const d =
    discriminator === undefined || discriminator === null ? '' : String(discriminator).trim();
  return d === '' || d === '0' || d === '0000' ? name : `${name}#${d}`;
}

export function mapUser(user: ApiUser, ctx: MapContext): MappedUser {
  const externalId = String(user.id);
  const fragments: IdentityFragment[] = [];
  const held: HeldAttribute[] = [];
  const add = (field: ObservationField, value: string | undefined, verified = false) => {
    if (value !== undefined) fragments.push(fragment(ctx, externalId, field, value, verified));
  };
  const hold = (
    namespace: HeldAttribute['namespace'],
    key: string,
    value: string | null,
    valueType?: string,
    items?: readonly unknown[],
  ) => {
    held.push({
      namespace,
      key,
      value,
      ...(items ? { items } : {}),
      ...(valueType !== undefined ? { valueType } : {}),
    });
  };

  // `fullName` wins; the spec says first/last are "used if no full name given".
  const full = text(user.fullName);
  const parts = [text(user.firstName), text(user.lastName)].filter((p) => p !== undefined);
  add('name', full ?? (parts.length > 0 ? parts.join(' ') : undefined));

  add('handle', text(user.username));
  add('avatar_url', text(user.avatarUrl));
  add('bio', text(user.bio));

  // The single most consequential line in this file. A verified email links two
  // people deterministically; an unverified one goes to review. The caller does
  // not get to decide which — the workspace does, by marking the connection
  // trusted (ADR 0022).
  // `trusted` says the caller's backend proved *a person* owns this login. It
  // cannot say that of `support@`, which is a function several people answer,
  // so trust does not extend to one: the address is still kept, as an
  // unverified claim. ADR 0008's amendment, and the same rule
  // `packages/engine/src/ingest.ts` applies to everything that reaches it.
  const email = text(user.email);
  add('email', email, ctx.connection.trusted && !(email !== undefined && isRoleAddress(email)));

  add(
    'xref',
    user.linkedin?.value === undefined ? undefined : canonicalXref('linkedin', user.linkedin.value),
  );
  add(
    'xref',
    user.github?.value === undefined ? undefined : canonicalXref('github', user.github.value),
  );
  add(
    'xref',
    user.twitter?.value === undefined ? undefined : canonicalXref('twitter', user.twitter.value),
  );
  if (user.discord !== undefined && user.discord !== null) {
    const handle = discordHandle(user.discord.username ?? '', user.discord.discriminator);
    add('xref', handle === undefined ? undefined : `discord:${handle}`);
  }

  for (const profile of user.externalProfiles ?? []) {
    const url = text(profile?.url);
    if (url !== undefined) add('url', url);
  }

  add('company', text(user.companyName));
  add('title', text(user.titleAtCompany));
  // `companyDomain` and `roleAtCompany` have no observation field. They are the
  // company's identity and a coarse function ("Engineering"), neither of which
  // is an attribute of the person in our vocabulary — so they are held rather
  // than forced into `company` or `title`, where they would corrupt the golden
  // record for everyone who also sends the real thing.
  const domain = text(user.companyDomain);
  if (domain !== undefined) hold('profile', 'companyDomain', domain);
  const role = text(user.roleAtCompany);
  if (role !== undefined) hold('profile', 'roleAtCompany', role);

  add('location_city', text(user.city));
  add('location_country', text(user.country));
  const region = text(user.region);
  if (region !== undefined) hold('profile', 'region', region);
  const raw = text(user.rawLocation);
  // Deliberately not parsed. "Seattle, WA" and "Hong Kong" need a gazetteer to
  // split correctly, and a wrong split is a wrong blocking key.
  if (raw !== undefined) hold('profile', 'rawLocation', raw);

  for (const tag of user.tags ?? []) {
    // `type` picks between the two when both are there; without it, whichever is.
    const name =
      tag?.type === 'id'
        ? text(tag.id)
        : (text(tag?.name) ?? (tag?.type ? undefined : text(tag?.id)));
    if (name !== undefined) hold('tag', name, null);
  }
  for (const field of user.customFields ?? []) {
    if (field?.id === undefined || field.id === null) continue;
    const key = String(field.id);
    // Their spec: "Omitting this field will clear the custom field value."
    if (field.value === undefined || field.value === null) {
      hold('custom', key, null);
      continue;
    }
    const v = field.value.value;
    hold(
      'custom',
      key,
      v === undefined || v === null ? null : Array.isArray(v) ? joinedItems(v) : String(v),
      text(field.value.type),
      Array.isArray(v) ? v : undefined,
    );
  }

  return { externalId, fragments, held };
}

export interface MappedActivity extends MappedUser {
  activity: ActivityEvent;
}

/**
 * The start of a link written against other text: `Docs:https://…`,
 * `**https://…**`. The shared parser skips these, because it reads profiles and
 * would rather miss one. The words are not stored, so a link missed here is
 * lost. A link inside another link follows a `/`, `?` or `#`, and stays there.
 */
const GLUED_URL = /(?=https?:\/\/)(?<=(?:^|[\s<>"'`()[\]])[^\s<>"'`()[\]/?#]*)(?<![\s<(["'`]|^)/gi;

export function mapActivity(input: ApiActivity, ctx: MapContext): MappedActivity {
  const timestamp = text(input.timestamp);
  const occurredAt = timestamp ? preciseIsoTimestamp(timestamp) : ctx.observedAt;
  const user = mapUser(input.user, { ...ctx, observedAt: occurredAt });
  const type = String(input.activityType);

  /**
   * The payload is metadata about the activity, never the activity's words.
   * `content` and `activityTitle` contribute their kind, their length and any
   * URLs they mentioned; message words survive only on the transient body.
   */
  const payload: Record<string, unknown> = { compat: 'commonroom', activityType: type };
  const references = new Set<string>();
  let messageBody: string | undefined;
  for (const [key, block] of [
    ['content', input.content],
    ['activityTitle', input.activityTitle],
  ] as const) {
    if (block === undefined || block === null) continue;
    const body =
      text(block.value) ?? text(block.text) ?? text((block as { markdown?: unknown }).markdown);
    if (body === undefined) continue;
    if (key === 'content') messageBody = body;
    payload[key === 'content' ? 'contentMetadata' : key] = {
      type: text(block.type) ?? 'text',
      length: body.length,
    };
    // The shared parser also recognises bare profile paths. Only keep explicit HTTP(S) links.
    for (const url of extractUrls(body.replace(GLUED_URL, ' '))) {
      if (activityRefUrl(url)) references.add(url);
    }
  }
  if (references.size > 0) payload.references = [...references];

  if (input.parentActivity !== undefined && input.parentActivity !== null) {
    payload.parentActivity = {
      id: String(input.parentActivity.id),
      activityType: String(input.parentActivity.activityType),
    };
  }
  const subSource = text(input.subSource?.name);
  if (subSource !== undefined) payload.subSource = subSource;

  const url = text(input.url);
  const activity: ActivityEvent = {
    source: SOURCE,
    connectionId: ctx.connection.id,
    // Common Room dedupes "when combined with the id and the activityType", so
    // the same id under two types is two activities, there as here.
    externalId: `${type}:${String(input.id)}`,
    identityExternalId: user.externalId,
    type,
    occurredAt,
    // The deep link if there is one; the sub-source (a channel, a repo, a
    // meetup group) if there is not. Either way: where to go and look.
    ...(url !== undefined ? { ref: url } : subSource !== undefined ? { ref: subSource } : {}),
    payload,
    ...transientBody(messageBody),
    ingestRunId: ctx.ingestRunId,
  };

  // An activity's tags belong to the activity, not the person. There is nowhere
  // to put them yet either, so they ride along in the payload — metadata, not
  // text — rather than being attached to the member as if they were theirs.
  const activityTags = (input.tags ?? [])
    .map((t) => (t?.type === 'name' ? text(t.name) : text(t?.id)))
    .filter((t): t is string => t !== undefined);
  if (activityTags.length > 0) payload.tags = activityTags;

  return { ...user, activity };
}
