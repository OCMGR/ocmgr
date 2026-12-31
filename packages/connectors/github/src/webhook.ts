import type { ActivityEvent, ConnectorContext, WebhookRequest, WebhookResult } from '@ocmgr/core';
import { providerTimestamp, transientBody } from '@ocmgr/core';
import { z } from 'zod';
import { verifyGitHubSignature } from './app.js';
import type { GitHubConfig } from './config.js';
import {
  type CommitAuthor,
  commitAuthorFragments,
  isHumanUser,
  type RestUser,
  userExternalId,
  userFragments,
} from './fragments.js';
import { githubAppCredentials } from './instance-app.js';

const User = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  type: z.string().optional(),
  avatar_url: z.string().optional(),
  html_url: z.string().optional(),
});
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const header = (req: WebhookRequest, name: string): string | undefined =>
  Object.entries(req.headers).find(([key]) => key.toLowerCase() === name)?.[1];

/** Apply the same repository selection to signed activity before retaining or mapping it. */
export function githubWebhookRepositorySelected(
  config: Readonly<Record<string, unknown>>,
  repository: unknown,
): boolean {
  const repo = object(repository);
  if (repo.fork === true && config.includeForks !== true) return false;
  if (repo.archived === true && config.includeArchived === false) return false;
  if (config.repos === undefined) return true;
  if (!Array.isArray(config.repos)) return false;
  const full = typeof repo.full_name === 'string' ? repo.full_name.toLowerCase() : '';
  const name = full ? full.split('/')[1] : String(repo.name ?? '').toLowerCase();
  return config.repos.some((entry) => {
    if (typeof entry !== 'string') return false;
    const selected = entry.toLowerCase();
    return selected === full || selected === name;
  });
}

/** Authenticate original bytes before the shared runtime persists a receipt. */
export function verifyGitHubWebhook(
  ctx: ConnectorContext<GitHubConfig>,
  req: WebhookRequest,
): void {
  let secret: string | undefined;
  try {
    secret = githubAppCredentials(
      ctx.credentials,
      ctx.connectionId,
      ctx.config.installation_id,
    ).webhook_secret;
  } catch {
    secret = undefined;
  }
  if (
    req.method.toUpperCase() !== 'POST' ||
    !secret ||
    !verifyGitHubSignature(Buffer.from(req.rawBody), header(req, 'x-hub-signature-256'), secret)
  )
    throw new Error('GitHub webhook signature is invalid');
}

