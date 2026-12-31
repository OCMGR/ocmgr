/**
 * One page of one stream. REST streams page with `page`/`per_page`; stars and
 * discussions page with a GraphQL `after` cursor (REST caps stargazer paging at
 * 400 pages, so a 100k-star repo cannot be walked over REST). A stream a repo
 * cannot serve (404 gone, 409 empty, 410/451 blocked, discussions disabled) is
 * reported as `unavailable`, and a REST list GitHub refuses to page further
 * (422 "pagination is limited") as `truncated`, so the walk moves on instead
 * of failing the run.
 */
import type { ActivityEvent, ConnectorContext, IdentityFragment } from '@ocmgr/core';
import { transientBody } from '@ocmgr/core';
import { type GitHubClient, RequestError } from './client.js';
import type { DiscussionWalk, GitHubConfig, GitHubCursor } from './config.js';
import {
  type CommitAuthor,
  isHumanUser,
  type RestUser,
  userExternalId,
  userFragments,
} from './fragments.js';

type Ctx = Pick<ConnectorContext, 'connectionId' | 'ingestRunId'> & { now(): string };

export interface RawCommit {
  sha: string;
  htmlUrl: string;
  author: CommitAuthor;
}

export interface StreamPage {
  /** REST users seen on this page, keyed by login, for the profile lookup. */
  users: Map<string, RestUser>;
  fragments: IdentityFragment[];
  activities: ActivityEvent[];
  /** Raw commit authors for the connector to turn into fragments and activities. */
  commits: RawCommit[];
  nextPage: number | string | null;
  /** The repo cannot serve this stream at all; nothing was read. */
  unavailable?: string;
  /** GitHub refused to page further; what was read so far is kept. */
  truncated?: string;
  /** Bounded child walk, retained until all accessible pages are drained. */
  discussion?: DiscussionWalk;
  unavailableChildren?: number;
  /** Legacy report field; complete walks do not truncate comments. */
  truncatedComments: number;
}

function emptyPage(): StreamPage {
  return {
    users: new Map(),
    fragments: [],
    activities: [],
    commits: [],
    nextPage: null,
    truncatedComments: 0,
  };
}

function activity(
  ctx: Ctx,
  externalId: string,
  identityExternalId: string,
  type: string,
  occurredAt: string,
  ref: string,
  payload: Record<string, unknown> = {},
  body?: string,
): ActivityEvent {
  return {
    ...transientBody(body),
    source: 'github',
    connectionId: ctx.connectionId,
    externalId,
    identityExternalId,
    type,
    occurredAt,
    ref,
    payload,
    ingestRunId: ctx.ingestRunId,
  };
}

function isUser(u: unknown): u is RestUser {
  return (
    typeof u === 'object' &&
    u !== null &&
    typeof (u as RestUser).id === 'number' &&
    typeof (u as RestUser).login === 'string'
  );
}

function splitRepo(fullName: string): { owner: string; repo: string } {
  const [owner, repo] = fullName.split('/');
  if (owner === undefined || repo === undefined || repo.length === 0) {
    throw new Error(`repo must be owner/name, got ${fullName}`);
  }
  return { owner, repo };
}

function unavailableReason(err: unknown): string | null {
  if (!(err instanceof RequestError)) return null;
  if ([404, 409, 410, 451].includes(err.status)) return `${err.status}: ${err.message}`;
  if (err.status === 403 && /disabled|blocked|not accessible/i.test(err.message)) {
    return `403: ${err.message}`;
  }
  return null;
}

/** GitHub's hard cap on REST list paging (400 pages for forks and similar lists). */
function truncationReason(err: unknown): string | null {
  if (!(err instanceof RequestError)) return null;
  if (err.status === 422 && /pagination is limited/i.test(err.message)) {
    return `422: ${err.message}`;
  }
  return null;
}

/**
 * GraphQL errors that mean "this repo cannot serve this stream" rather than
 * "the query failed". Anything else must fail the page: silently treating a
 * transient error as `unavailable` would skip a whole stream and the run would
 * never come back for it.
 */
function gqlUnavailableReason(
  errors: readonly { type?: string; message: string }[],
): string | null {
  let reason: string | null = null;
  for (const e of errors) {
    if (e.type === 'NOT_FOUND' || e.type === 'FORBIDDEN') {
      reason ??= `${e.type}: ${e.message}`;
    } else if (
      /could not resolve to a repository|not enabled|disabled|has been blocked/i.test(e.message)
    ) {
      reason ??= e.message;
    } else return null;
  }
  return reason;
}

