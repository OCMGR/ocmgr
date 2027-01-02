/**
 * @ocmgr/connector-github — PAT or GitHub App auth, org
 * discovery, cursor-based backfill over members, stargazers, forkers,
 * issue/PR/discussion authors and commenters, and commit authors, with profiles
 * batched over GraphQL, with signed native webhooks and App manifest setup.
 */

import { createHash } from 'node:crypto';
import type {
  ActivityEvent,
  BackfillPage,
  Connector,
  ConnectorContext,
  ConnectorSetup,
  IdentityFragment,
  VerifyResult,
} from '@ocmgr/core';
import {
  ConnectorCheckpointError,
  providerTimestamp,
  StalledPageError,
  transientBody,
  verificationFailure,
  verificationGuidance,
} from '@ocmgr/core';
import { createGitHubAppAuth } from './app.js';
import { GitHubClient, RequestError, type Sleeper } from './client.js';
import { advance, GitHubConfig, GitHubCursor, initialCursor, nextRepository } from './config.js';
import {
  commitAuthorFragments,
  type Profile,
  profileFragments,
  type RestUser,
  userExternalId,
  userFragments,
} from './fragments.js';
import { EmailScopeState, fetchProfiles } from './profiles.js';
import { fetchStream, hasNextRestPage, type RawCommit } from './streams.js';
import { parseGitHubWebhook, verifyGitHubWebhook } from './webhook.js';

export * from './app.js';
export * from './client.js';
export * from './config.js';
export * from './fragments.js';
export * from './instance-app.js';
export * from './profiles.js';
export * from './streams.js';
export * from './webhook.js';

export interface RepoInfo {
  fullName: string;
  name: string;
  fork: boolean;
  archived: boolean;
  private: boolean;
  url: string;
  stargazers: number;
  forks: number;
}

export interface GitHubDiscovery {
  avatarUrl?: string;
  org: string;
  repos: RepoInfo[];
}

export interface GitHubConnectorOptions {
  fetch?: typeof fetch;
  sleep?: Sleeper;
  now?: () => number;
  minRemaining?: number;
  /** Profiles remembered across pages before the least recently used are dropped. Default 20 000. */
  profileCacheSize?: number;
}

export const DEFAULT_PROFILE_CACHE_SIZE = 20_000;

interface CacheEntry {
  profile: Profile | null;
  /** Whether the query that produced it selected `email`. */
  withEmail: boolean;
}

/**
 * Login → profile (or `null` when unresolvable), bounded. A page only needs the
 * logins on it; remembering earlier pages avoids re-fetching the same people
 * across repos, but an org with 100k+ stargazers must not pin them all in
 * memory for the life of the process, so the least recently used fall out.
 *
 * Each backfill page retains the cache for its own provider authorisation.
 * A concurrent page may start a different cache without changing the one a
 * page already holds.
 */