export async function parseGitHubWebhook(
  ctx: ConnectorContext<GitHubConfig>,
  req: WebhookRequest,
  resolveCommit?: (repo: string, sha: string) => Promise<CommitAuthor>,
): Promise<WebhookResult> {
  if (!ctx.webhookVerified) verifyGitHubWebhook(ctx, req);
  const body = object(JSON.parse(req.rawBody));
  const event = header(req, 'x-github-event');
  const result: WebhookResult = { fragments: [], activities: [] };
  // App housekeeping has no repository activity envelope. Authenticate it above,
  // then acknowledge it without importing its sender or changing user-selected repos.
  if (
    event === 'ping' ||
    event === 'installation' ||
    event === 'installation_repositories' ||
    event === 'installation_target' ||
    event === 'github_app_authorization'
  )
    return result;
  const repo = object(body.repository);
  const owner = object(repo.owner);
  const org = object(body.organization).login ?? owner.login;
  if (typeof org !== 'string' || org.toLowerCase() !== ctx.config.org.toLowerCase())
    throw new Error('GitHub webhook organisation does not match connection');
  const fullName = typeof repo.full_name === 'string' ? repo.full_name : '';
  if (!githubWebhookRepositorySelected(ctx.config, repo)) return result;
  const remember = (raw: unknown) => {
    const parsed = User.safeParse(raw);
    if (!parsed.success) return null;
    const user: RestUser = {
      id: parsed.data.id,
      login: parsed.data.login,
      ...(parsed.data.type ? { type: parsed.data.type } : {}),
      ...(parsed.data.avatar_url ? { avatar_url: parsed.data.avatar_url } : {}),
      ...(parsed.data.html_url ? { html_url: parsed.data.html_url } : {}),
    };
    if (!isHumanUser(user)) return null;
    result.fragments.push(...userFragments(ctx, user));
    return user;
  };
  const add = (
    raw: unknown,
    id: string,
    type: string,
    at: unknown,
    url: unknown,
    payload: Record<string, unknown> = {},
    words?: unknown,
  ) => {
    const user = remember(raw);
    if (!user) return;
    const occurredAt = providerTimestamp(at);
    if (!occurredAt) throw new Error('GitHub webhook activity timestamp is invalid');
    result.activities.push({
      ...transientBody(words),
      source: 'github',
      connectionId: ctx.connectionId,
      ingestRunId: ctx.ingestRunId,
      externalId: id,
      identityExternalId: userExternalId(user.id),
      type,
      occurredAt,
      ref: typeof url === 'string' ? url : String(repo.html_url ?? ''),
      payload: { repo: fullName, ...payload },
    } satisfies ActivityEvent);
  };
  if (event === 'star' && body.action === 'created') {
    const user = User.safeParse(body.sender);
    if (user.success)
      add(user.data, `star:${fullName}:${user.data.id}`, 'star', body.starred_at, repo.html_url);
  } else if (event === 'fork') {
    const fork = object(body.forkee);
    add(fork.owner, `fork:${fork.full_name}`, 'fork', fork.created_at, repo.html_url, {
      fork: fork.full_name,
    });
  } else if ((event === 'issues' || event === 'pull_request') && body.action === 'opened') {
    const value = object(body[event === 'issues' ? 'issue' : 'pull_request']);
    const type = event === 'issues' ? 'issue' : 'pr';
    add(
      value.user,
      `${type}:${fullName}#${value.number}`,
      type,
      value.created_at,
      value.html_url,
      {
        number: value.number,
        ...(typeof value.title === 'string' && value.title.trim() ? { title: value.title } : {}),
      },
      value.body,
    );
  } else if (event === 'issue_comment' && body.action === 'created') {
    const value = object(body.comment);
    add(
      value.user,
      `comment:${fullName}:${value.id}`,
      'comment',
      value.created_at,
      value.html_url,
      { number: object(body.issue).number },
      value.body,
    );
  } else if (event === 'pull_request_review_comment' && body.action === 'created') {
    const value = object(body.comment);
    add(
      value.user,
      `review_comment:${fullName}:${value.id}`,
      'comment',
      value.created_at,
      value.html_url,
      {
        number: object(body.pull_request).number,
        ...(typeof value.in_reply_to_id === 'number' &&
        Number.isSafeInteger(value.in_reply_to_id) &&
        value.in_reply_to_id > 0
          ? { in_reply_to_id: value.in_reply_to_id }
          : {}),
      },
      value.body,
    );
  } else if (event === 'discussion' && body.action === 'created') {
    const value = object(body.discussion);
    add(
      value.user,
      `discussion:${fullName}#${value.number}`,
      'discussion',
      value.created_at,
      value.html_url,
      {
        number: value.number,
        ...(typeof value.title === 'string' && value.title.trim() ? { title: value.title } : {}),
      },
      value.body,
    );
  } else if (event === 'discussion_comment' && body.action === 'created') {
    const value = object(body.comment);
    // Backfill keys discussion comments on GraphQL node ids, not REST ids.
    if (typeof value.node_id !== 'string' || !value.node_id) return result;
    const number = object(body.discussion).number;
    add(
      value.user,
      `discussion_comment:${fullName}:${value.node_id}`,
      'comment',
      value.created_at,
      value.html_url,
      { discussion: number },
      value.body,
    );
    const activity = result.activities[0];
    if (activity) {
      activity.context = {
        version: 1,
        contentKey: activity.externalId,
        // A reply's REST parent_id is not its GraphQL node id. Do not invent
        // that relationship; backfill can supply it from replyTo.id later.
        ...(value.parent_id === null
          ? {
              response: {
                kind: 'root_response' as const,
                targetContentKey: `discussion:${fullName}#${number}`,
              },
            }
          : {}),
      };
    }
  } else if (event === 'member') {
    remember(body.member);
  } else if (event === 'push') {
    // The commit belongs to its author, never to the person who pushed it.
    if (!resolveCommit) throw new Error('GitHub push requires an authenticated commit resolver');
    const commits = z
      .array(z.object({ id: z.string().regex(/^[a-f0-9]{40,64}$/), url: z.string() }))
      .safeParse(body.commits);
    if (!commits.success) throw new Error('GitHub push commits are invalid');
    for (const commit of commits.data) {
      const author = await resolveCommit(fullName, commit.id);
      const externalId = `commit:${commit.id}`;
      const occurredAt = providerTimestamp(author.date);
      if (!occurredAt) {
        ctx.log?.('github: skipped commit without a valid author date', { externalId });
        if (author.date != null) continue;
      }
      const parsed = commitAuthorFragments(ctx, author, externalId);
      if (!parsed) continue;
      result.fragments.push(...parsed.fragments);
      if (!occurredAt) continue;
      result.activities.push({
        source: 'github',
        connectionId: ctx.connectionId,
        ingestRunId: ctx.ingestRunId,
        externalId,
        identityExternalId: parsed.externalId,
        type: 'commit',
        occurredAt,
        ref: commit.url,
        payload: { repo: fullName },
      });
    }
  }
  for (const activity of result.activities)
    activity.payload.networkVisibility =
      repo.private === false && repo.visibility === 'public' ? 'public' : 'restricted';
  return result;
}