/** `true` when GitHub's `link` header offers a `rel="next"`. */
function hasNextLink(headers: Record<string, string | number | undefined>): boolean | null {
  const link = headers.link;
  if (typeof link !== 'string' || link.length === 0) return null;
  return /;\s*rel="next"/.test(link);
}

/**
 * Fetch a REST list page and remember every embedded user. Paging follows the
 * `link` header when GitHub sends one: a short page is not proof that the list
 * ended (filtered lists can return fewer than `per_page` and still have a next
 * page), and a page that happens to be exactly full is not proof that it did not.
 */
async function restList<T>(
  client: GitHubClient,
  page: StreamPage,
  route: string,
  params: Record<string, unknown>,
  perPage: number,
  pageNo: number,
): Promise<T[]> {
  const res = await client.request<T[]>(route, { ...params, per_page: perPage, page: pageNo });
  const next = hasNextLink(res.headers);
  const more = next ?? res.data.length >= perPage;
  page.nextPage = more ? pageNo + 1 : null;
  return res.data;
}

function remember(page: StreamPage, u: unknown): RestUser | null {
  if (!isUser(u)) return null;
  if (!isHumanUser(u)) return null;
  page.users.set(u.login, u);
  return u;
}

const STARGAZERS_QUERY = `
query($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    stargazers(first: $first, after: $after, orderBy: { field: STARRED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      edges { starredAt node { databaseId login avatarUrl url } }
    }
  }
}`;

interface StargazersData {
  repository: {
    stargazers: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      edges: Array<{ starredAt: string; node: GqlAuthor | null }>;
    };
  } | null;
}

const DISCUSSION_COMMENT_FIELDS = `id body url createdAt
  author { login ... on User { databaseId avatarUrl url } }
  replyTo { id }
  replies(first: 1) { totalCount }`;
