import type { Connector, ConnectorContext, ConnectorSetup, IdentityFragment } from '@ocmgr/core';
import { ConnectorCheckpointError, providerTimestamp, verificationFailure } from '@ocmgr/core';
import { ApiClient, ApiError, type ClientOptions } from './client.js';
import { DevConfig, DevCursor } from './config.js';
import { activity, fragments, profileUrls } from './parse.js';

export * from './client.js';
export * from './config.js';

interface User {
  id?: number;
  user_id?: number;
  username: string;
  name?: string;
  profile_image?: string;
  website_url?: string;
  github_username?: string;
  twitter_username?: string;
}
interface Article {
  organization?: { username?: string };
  body_markdown?: string | null;
  body_html?: string;
  id: number;
  title: string;
  url: string;
  published_at: string;
  user: User;
  tag_list?: string[] | string;
  comments_count?: number;
  public_reactions_count?: number;
}
interface Comment {
  body_html?: string;
  id_code: string;
  created_at: string;
  user?: User;
  children?: Comment[];
}
function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function list<T>(value: unknown, stream: string): T[] {
  if (!Array.isArray(value)) {
    throw new Error(`DEV returned an invalid ${stream} response: expected an array.`);
  }
  return value as T[];
}
type Ctx = ConnectorContext<DevConfig>;
export const devSetup: ConnectorSetup = {
  inputs: [
    { name: 'organization', label: 'DEV organization', kind: 'string', required: true },
    { name: 'apiKey', label: 'API key', kind: 'secret', required: true, env: 'DEV_API_KEY' },
    {
      name: 'enabled',
      label: 'Sync daily',
      kind: 'boolean',
      required: false,
      description:
        'Recheck organization members, published articles and comments daily. Off by default; Run now remains available.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://dev.to/settings/extensions',
      what_to_say:
        'Generate an API key in Settings → Extensions and enter it in API key. Use the organization username from its DEV URL; tags do not expose a member list. The terminal and API accept the key as the apiKey vault credential.',
    },
  ],
  verify: {
    description: 'Calls /users/me to validate the key, then reads the selected organization.',
  },
};
/** Forem serialises Comment IDs with Ruby Integer#to_s(26). */
function commentId(code: string): bigint {
  if (typeof code !== 'string' || !/^[0-9a-p]+$/i.test(code)) {
    throw new Error('DEV returned an invalid comment ID.');
  }
  return [...code.toLowerCase()].reduce(
    (id, digit) => id * 26n + BigInt(Number.parseInt(digit, 26)),
    0n,
  );
}
function userId(user: User | null | undefined): string | null {
  const id = user?.id ?? user?.user_id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
    return null;
  }
  return String(id);
}
function skippedWarnings(count: number): string[] {
  return count
    ? [
        `Skipped ${count} DEV records without a stable numeric user ID; no handle-keyed accounts were created.`,
      ]
    : [];
}
function userFragments(ctx: Ctx, u: User): IdentityFragment[] {
  const id = userId(u);
  if (id === null) return [];
  return [
    ...fragments(ctx, 'dev', id, {
      handle: u.username,
      name: u.name,
      avatar_url: u.profile_image,
      profile_url: `https://dev.to/${encodeURIComponent(u.username)}`,
    }),
    // The website is whatever the member typed, so it is evidence only.
    ...profileUrls(ctx, 'dev', id, [u.website_url]),
    // Forem sets github_username and twitter_username only from that provider's
    // OAuth sign-in (its authentication providers write `info.nickname`; neither
    // field is user-editable in profile settings), so DEV proved the account.
    ...profileUrls(
      ctx,
      'dev',
      id,
      [
        u.github_username
          ? `https://github.com/${encodeURIComponent(u.github_username)}`
          : undefined,
        u.twitter_username
          ? `https://twitter.com/${encodeURIComponent(u.twitter_username)}`
          : undefined,
      ],
      { verified: true },
    ),
  ];
}
export function createDevConnector(options: ClientOptions = {}): Connector<DevConfig, DevCursor> {
  const client = (ctx: Ctx) => {
    if (!ctx.credentials.apiKey) throw new Error('DEV_API_KEY missing; see connection setup dev.');
    return new ApiClient(
      ctx.config.baseUrl,
      { 'api-key': ctx.credentials.apiKey, accept: 'application/vnd.forem.api-v1+json' },
      { ...options, kind: 'dev', deferRateLimits: ctx.deferRateLimits ?? false },
      2000,
    );
  };
  const discover = async (ctx: Ctx) => {
    const org = await client(ctx).request<{ id: number; username: string; name?: string }>(
      `/organizations/${encodeURIComponent(ctx.config.organization)}`,
      {},
      ctx.signal,
    );
    return {
      organization: { id: org.id, username: org.username, name: org.name },
      streams: ['users', 'articles', 'comments'],
    };
  };
  return {
    name: 'dev',
    durableState: true,
    // Revisit old articles for later replies; no complete updated-since API.
    // Shared scheduling resumes bounded pages and labels this walk as history.
    polling: { intervalMinutes: 1440, defaultEnabled: false, walk: 'reconciliation' },
    source: 'dev',
    setup: devSetup,
    configSchema: DevConfig,
    cursorSchema: DevCursor,
    discover,
    async logo(ctx) {
      const org = await client(ctx).request<{ profile_image?: string | null }>(
        `/organizations/${encodeURIComponent(ctx.config.organization)}`,
        {},
        ctx.signal,
      );
      return org.profile_image ? { url: org.profile_image } : null;
    },
    async verify(ctx) {
      try {
        await client(ctx).request('/users/me', {}, ctx.signal);
        return {
          ok: true,
          message: 'DEV key and organization verified.',
          details: await discover(ctx),
        };
      } catch (error) {
        return {
          ok: false,
          message: verificationFailure('dev', error),
          details: { hint: 'Check DEV_API_KEY and organization; see connection setup dev.' },
        };
      }
    },
    async backfill(ctx, cursor) {
      const scope = JSON.stringify([
        ctx.config.baseUrl.replace(/\/+$/, ''),
        ctx.config.organization,
        ctx.config.pageSize,
      ]);
      if (cursor?.scope !== undefined && cursor.scope !== scope)
        throw new ConnectorCheckpointError(
          'DEV cursor scope changed; restart the backfill with --cursor null.',
        );
      // Legacy checkpoints cannot prove which population/page size they walked.
      // Restart once; stable source IDs make the repeated pages idempotent.
      const legacy = cursor !== null && cursor.scope === undefined;
      const c = { ...(legacy || cursor === null ? DevCursor.parse({}) : cursor), scope };
      const api = client(ctx);
      // Page-local: no cached profile or budget crosses a connection or cursor boundary.
      // An undefined entry prevents repeat lookups without letting a listing
      // supply the ID for another row with the same handle.
      const profiles = new Map<string, User | undefined>();
      const conflictingProfiles = new Set<string>();
      let profileCalls = 0;
      let skippedProfileCalls = 0;
      let unavailableProfiles = 0;
      // A handle lookup can name a different person after a rename/reassignment.
      // The immutable ID already present on the source row remains authoritative.
      const profileFor = (user: User): User => {
        const profile = profiles.get(user.username);
        const id = userId(user);
        return profile && (id === null || userId(profile) === id) ? profile : user;
      };
      const fragmentsFor = (users: User[]): IdentityFragment[] => {
        // Repeated author listings can carry different subsets of a profile.
        // Only fill gaps between rows with the same immutable account ID.
        // A fetched profile comes first: a listing beside it can carry an old handle.
        const fetched = new Set(profiles.values());
        const resolved = users.map(profileFor);
        const accounts = new Map<string, User>();
        for (const profile of [
          ...resolved.filter((profile) => fetched.has(profile)),
          ...resolved.filter((profile) => !fetched.has(profile)),
        ]) {
          const id = userId(profile);
          if (id === null) continue;
          const account = accounts.get(id);
          if (!account) {
            accounts.set(id, { ...profile });
            continue;
          }
          for (const key of [
            'name',
            'profile_image',
            'website_url',
            'github_username',
            'twitter_username',
          ] as const) {
            const value = profile[key];
            if (!hasText(account[key]) && hasText(value)) account[key] = value;
          }
        }
        return [...accounts.values()].flatMap((user) => userFragments(ctx, user));
      };
      const resolveProfiles = async (users: User[]) => {
        for (const user of users) {
          // Forem serialises the author of a deleted or hidden comment as
          // `user: {}`. With no username there is nobody to look up: asking
          // `/users/by_username?url=undefined` either 404s, failing the page
          // and parking the cursor on that article for good, or names a real
          // account called "undefined". The row is skipped by `userId` instead.
          if (!hasText(user?.username)) continue;
          if (profiles.has(user.username)) continue;
          profiles.set(user.username, undefined);
          if (ctx.config.profiles && profileCalls < ctx.config.maxProfileCalls) {
            profileCalls++;
            try {
              profiles.set(
                user.username,
                await api.request<User>('/users/by_username', { url: user.username }, ctx.signal),
              );
            } catch (error) {
              // A rename/deletion between listing and lookup must not strand
              // the page. Keep only the listing's stable-ID evidence; rows
              // without an ID are still skipped below. Other failures retry.
              if (!(error instanceof ApiError) || error.status !== 404) throw error;
              unavailableProfiles++;
            }
          } else {
            skippedProfileCalls++;
          }
        }
        for (const user of users) {
          const id = userId(user);
          const profile = profiles.get(user.username);
          if (id !== null && profile && userId(profile) !== id) conflictingProfiles.add(id);
        }
      };
      const profileWarnings = () => [
        ...(legacy
          ? ['Restarted an unscoped legacy DEV checkpoint from the first member page.']
          : []),
        ...(skippedProfileCalls
          ? [
              `Skipped ${skippedProfileCalls} DEV profile lookups because profiles is disabled or maxProfileCalls was reached; only listing fields are available for those users.`,
            ]
          : []),
        ...(unavailableProfiles
          ? [
              `${unavailableProfiles} DEV profiles were unavailable; only listing fields are available for those users.`,
            ]
          : []),
        ...(conflictingProfiles.size
          ? [
              `Ignored profile data for ${conflictingProfiles.size} DEV accounts whose lookup did not match the source numeric ID; only listing fields are available for those accounts.`,
            ]
          : []),
      ];
      const root = `/organizations/${encodeURIComponent(ctx.config.organization)}`;
      const params = { page: c.page, per_page: ctx.config.pageSize };
      if (c.stream === 'users') {
        const users = list<User>(await api.request(`${root}/users`, params, ctx.signal), 'users');
        // Organisation listings carry usernames but can omit stable IDs/social fields.
        await resolveProfiles(users);
        const skippedUsers = users.filter((u) => userId(profileFor(u)) === null).length;
        return {
          fragments: fragmentsFor(users),
          activities: [],
          stats: {
            users: users.length,
            skippedUsers,
            profileCalls,
            skippedProfileCalls,
          },
          warnings: [...skippedWarnings(skippedUsers), ...profileWarnings()],
          nextCursor: {
            ...c,
            ...(users.length === ctx.config.pageSize
              ? { page: c.page + 1 }
              : { stream: 'articles' as const, page: 1 }),
          },
        };
      }
      if (c.stream === 'articles') {
        const articles = list<Article>(
          await api.request(`${root}/articles`, params, ctx.signal),
          'articles',
        );
        // Article author payloads omit numeric IDs; resolve profiles to the same IDs as the member stream.
        await resolveProfiles(articles.map((a) => a.user));
        const skipped = articles.filter((a) => userId(profileFor(a.user)) === null).length;
        let invalidDates = 0;
        const activities = articles.flatMap((a) => {
          const id = userId(profileFor(a.user));
          if (id === null) return [];
          const at = providerTimestamp(a.published_at);
          if (!at) {
            invalidDates++;
            return [];
          }
          const markdown = hasText(a.body_markdown) ? a.body_markdown : undefined;
          return [
            activity(
              ctx,
              'dev',
              `article:${a.id}`,
              id,
              'article',
              at,
              {
                ...(hasText(a.title) ? { title: a.title } : {}),
                tags: a.tag_list ?? [],
                comments_count: a.comments_count ?? 0,
                public_reactions_count: a.public_reactions_count ?? 0,
              },
              a.url,
              markdown ?? a.body_html,
              markdown ? 'text' : 'html',
            ),
          ];
        });
        return {
          fragments: fragmentsFor(articles.map((a) => a.user)),
          activities,
          stats: {
            articles: articles.length,
            profileCalls,
            skippedProfileCalls,
            skippedArticles: skipped + invalidDates,
          },
          warnings: [
            ...skippedWarnings(skipped),
            ...(invalidDates
              ? ['DEV articles without a valid publication date were skipped.']
              : []),
            ...profileWarnings(),
          ],
          nextCursor: articles.length
            ? {
                ...c,
                stream: 'comments',
                articles: articles.map(({ id, title, url }) => ({ id, title, url })),
                articleIndex: 0,
                moreArticles: articles.length === ctx.config.pageSize,
              }
            : null,
        };
      }
      const savedArticle = c.articles[c.articleIndex];
      if (!savedArticle) throw new Error('Invalid DEV comment cursor: article missing.');
      const nextArticle: DevCursor | null =
        c.articleIndex + 1 < c.articles.length
          ? { ...c, articleIndex: c.articleIndex + 1, commentOffset: 0, commentAfter: null }
          : c.moreArticles
            ? {
                ...c,
                stream: 'articles',
                page: c.page + 1,
                articles: [],
                articleIndex: 0,
                commentOffset: 0,
                commentAfter: null,
              }
            : null;
      const org = /^\d+$/.test(ctx.config.organization)
        ? (await discover(ctx)).organization.username
        : ctx.config.organization;
      let article: Article | undefined;
      try {
        article = await api.request<Article>(`/articles/${savedArticle.id}`, {}, ctx.signal);
      } catch (error) {
        if (!(error instanceof ApiError) || ![403, 404, 410].includes(error.status)) throw error;
      }
      if (
        !article ||
        article.id !== savedArticle.id ||
        article.organization?.username?.toLowerCase() !== org.toLowerCase()
      )
        return {
          fragments: [],
          activities: [],
          stats: { skippedArticles: 1 },
          nextCursor: nextArticle,
        };
      const comments = list<Comment>(
        await api.request('/comments', { a_id: article.id }, ctx.signal),
        'comments',
      );
      // Forem offers positional root pagination, but each root still includes its
      // full subtree. Read that tree and resume by immutable numeric ID rather
      // than an offset into a DFS that changes whenever replies are added.
      const all: Comment[] = [];
      const parents = new Map<string, string>();
      const pending = [...comments];
      while (pending.length) {
        const comment = pending.pop();
        if (comment) {
          all.push(comment);
          const children = list<Comment>(comment.children ?? [], 'comment children');
          for (const child of children) parents.set(child.id_code, comment.id_code);
          pending.push(...children);
        }
      }
      const after = c.commentAfter == null ? null : commentId(c.commentAfter);
      const remaining = all
        .map((comment) => ({ comment, id: commentId(comment.id_code) }))
        .filter(({ id }) => after === null || id > after)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const slice = remaining.slice(0, ctx.config.pageSize).map(({ comment }) => comment);
      await resolveProfiles(slice.flatMap((comment) => (comment.user ? [comment.user] : [])));
      let invalidDates = 0;
      const activities = slice.flatMap((comment) => {
        const id = userId(comment.user ? profileFor(comment.user) : undefined);
        const at = providerTimestamp(comment.created_at);
        if (id === null) return [];
        if (!at) {
          invalidDates++;
          return [];
        }
        return [
          activity(
            ctx,
            'dev',
            `comment:${comment.id_code}`,
            id,
            'comment',
            at,
            {
              ...(hasText(article.title) ? { title: article.title } : {}),
              article_id: article.id,
              ...(parents.has(comment.id_code)
                ? { parent_comment_id: parents.get(comment.id_code) }
                : {}),
            },
            `${article.url}#comment-${comment.id_code}`,
            comment.body_html,
            'html',
          ),
        ];
      });
      const nextCursor: DevCursor | null =
        remaining.length > ctx.config.pageSize
          ? { ...c, commentAfter: slice.at(-1)?.id_code ?? null, commentOffset: 0 }
          : nextArticle;
      return {
        fragments: fragmentsFor(slice.flatMap((comment) => (comment.user ? [comment.user] : []))),
        activities,
        nextCursor,
        stats: {
          comments: activities.length,
          skippedComments: slice.length - activities.length,
          profileCalls,
          skippedProfileCalls,
        },
        warnings: [
          ...skippedWarnings(slice.length - activities.length - invalidDates),
          ...(invalidDates ? ['DEV comments without a valid creation date were skipped.'] : []),
          ...profileWarnings(),
        ],
      };
    },
  };
}
export const devConnector = createDevConnector();