export class ProfileCache {
  private readonly map = new Map<string, CacheEntry>();
  constructor(readonly maxSize: number = DEFAULT_PROFILE_CACHE_SIZE) {}
  get size(): number {
    return this.map.size;
  }
  has(login: string): boolean {
    return this.map.has(login);
  }
  /** Whether a run that `wantsEmail` still has to fetch this login. */
  needsFetch(login: string, wantsEmail: boolean): boolean {
    const entry = this.map.get(login);
    if (entry === undefined) return true;
    return wantsEmail && !entry.withEmail;
  }
  /**
   * Whether the cached profile for `login` is some other account than `id`:
   * the login was given up and taken since it was cached. Without a re-fetch
   * the account that holds it now never has its profile read while the stale
   * entry stays warm, which it does for as long as that account keeps appearing.
   */
  heldByAnother(login: string, id: number): boolean {
    const profile = this.map.get(login)?.profile;
    return profile !== undefined && profile !== null && profile.databaseId !== id;
  }
  get(login: string): Profile | null | undefined {
    const entry = this.map.get(login);
    if (entry === undefined) return undefined;
    this.map.delete(login);
    this.map.set(login, entry);
    return entry.profile;
  }
  set(login: string, profile: Profile | null, withEmail = true): void {
    this.map.delete(login);
    this.map.set(login, { profile, withEmail });
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
  clear(): void {
    this.map.clear();
  }
}

export type GitHubConnector = Connector<GitHubConfig, GitHubCursor, GitHubDiscovery> & {
  readonly profileCache: ProfileCache;
};

export const setup: ConnectorSetup = {
  ownApp: {
    vendor: 'GitHub',
    customerApp: true,
    instance: {
      description: 'Install Datum’s GitHub App in your organization.',
      values: [
        {
          label: 'Permission',
          kind: 'text',
          value:
            'Read the organization and selected repositories; approve the permissions shown by GitHub.',
        },
      ],
      note: 'No app registration needed.',
    },
    steps: [
      {
        title: 'Create and install the generated app',
        link: {
          label: 'Register a GitHub App from a manifest',
          url: 'https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest',
        },
        instruction:
          'Enter your organization and press Connect. Datum generates the app manifest, then GitHub asks an organization owner to create and install it. Datum stores the returned credentials in the vault.',
        values: [],
        inputs: ['org'],
      },
      {
        title: 'Or use a personal access token',
        instruction:
          'A classic token is an alternative to the app. Add repo only for private repositories you want included; enter the token in Advanced settings.',
        values: [
          {
            label: 'Token scopes',
            kind: 'scopes',
            value: ['read:org', 'read:user', 'user:email', 'public_repo'],
          },
          {
            label: 'Private repositories',
            kind: 'scope',
            value: 'repo',
          },
        ],
        optional: true,
        link: {
          url: 'https://github.com/settings/tokens/new?scopes=read:org,read:user,user:email,public_repo&description=ocmgr',
          label: 'Open GitHub tokens',
        },
      },
    ],
  },
  inputs: [
    ...['app_id', 'client_id', 'client_secret', 'webhook_secret', 'pem'].map((name) => ({
      name,
      label: name,
      kind: 'secret' as const,
      required: false,
      description: 'Stored automatically by the organization-owned GitHub App manifest flow.',
    })),
    {
      name: 'org',
      label: 'GitHub organization',
      kind: 'string',
      required: true,
      description: 'The organization login, e.g. `ocmgr-dev`.',
    },
    {
      name: 'token',
      label: 'Personal access token',
      kind: 'secret',
      required: false,
      env: 'GITHUB_TOKEN',
      description:
        'Classic token with read:org, read:user, user:email and public_repo (repo for private repositories), or connect the organization-owned GitHub App.',
    },
  ],
  humanSteps: [
    {
      human_url:
        'https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest',
      what_to_say:
        'Enter your organization in GitHub organization and press Connect. In the GitHub window, signed in as an organization owner, create and install the Datum app for the organization; its credentials are stored in the vault. A classic token is an alternative (below). At a terminal: ocmgr connection connect <id>.',
    },
    {
      human_url:
        'https://github.com/settings/tokens/new?scopes=read:org,read:user,user:email,public_repo&description=ocmgr',
      what_to_say:
        'Alternative to the app: create a classic personal access token with read:org, read:user, user:email and public_repo (add repo if the organization has private repositories you want included). Enter it in Personal access token under Advanced settings. It is only used to read.',
    },
  ],
  verify: {
    description:
      'For a GitHub App, verifies its JWT, organization installation, required permissions and recent webhook deliveries. For a PAT, calls GET /user and GET /orgs/{org} and reports the token owner and remaining rate limit.',
  },
};

interface RepoRow {
  owner?: { login?: string; avatar_url?: string };
  full_name: string;
  name: string;
  fork: boolean;
  archived: boolean;
  private: boolean;
  html_url: string;
  stargazers_count: number;
  forks_count: number;
}

type RepositoryMetadata = Pick<RepoRow, 'full_name' | 'fork' | 'archived' | 'private'> & {
  visibility?: string;
};

function selectedRepository(
  config: GitHubConfig,
  fullName: string,
  selected = config.repos && new Set(config.repos.map((r) => r.toLowerCase())),
): boolean {
  const normalized = fullName.toLowerCase();
  const [owner, name, ...extra] = normalized.split('/');
  return (
    owner === config.org.toLowerCase() &&
    !!name &&
    extra.length === 0 &&
    /^[a-z0-9_.-]+$/.test(name) &&
    name !== '.' &&
    name !== '..' &&
    (!selected || selected.has(normalized) || selected.has(name))
  );
}

function includedRepository(config: GitHubConfig, data: Pick<RepoRow, 'fork' | 'archived'>) {
  return (
    (config.includeForks || data.fork === false) &&
    (config.includeArchived || data.archived === false)
  );
}

/** A saved repository name is a position. Its current owner and selection determine access. */
async function currentRepository(client: GitHubClient, config: GitHubConfig, fullName: string) {
  if (!selectedRepository(config, fullName)) return null;
  const [owner, repo] = fullName.split('/');
  try {
    const { data } = await client.request<RepositoryMetadata>('GET /repos/{owner}/{repo}', {
      owner,
      repo,
    });
    return data.full_name?.toLowerCase() === fullName.toLowerCase() &&
      includedRepository(config, data)
      ? data
      : null;
  } catch (error) {
    if (error instanceof RequestError && [404, 410, 451].includes(error.status)) return null;
    throw error;
  }
}

export function createGitHubConnector(options: GitHubConnectorOptions = {}): GitHubConnector {
  let recentProfiles = new ProfileCache(options.profileCacheSize);
  let recentScope: string | undefined;
  const profilesFor = (scope: string) => {
    if (recentScope !== undefined && recentScope !== scope)
      recentProfiles = new ProfileCache(options.profileCacheSize);
    recentScope = scope;
    return recentProfiles;
  };
  const appAuth = createGitHubAppAuth(options);
  // Whether this run's token can read `email`. Held across the pages of one
  // ingest run so a token without `read:user` costs one refused request, not
  // one per profile batch, and is re-probed on the next run.
  const emailScope = new EmailScopeState();

  // One client per call: the token, logger and abort signal all belong to the
  // context, and the client holds no state worth keeping beyond its counters.
  //
  // `interactive` is for the calls somebody is waiting on — `verify` (REST, MCP,
  // the CLI) and the tone re-read — which make a handful of requests and must
  // never sleep to the rate-limit reset, up to an hour, inside a served request.
  // A token a queued backfill has run down to its reserve is the ordinary case,
  // not an edge: those pages defer exactly there. So the reserve does not apply
  // (a handful of requests is what it is kept for) and a real limit is thrown
  // as `ConnectorRateLimitError` rather than waited out.
  const clientFor = async (
    ctx: ConnectorContext<GitHubConfig>,
    { interactive = false, token }: { interactive?: boolean; token?: string } = {},
  ): Promise<GitHubClient> =>
    new GitHubClient({
      token: token ?? (await appAuth.token(ctx)),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(interactive
        ? { minRemaining: 0 }
        : options.minRemaining !== undefined
          ? { minRemaining: options.minRemaining }
          : {}),
      ...(ctx.log !== undefined ? { log: ctx.log } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      deferRateLimits: interactive || (ctx.deferRateLimits ?? false),
    });

  // `interactive` when somebody is waiting on it (`list_discovered_targets` over
  // REST, MCP or the CLI); a backfill page discovers with its own client's rules.
  const discover = async (
    ctx: ConnectorContext<GitHubConfig>,
    { interactive = false }: { interactive?: boolean } = {},
  ): Promise<GitHubDiscovery> => {
    const client = await clientFor(ctx, { interactive });
    const selected = ctx.config.repos && new Set(ctx.config.repos.map((r) => r.toLowerCase()));
    const byName = new Map<string, RepoInfo>();
    const perPage = 100;
    let avatarUrl: string | undefined;
    for (let page = 1; ; page += 1) {
      const res = await client.request<RepoRow[]>('GET /orgs/{org}/repos', {
        org: ctx.config.org,
        type: 'all',
        sort: 'full_name',
        per_page: perPage,
        page,
      });
      for (const r of res.data) {
        if (r.owner?.login?.toLowerCase() === ctx.config.org.toLowerCase() && r.owner.avatar_url)
          avatarUrl = r.owner.avatar_url;
        if (
          !selectedRepository(ctx.config, r.full_name, selected) ||
          !includedRepository(ctx.config, r)
        )
          continue;
        // Pages can overlap while the listing changes. Keep the first selected
        // spelling so a resumed walk visits each repository only once.
        const key = r.full_name.toLowerCase();
        if (byName.has(key)) continue;
        byName.set(key, {
          fullName: r.full_name,
          name: r.name,
          fork: r.fork,
          archived: r.archived,
          private: r.private,
          url: r.html_url,
          stargazers: r.stargazers_count,
          forks: r.forks_count,
        });
      }
      if (!hasNextRestPage(res.headers, res.data.length, perPage)) break;
    }
    const repos = [...byName.values()];
    repos.sort((a, b) => a.fullName.localeCompare(b.fullName));
    return { org: ctx.config.org, repos, ...(avatarUrl ? { avatarUrl } : {}) };
  };

  const resolveProfiles = async (
    client: GitHubClient,
    ctx: ConnectorContext<GitHubConfig>,
    profileCache: ProfileCache,
    scope: string,
    users: ReadonlyMap<string, RestUser>,
  ) => {
    // Keep this page's hits and fresh results separately. Adding new profiles
    // to the bounded cache can evict either before we build the fragments.
    const profiles = new Map<string, Profile | null>();
    const missing: string[] = [];
    const wantsEmail = emailScope.wantsEmail(scope);
    for (const [login, user] of users) {
      if (profileCache.needsFetch(login, wantsEmail) || profileCache.heldByAnother(login, user.id))
        missing.push(login);
      else profiles.set(login, profileCache.get(login) ?? null);
    }
    if (!missing.length) return { profiles, lookups: 0 };
    const found = await fetchProfiles(client, missing, {
      emailScope,
      runId: scope,
      ...(ctx.log !== undefined ? { log: ctx.log } : {}),
    });
    // Asked after the call, not before: a batch that discovered the missing
    // scope was retried without `email`, so nothing it returned carries one.
    // Marking the odd pre-downgrade profile as email-less too only costs one
    // re-fetch on a run that can actually read the field.
    const withEmail = emailScope.wantsEmail(scope);
    for (const [login, p] of found) {
      profiles.set(login, p);
      profileCache.set(login, p, withEmail);
    }
    return { profiles, lookups: missing.length };
  };

  const finishCommits = (
    ctx: ConnectorContext<GitHubConfig>,
    commits: readonly RawCommit[],
    repoFullName: string,
  ) => {
    const fragments: IdentityFragment[] = [];
    const activities: ActivityEvent[] = [];
    let skippedActivityDates = 0;
    for (const c of commits) {
      // The REST author date is optional. An absent date still permits the
      // original profile observations, never an undated activity.
      const occurredAt = providerTimestamp(c.author.date);
      if (!occurredAt) {
        skippedActivityDates++;
        if (c.author.date != null) continue;
      }
      const externalId = `commit:${c.sha}`;
      const result = commitAuthorFragments(ctx, c.author, externalId);
      if (result === null) continue;
      fragments.push(...result.fragments);
      if (!occurredAt) continue;
      activities.push({
        source: 'github',
        connectionId: ctx.connectionId,
        externalId,
        identityExternalId: result.externalId,
        type: 'commit',
        occurredAt,
        ref: c.htmlUrl,
        payload: { repo: repoFullName },
        ingestRunId: ctx.ingestRunId,
      });
    }
    return { fragments, activities, skippedActivityDates };
  };

  return {
    name: 'github',
    source: 'github',
    durableState: true,
    polling: { intervalMinutes: 1440, defaultEnabled: true, walk: 'reconciliation' },
    webhookSecretKey: 'webhook_secret',
    setup,
    configSchema: GitHubConfig,
    cursorSchema: GitHubCursor,
    get profileCache() {
      return recentProfiles;
    },

    async readActivityBodies(ctx, events) {
      const client = await clientFor(ctx, { interactive: true });
      const bodies = new Map<string, string>();
      const checked = new Map<string, boolean>();
      const allowedRepository = async (owner: string, repo: string) => {
        const fullName = `${owner}/${repo}`.toLowerCase();
        const cached = checked.get(fullName);
        if (cached !== undefined) return cached;
        const allowed = (await currentRepository(client, ctx.config, fullName)) !== null;
        checked.set(fullName, allowed);
        return allowed;
      };
      // An issue or comment deleted since it was ingested has no body to read:
      // it is skipped like any event without one, not a failed evaluation.
      const bodyUnlessGone = async (
        route: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        try {
          return (await client.request<{ body?: string }>(route, params)).data.body;
        } catch (err) {
          if (err instanceof RequestError && (err.status === 404 || err.status === 410))
            return undefined;
          throw err;
        }
      };
      for (const event of events) {
        let raw: unknown;
        const issue = /^(?:issue|pr):([^/#:]+)\/([^/#:]+)#(\d+)$/.exec(event.externalId);
        const comment = /^(comment|review_comment):([^/:]+)\/([^/:]+):(\d+)$/.exec(
          event.externalId,
        );
        const discussion = /^discussion:([^/#:]+)\/([^/#:]+)#(\d+)$/.exec(event.externalId);
        // A global node id is base64url after its type prefix (`DC_kwDO…`),
        // so `-` is as much a part of it as `_`.
        const discussionComment =
          /^discussion_comment:([^/#:]+)\/([^/#:]+):([A-Za-z0-9_=-]+)$/.exec(event.externalId);
        const owner = issue?.[1] ?? comment?.[2] ?? discussion?.[1] ?? discussionComment?.[1];
        const repo = issue?.[2] ?? comment?.[3] ?? discussion?.[2] ?? discussionComment?.[2];
        if (!owner || !repo || !(await allowedRepository(owner, repo))) continue;
        if (issue) {
          raw = await bodyUnlessGone('GET /repos/{owner}/{repo}/issues/{issue_number}', {
            owner: issue[1],
            repo: issue[2],
            issue_number: Number(issue[3]),
          });
        } else if (comment) {
          raw = await bodyUnlessGone(
            comment[1] === 'comment'
              ? 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}'
              : 'GET /repos/{owner}/{repo}/pulls/comments/{comment_id}',
            { owner: comment[2], repo: comment[3], comment_id: Number(comment[4]) },
          );
        } else if (discussion) {
          raw = (
            await client.graphql<{ repository?: { discussion?: { body?: string } } }>(
              'query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){discussion(number:$number){body}}}',
              { owner: discussion[1], repo: discussion[2], number: Number(discussion[3]) },
            )
          ).data?.repository?.discussion?.body;
        } else if (discussionComment) {
          // Node IDs still resolve after a discussion moves. Check its repository
          // before requesting words and again on the response that carries them.
          const nodeInRepo = async (readBody: boolean) => {
            const { data } = await client.graphql<{
              node?: { body?: string; discussion?: { repository?: { nameWithOwner?: string } } };
            }>(
              'query($id:ID!,$readBody:Boolean!){node(id:$id){... on DiscussionComment{body @include(if:$readBody) discussion{repository{nameWithOwner}}}}}',
              { id: discussionComment[3], readBody },
            );
            const node = data?.node;
            return node?.discussion?.repository?.nameWithOwner?.toLowerCase() ===
              `${owner}/${repo}`.toLowerCase()
              ? node
              : undefined;
          };
          if (await nodeInRepo(false)) raw = (await nodeInRepo(true))?.body;
        }
        const body = transientBody(raw).body;
        if (body) bodies.set(event.externalId, body);
      }
      return bodies;
    },
    async logo(ctx) {
      const client = await clientFor(ctx);
      const org = await client.request<{ avatar_url?: string }>('GET /orgs/{org}', {
        org: ctx.config.org,
      });
      return org.data.avatar_url ? { url: org.data.avatar_url, maybeIdenticon: true } : null;
    },
    async verify(ctx): Promise<VerifyResult> {
      try {
        if (
          ctx.credentials.app_owner === 'instance' ||
          ctx.credentials.app_id ||
          ctx.credentials.pem
        )
          return await appAuth.verify(ctx);
        const client = await clientFor(ctx, { interactive: true });
        const me = await client.request<{ login: string }>('GET /user');
        const org = await client.request<{ login: string; public_repos: number }>(
          'GET /orgs/{org}',
          { org: ctx.config.org },
        );
        // Classic tokens report their scopes; fine-grained tokens and GitHub Apps do not.
        const scopes = String(me.headers['x-oauth-scopes'] ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        const missing = ['read:org', 'read:user'].filter((s) => !scopes.includes(s));
        const scopeNote =
          scopes.length > 0 && missing.length > 0
            ? `; token lacks ${missing.join(', ')} (private members and profiles may be hidden)`
            : '';
        return {
          ok: true,
          message: `token belongs to ${me.data.login}; ${org.data.login} has ${org.data.public_repos} public repos${scopeNote}`,
          details: {
            auth: 'token',
            login: me.data.login,
            org: org.data.login,
            scopes,
            rateLimitRemaining: org.headers['x-ratelimit-remaining'] ?? null,
          },
        };
      } catch (err) {
        const github = verificationGuidance.github;
        let message = verificationFailure('github', err);
        if (
          !ctx.credentials.token &&
          !ctx.credentials.app_id &&
          !ctx.credentials.pem &&
          ctx.credentials.app_owner !== 'instance'
        )
          message = github.missing;
        else if (
          err instanceof RequestError &&
          err.status === 403 &&
          err.response?.headers['x-ratelimit-remaining'] === '0'
        )
          message = verificationFailure('github', err, 'limit');
        else if (err instanceof Error) {
          if (err.message === 'GitHub App private key is invalid') message = github.key;
          if (err.message === 'GitHub App installation is suspended') message = github.suspended;
          // Instance-app grant failures are fixed local copy; keep their repair step.
          if (err.message === github.instance) message = github.instance;
          if (err.message === github.reconnect) message = github.reconnect;
          if (/^Install the GitHub App in .+, then verify again$/.test(err.message))
            message = github.install;
          if (err.message === github.control) message = github.control;
          if (
            err.message === 'GitHub App request could not be completed' ||
            err.message === 'Control could not complete the GitHub App request. Try again later.'
          )
            message = verificationFailure('github', err, 'network');
        }
        return { ok: false, message, details: {} };
      }
    },

    discover: (ctx) => discover(ctx, { interactive: true }),
    verifyWebhook: verifyGitHubWebhook,
    async handleWebhook(ctx, req) {
      return parseGitHubWebhook(ctx, req, async (fullName, sha) => {
        const [owner, repo] = fullName.split('/');
        const client = await clientFor(ctx);
        const result = await client.request<{
          author: RestUser | null;
          commit: { author: { name: string; email: string; date: string } };
        }>('GET /repos/{owner}/{repo}/commits/{ref}', { owner, repo, ref: sha });
        return { user: result.data.author, ...result.data.commit.author };
      });
    },

    async backfill(ctx, cursor): Promise<BackfillPage<GitHubCursor>> {
      const restPosition = cursor?.stream !== 'stars' && cursor?.stream !== 'discussions';
      if (restPosition && cursor?.perPage !== undefined && cursor.perPage !== ctx.config.perPage)
        throw new ConnectorCheckpointError(
          'GitHub cursor page size changed; restart the backfill with --cursor null.',
        );
      const legacyPageSize = restPosition && cursor !== null && cursor.perPage === undefined;
      const token = await appAuth.token(ctx);
      const client = await clientFor(ctx, { token });
      // A login can resolve to different fields under two credentials. Recheck
      // at each new run even if a provider narrowed an existing token in place.
      const profileScope = createHash('sha256')
        .update(JSON.stringify([ctx.connectionId, ctx.ingestRunId, token]))
        .digest('hex');
      const profileCache = profilesFor(profileScope);
      const before = { ...client.stats };
      ctx.signal?.throwIfAborted();
      let repos: string[];
      let orgAvatarUrl: string | undefined;
      let cur: GitHubCursor;
      if (cursor === null) {
        const found = await discover(ctx);
        orgAvatarUrl = found.avatarUrl;
        repos = found.repos.map((r) => r.fullName);
        cur = initialCursor(repos);
      } else {
        repos = cursor.repos ?? (await discover(ctx)).repos.map((r) => r.fullName);
        // Keep the deliberately snapshotted repo list, but replay legacy pages
        // whose original REST page size cannot be recovered.
        cur = legacyPageSize ? initialCursor(repos) : { ...cursor, repos };
      }
      const org = ctx.config.org.toLowerCase();
      // A cursor may be past members without evidence from earlier pages.
      // Restart once, then carry the versioned walk through ordinary page
      // checkpoints (including retries).
      if (
        ctx.pieceStore !== undefined &&
        ctx.pieceStore['github:membershipEvidenceOrg'] !== org &&
        cur.membershipEvidenceOrg !== org
      )
        cur = initialCursor(repos);
      if (cur.stream === 'members' && cur.page === 1 && cur.repoIndex === 0)
        cur = { ...cur, membershipEvidenceOrg: org };
      cur = { ...cur, perPage: ctx.config.perPage };
      const statsOf = (extra: Record<string, number> = {}): Record<string, number> => ({
        requests: client.stats.requests - before.requests,
        sleeps: client.stats.sleeps - before.sleeps,
        retries: client.stats.retries - before.retries,
        profileCacheSize: profileCache.size,
        ...extra,
      });
      // A degradation lasts for the run, so it belongs on every page it was
      // true for; `runBackfill` deduplicates them onto the report.
      const warningsOf = (): { warnings?: string[] } => {
        const w = emailScope.warning(profileScope);
        const warnings = [
          ...(legacyPageSize
            ? [
                'Restarted a legacy GitHub checkpoint without its original page size from the first member page.',
              ]
            : []),
          ...(w === null ? [] : [w]),
        ];
        return warnings.length ? { warnings } : {};
      };
      const logoStore = orgAvatarUrl
        ? { pieceStore: { ...ctx.pieceStore, 'github:orgAvatar': { org, url: orgAvatarUrl } } }
        : {};
      const done = (): BackfillPage<GitHubCursor> => ({
        ...logoStore,
        fragments: [],
        activities: [],
        nextCursor: null,
        stats: statsOf(),
        ...warningsOf(),
      });

      // A members cursor belongs to the very first step only.
      if (cur.stream === 'members' && cur.repoIndex !== 0) {
        const next = advance(cur, repos);
        if (next === null) return done();
        cur = next;
      }
      if (cur.stream !== 'members' && cur.repoIndex >= repos.length) return done();

      const repo = cur.stream === 'members' ? null : (repos[cur.repoIndex] ?? null);
      const skipRepository = (): BackfillPage<GitHubCursor> => ({
        ...done(),
        nextCursor: nextRepository(cur, repos),
        stats: statsOf({ skippedRepositories: 1 }),
      });
      const metadata = repo === null ? null : await currentRepository(client, ctx.config, repo);
      if (repo !== null && metadata === null) return skipRepository();
      const page = await fetchStream(client, ctx, ctx.config, cur, repo);
      if (page.unavailable !== undefined) {
        ctx.log?.('github: stream unavailable, skipping', {
          repo,
          stream: cur.stream,
          reason: page.unavailable,
        });
        return {
          fragments: [],
          activities: [],
          nextCursor: advance(cur, repos),
          ...logoStore,
          stats: statsOf({ skippedStreams: 1 }),
          ...warningsOf(),
        };
      }

      if (page.truncated !== undefined) {
        ctx.log?.('github: GitHub refused to page further, stream truncated', {
          repo,
          stream: cur.stream,
          page: cur.page,
          reason: page.truncated,
        });
      }
      const fragments = [...page.fragments];
      const activities = page.activities.flatMap((activity) => {
        const occurredAt = providerTimestamp(activity.occurredAt);
        return occurredAt ? [{ ...activity, occurredAt }] : [];
      });
      let skippedActivityDates = page.activities.length - activities.length;
      if (
        repo !== null &&
        (activities.length || page.commits.length || fragments.length || page.users.size)
      ) {
        // Recheck before retaining the page: visibility can change during a walk.
        const latest = await currentRepository(client, ctx.config, repo);
        if (!latest) return skipRepository();
        const publicRepo =
          metadata?.private === false &&
          metadata.visibility === 'public' &&
          latest.private === false &&
          latest.visibility === 'public';
        for (const activity of activities) {
          activity.payload.networkVisibility = publicRepo ? 'public' : 'restricted';
          if (!publicRepo) delete activity.context;
        }
      }
      if (repo !== null && page.commits.length > 0) {
        const finished = finishCommits(ctx, page.commits, repo);
        skippedActivityDates += finished.skippedActivityDates;
        fragments.push(...finished.fragments);
        activities.push(...finished.activities);
      }
      const { profiles, lookups } = await resolveProfiles(
        client,
        ctx,
        profileCache,
        profileScope,
        page.users,
      );

      // A stream may already have emitted these users' base fragments.
      const covered = new Set(fragments.map((f) => f.externalId));
      for (const [login, user] of page.users) {
        const p = profiles.get(login);
        // The cache is keyed on a login and outlives runs, and GitHub releases
        // a login when its owner renames: a cached profile for somebody else
        // must not put their name and address back on their own identity under
        // a handle they gave up.
        if (p?.databaseId !== user.id) {
          if (!covered.has(userExternalId(user.id))) fragments.push(...userFragments(ctx, user));
          continue;
        }
        // A later batch may have learned that GitHub withdrew email access
        // during this run, after an earlier page had already cached the field.
        const profile = emailScope.wantsEmail(profileScope) ? p : { ...p, email: null };
        fragments.push(...profileFragments(ctx, profile));
      }

      const pieceStore = { ...ctx.pieceStore };
      if (orgAvatarUrl) pieceStore['github:orgAvatar'] = { org, url: orgAvatarUrl };
      if (
        cur.stream === 'members' &&
        cur.membershipEvidenceOrg === org &&
        page.nextPage === null &&
        page.truncated === undefined
      )
        pieceStore['github:membershipEvidenceOrg'] = org;
      const nextCursor =
        page.nextPage !== null
          ? { ...cur, page: page.nextPage, discussion: page.discussion }
          : advance(cur, repos);
      const result = {
        fragments,
        activities,
        nextCursor,
        pieceStore,
        stats: statsOf({
          skippedActivityDates,
          profileLookups: lookups,
          usersSeen: page.users.size,
          truncatedStreams: page.truncated !== undefined ? 1 : 0,
          truncatedDiscussionComments: page.truncatedComments,
          unavailableDiscussionChildren: page.unavailableChildren ?? 0,
        }),
        ...warningsOf(),
      };
      if (page.stalled)
        throw new StalledPageError('GitHub next page did not advance', {
          ...result,
          nextCursor: cur,
        });
      return result;
    },
  };
}

/** The default instance: real fetch, real sleeper. */
export const githubConnector: GitHubConnector = createGitHubConnector();

export * from './redelivery.js';