const DISCUSSIONS_QUERY = `
query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    discussions(first: 1, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title body url createdAt
        author { login ... on User { databaseId avatarUrl url } }
        comments(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes { ${DISCUSSION_COMMENT_FIELDS} }
        }
      }
    }
  }
}`;
const DISCUSSION_COMMENTS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { ${DISCUSSION_COMMENT_FIELDS} }
      }
    }
  }
}`;
const DISCUSSION_REPLIES_QUERY = `
query($id: ID!, $after: String, $readReplies: Boolean!) {
  node(id: $id) { ... on DiscussionComment {
    discussion { number repository { nameWithOwner } }
    replies(first: 100, after: $after) @include(if: $readReplies) {
      pageInfo { hasNextPage endCursor }
      nodes { id body url createdAt replyTo { id }
        author { login ... on User { databaseId avatarUrl url } } }
    }
  } }
}`;
interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}
interface DiscussionComment {
  id: string;
  body?: string;
  url: string;
  createdAt: string;
  author: GqlAuthor | null;
  replyTo?: { id: string } | null;
  replies?: { totalCount: number };
}
interface DiscussionComments {
  pageInfo: PageInfo;
  nodes: (DiscussionComment | null)[];
}
function nextGraphqlPage(info: PageInfo | undefined): string | null {
  if (!info?.hasNextPage) return null;
  if (!info.endCursor) throw new Error('github: missing discussion page cursor');
  return info.endCursor;
}

interface GqlAuthor {
  login: string;
  databaseId?: number | null;
  avatarUrl?: string;
  url?: string;
}

interface DiscussionsData {
  repository: {
    discussions: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{
        number: number;
        title?: string;
        body?: string;
        url: string;
        createdAt: string;
        author: GqlAuthor | null;
        comments: DiscussionComments;
      }>;
    };
  } | null;
}

/** Only `User` nodes carry `databaseId` in these queries, so bots and orgs fall out here. */
function gqlUser(page: StreamPage, a: GqlAuthor | null): RestUser | null {
  if (a === null || a.databaseId === undefined || a.databaseId === null) return null;
  return remember(page, {
    id: a.databaseId,
    login: a.login,
    ...(a.avatarUrl !== undefined ? { avatar_url: a.avatarUrl } : {}),
    ...(a.url !== undefined ? { html_url: a.url } : {}),
  });
}

export async function fetchStream(
  client: GitHubClient,
  ctx: Ctx,
  config: GitHubConfig,
  cursor: GitHubCursor,
  repoFullName: string | null,
): Promise<StreamPage> {
  const page = emptyPage();
  const perPage = config.perPage;
  const pageNo = typeof cursor.page === 'number' ? cursor.page : 1;
  try {
    if (cursor.stream === 'members') {
      const rows = await restList<RestUser>(
        client,
        page,
        'GET /orgs/{org}/members',
        { org: config.org },
        perPage,
        pageNo,
      );
      for (const raw of rows) {
        const user = remember(page, raw);
        if (user === null) continue;
        // Only this endpoint asserts org membership. Stars, issues, forks and
        // repository-collaborator webhooks say nothing about who belongs here.
        page.fragments.push(...userFragments(ctx, user), {
          source: 'github',
          connectionId: ctx.connectionId,
          ingestRunId: ctx.ingestRunId,
          externalId: userExternalId(user.id),
          field: 'github_org',
          value: config.org.toLowerCase(),
          verified: true,
          observedAt: ctx.now(),
        });
      }
      return page;
    }
    if (repoFullName === null) throw new Error(`stream ${cursor.stream} needs a repo`);
    const { owner, repo } = splitRepo(repoFullName);
    const repoUrl = `https://github.com/${repoFullName}`;

    switch (cursor.stream) {
      case 'stars': {
        const after = typeof cursor.page === 'string' ? cursor.page : null;
        const res = await client.graphql<StargazersData>(STARGAZERS_QUERY, {
          owner,
          name: repo,
          first: perPage,
          after,
        });
        const stargazers = res.data?.repository?.stargazers;
        if (stargazers === undefined || stargazers === null) {
          const reason = gqlUnavailableReason(res.errors);
          if (reason === null) {
            throw new Error(
              `github: stargazers query returned no data for ${repoFullName}${
                res.errors.length > 0 ? `: ${res.errors.map((e) => e.message).join('; ')}` : ''
              }`,
            );
          }
          page.unavailable = reason;
          return page;
        }
        // A GraphQL response may contain both data and errors. Advancing its
        // cursor would permanently omit nodes the server failed to resolve.
        if (res.errors.length > 0)
          throw new Error(
            `github: stargazers query returned partial data: ${res.errors.map((e) => e.message).join('; ')}`,
          );
        for (const e of stargazers.edges) {
          const u = gqlUser(page, e.node);
          if (u === null) continue;
          page.activities.push(
            activity(
              ctx,
              `star:${repoFullName}:${userExternalId(u.id)}`,
              userExternalId(u.id),
              'star',
              e.starredAt,
              repoUrl,
              { repo: repoFullName },
            ),
          );
        }
        page.nextPage =
          stargazers.pageInfo.hasNextPage && stargazers.pageInfo.endCursor !== null
            ? stargazers.pageInfo.endCursor
            : null;
        break;
      }
      case 'forks': {
        const rows = await restList<{ full_name: string; created_at: string; owner: unknown }>(
          client,
          page,
          'GET /repos/{owner}/{repo}/forks',
          { owner, repo, sort: 'oldest' },
          perPage,
          pageNo,
        );
        for (const r of rows) {
          const u = remember(page, r.owner);
          if (u === null) continue;
          page.activities.push(
            activity(
              ctx,
              `fork:${r.full_name}`,
              userExternalId(u.id),
              'fork',
              r.created_at,
              repoUrl,
              { repo: repoFullName, fork: r.full_name },
            ),
          );
        }
        break;
      }
      case 'issues': {
        const rows = await restList<{
          number: number;
          title?: string;
          body?: string;
          html_url: string;
          created_at: string;
          user: unknown;
          pull_request?: unknown;
        }>(
          client,
          page,
          'GET /repos/{owner}/{repo}/issues',
          { owner, repo, state: 'all', sort: 'created', direction: 'asc' },
          perPage,
          pageNo,
        );
        for (const r of rows) {
          const u = remember(page, r.user);
          if (u === null) continue;
          const type = r.pull_request !== undefined ? 'pr' : 'issue';
          page.activities.push(
            activity(
              ctx,
              `${type}:${repoFullName}#${r.number}`,
              userExternalId(u.id),
              type,
              r.created_at,
              r.html_url,
              /*
               * The title, which is metadata GitHub publishes about the thread
               * and not the body somebody wrote in it. The Activity feed shows
               * titles and never summaries (ADR 0007), and "Opened a pull
               * request" on its own tells a reader nothing they can act on.
               */
              {
                repo: repoFullName,
                number: r.number,
                ...(typeof r.title === 'string' && r.title.trim() ? { title: r.title } : {}),
              },
              r.body,
            ),
          );
        }
        break;
      }
      case 'comments':
      case 'review_comments': {
        const route =
          cursor.stream === 'comments'
            ? 'GET /repos/{owner}/{repo}/issues/comments'
            : 'GET /repos/{owner}/{repo}/pulls/comments';
        const rows = await restList<{
          id: number;
          body?: string;
          issue_url?: string;
          pull_request_url?: string;
          in_reply_to_id?: number;
          html_url: string;
          created_at: string;
          user: unknown;
        }>(
          client,
          page,
          route,
          { owner, repo, sort: 'created', direction: 'asc' },
          perPage,
          pageNo,
        );
        for (const r of rows) {
          const u = remember(page, r.user);
          if (u === null) continue;
          page.activities.push(
            activity(
              ctx,
              `${cursor.stream === 'comments' ? 'comment' : 'review_comment'}:${repoFullName}:${r.id}`,
              userExternalId(u.id),
              'comment',
              r.created_at,
              r.html_url,
              {
                repo: repoFullName,
                ...(Number.isSafeInteger(r.in_reply_to_id) && (r.in_reply_to_id ?? 0) > 0
                  ? { in_reply_to_id: r.in_reply_to_id }
                  : {}),
                ...(r.issue_url || r.pull_request_url
                  ? { number: (r.issue_url ?? r.pull_request_url)?.split('/').pop() }
                  : {}),
              },
              r.body,
            ),
          );
        }
        break;
      }
      case 'discussions': {
        const addComments = (comments: DiscussionComments, number: number, parent?: string) => {
          for (const c of comments.nodes) {
            if (!c) continue;
            const cu = gqlUser(page, c.author);
            if (!cu) continue;
            const key = `discussion_comment:${repoFullName}:${c.id}`;
            const target = c.replyTo?.id ?? parent;
            page.activities.push({
              ...activity(
                ctx,
                key,
                userExternalId(cu.id),
                'comment',
                c.createdAt,
                c.url,
                { repo: repoFullName, discussion: number },
                c.body,
              ),
              context: {
                version: 1,
                contentKey: key,
                response: {
                  kind: target ? 'reply' : 'root_response',
                  targetContentKey: target
                    ? `discussion_comment:${repoFullName}:${target}`
                    : `discussion:${repoFullName}#${number}`,
                },
              },
            });
          }
        };
        const parents = (comments: DiscussionComments) =>
          comments.nodes.flatMap((c) => (c && (c.replies?.totalCount ?? 0) > 0 ? [c.id] : []));
        const continueWalk = (walk: DiscussionWalk) => {
          if (walk.replyParents.length || walk.commentsAfter) {
            page.discussion = walk;
            page.nextPage = cursor.page; // outer position is not committed before children
          } else page.nextPage = walk.nextDiscussion;
        };
        const walk = cursor.discussion;
        if (walk) {
          const parent = walk.replyParents[0];
          if (parent) {
            const readParent = async (readReplies: boolean) => {
              const res = await client.graphql<{
                node: {
                  discussion: { number: number; repository: { nameWithOwner: string } };
                  replies: DiscussionComments;
                } | null;
              }>(DISCUSSION_REPLIES_QUERY, {
                id: parent,
                after: walk.replyAfter ?? null,
                readReplies,
              });
              if (res.errors.length && (res.data?.node || !gqlUnavailableReason(res.errors)))
                throw new Error(
                  `github: discussion replies query failed: ${res.errors.map((e) => e.message).join('; ')}`,
                );
              const node = res.data?.node;
              if (node === undefined && !gqlUnavailableReason(res.errors))
                throw new Error('github: discussion replies query returned no data');
              if (
                node &&
                (node.discussion.number !== walk.number ||
                  node.discussion.repository.nameWithOwner.toLowerCase() !==
                    repoFullName?.toLowerCase())
              )
                throw new Error(
                  'github: discussion reply checkpoint belongs to a different repository or discussion',
                );
              return node;
            };
            // The checkpoint carries a global node ID that can outlive a transfer.
            // Verify the parent before selecting reply text, then check it again
            // on the page carrying the replies.
            const node = (await readParent(false)) ? await readParent(true) : null;
            if (!node) page.unavailableChildren = 1;
            if (node) addComments(node.replies, walk.number, parent);
            const after = node ? nextGraphqlPage(node.replies.pageInfo) : null;
            if (after === walk.replyAfter)
              throw new Error('github: discussion reply cursor did not advance');
            continueWalk({
              ...walk,
              replyParents: after ? walk.replyParents : walk.replyParents.slice(1),
              replyAfter: after ?? undefined,
            });
          } else {
            const res = await client.graphql<{
              repository: { discussion: { comments: DiscussionComments } | null } | null;
            }>(DISCUSSION_COMMENTS_QUERY, {
              owner,
              name: repo,
              number: walk.number,
              after: walk.commentsAfter,
            });
            const discussion = res.data?.repository?.discussion;
            if (discussion === undefined && !gqlUnavailableReason(res.errors))
              throw new Error('github: discussion comments query returned no data');
            if (res.errors.length && (discussion || !gqlUnavailableReason(res.errors)))
              throw new Error(
                `github: discussion comments query failed: ${res.errors.map((e) => e.message).join('; ')}`,
              );
            if (!discussion) {
              page.unavailableChildren = 1;
              page.nextPage = walk.nextDiscussion;
              break;
            }
            addComments(discussion.comments, walk.number);
            const after = nextGraphqlPage(discussion.comments.pageInfo);
            if (after && after === walk.commentsAfter)
              throw new Error('github: discussion comment cursor did not advance');
            continueWalk({
              ...walk,
              commentsAfter: after,
              replyParents: parents(discussion.comments),
              replyAfter: undefined,
            });
          }
          break;
        }
        const after = typeof cursor.page === 'string' ? cursor.page : null;
        const res = await client.graphql<DiscussionsData>(DISCUSSIONS_QUERY, {
          owner,
          name: repo,
          after,
        });
        const discussions = res.data?.repository?.discussions;
        if (!discussions) {
          const reason = gqlUnavailableReason(res.errors);
          if (reason === null)
            throw new Error(
              `github: discussions query returned no data for ${repoFullName}: ${res.errors.map((e) => e.message).join('; ')}`,
            );
          page.unavailable = reason;
          return page;
        }
        if (res.errors.length > 0)
          throw new Error(
            `github: discussions query returned partial data: ${res.errors.map((e) => e.message).join('; ')}`,
          );
        const nextDiscussion = nextGraphqlPage(discussions.pageInfo);
        if (nextDiscussion && nextDiscussion === after)
          throw new Error('github: discussion cursor did not advance');
        // The root query deliberately fetches one discussion: its child queue
        // stays bounded even when every top-level comment has many replies.
        if (discussions.nodes.length > 1)
          throw new Error('github: expected one discussion per page');
        for (const d of discussions.nodes) {
          const u = gqlUser(page, d.author);
          if (u)
            page.activities.push(
              activity(
                ctx,
                `discussion:${repoFullName}#${d.number}`,
                userExternalId(u.id),
                'discussion',
                d.createdAt,
                d.url,
                {
                  repo: repoFullName,
                  number: d.number,
                  ...(d.title?.trim() ? { title: d.title } : {}),
                },
                d.body,
              ),
            );
          addComments(d.comments, d.number);
          continueWalk({
            number: d.number,
            nextDiscussion,
            commentsAfter: nextGraphqlPage(d.comments.pageInfo),
            replyParents: parents(d.comments),
          });
        }
        if (!discussions.nodes.length) page.nextPage = nextDiscussion;
        break;
      }
      case 'commits': {
        const rows = await restList<{
          sha: string;
          html_url: string;
          author: unknown;
          commit: { author: { name?: string; email?: string; date: string } | null };
        }>(client, page, 'GET /repos/{owner}/{repo}/commits', { owner, repo }, perPage, pageNo);
        for (const r of rows) {
          // GitHub resolved the commit to an app (dependabot, renovate,
          // github-actions): drop it, as the webhook path does. Passed on as
          // unresolved it would be keyed on its `…[bot]@users.noreply` address
          // — which core does not decode, `[` not being a login character — and
          // become a community member with every bot commit on its timeline.
          if (isUser(r.author) && !isHumanUser(r.author)) continue;
          const user = remember(page, r.author);
          const ca = r.commit.author;
          if (ca === null) continue;
          page.commits.push({
            sha: r.sha,
            htmlUrl: r.html_url,
            author: {
              user,
              name: ca.name ?? null,
              email: ca.email ?? null,
              date: ca.date,
            },
          });
        }
        break;
      }
      default:
        throw new Error(`unknown stream ${String(cursor.stream)}`);
    }
  } catch (err) {
    const truncated = truncationReason(err);
    if (truncated !== null) {
      // Keep nothing from the failed request (it returned no rows) but end the
      // stream here instead of failing the run; the connector counts it.
      return { ...emptyPage(), truncated };
    }
    const reason = unavailableReason(err);
    if (reason === null) throw err;
    return { ...emptyPage(), unavailable: reason };
  }
  for (const u of page.users.values()) page.fragments.push(...userFragments(ctx, u));
  return page;
}
