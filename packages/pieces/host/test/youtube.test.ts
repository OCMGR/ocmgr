/**
 * `piece:youtube`: comment threads on the uploads playlist's
 * videos, top-level comments and paged replies, by commenter channel; the
 * words only in the transient body; no address ever.
 */

import { ConnectorRateLimitError, IngestValidationError } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector, type PieceCursor, runRecipe } from '../src/connector.js';
import { pieceFailureDetails } from '../src/runtime.js';
import { context, fakeRuntime, stored } from './breadth-fakes.js';

const PLAYLIST = 'UUaaaaaaaaaaaaaaaaaaaaaa';
const comment = (id: string, channel: string, text: string, at: string) => ({
  id,
  snippet: {
    authorDisplayName: `@${channel}`,
    authorChannelUrl: `http://www.youtube.com/@${channel}`,
    authorProfileImageUrl: `https://yt3.ggpht.com/${channel}.jpg`,
    authorChannelId: { value: `UC${channel.padEnd(22, 'x')}` },
    textDisplay: text,
    likeCount: 7,
    publishedAt: at,
  },
});

function youtubeRuntime(title = 'Release walkthrough') {
  return fakeRuntime((url, query) => {
    if (url === '/playlistItems') {
      expect(query.playlistId).toBe(PLAYLIST);
      return {
        status: 200,
        body: {
          items: [
            {
              snippet: {
                title,
                description: 'SECRET-DESCRIPTION',
                resourceId: { videoId: 'dQw4w9WgXcQ' },
              },
            },
            { snippet: { title: 'Comments off', resourceId: { videoId: 'offoffoff01' } } },
            // Not a video id: never walked.
            { snippet: { title: 'Odd', resourceId: { videoId: '../../channels' } } },
          ],
        },
      };
    }
    if (url === '/commentThreads') {
      if (query.videoId === 'offoffoff01')
        return {
          ok: false,
          error: 'http',
          httpStatus: 403,
          vendorCodes: ['commentsDisabled'],
        };
      if (query.videoId === 'dQw4w9WgXcQ')
        return {
          status: 200,
          body: {
            items: [
              {
                id: 'T1',
                snippet: {
                  videoId: 'dQw4w9WgXcQ',
                  totalReplyCount: 1,
                  topLevelComment: comment('C1', 'ada', 'SECRET-WORDS-1', '2026-09-15T10:00:00Z'),
                },
                replies: {
                  comments: [comment('C1.R1', 'grace', 'SECRET-WORDS-2', '2026-09-15T11:00:00Z')],
                },
              },
              // A deleted commenter has no channel: no identity, no activity.
              {
                id: 'T2',
                snippet: {
                  videoId: 'dQw4w9WgXcQ',
                  totalReplyCount: 0,
                  topLevelComment: {
                    id: 'C2',
                    snippet: { textDisplay: 'gone', publishedAt: '2026-09-16T10:00:00Z' },
                  },
                },
              },
            ],
          },
        };
    }
    if (url === '/comments') {
      expect(query.parentId).toBe('C1');
      const reply = comment('C1.R1', 'grace', 'SECRET-WORDS-2', '2026-09-15T11:00:00Z');
      return {
        status: 200,
        body: { items: [{ ...reply, snippet: { ...reply.snippet, parentId: 'C1' } }] },
      };
    }
    return undefined;
  });
}

async function walk(runtime: ReturnType<typeof youtubeRuntime> = youtubeRuntime()) {
  const connector = createPieceConnector(pieceMapping('piece:youtube'), runtime);
  const ctx = context(connector.configSchema.parse({ uploads_playlist: PLAYLIST }));
  const pages = [];
  let cursor = null;
  for (let i = 0; i < 20; i++) {
    const page = await connector.backfill(ctx, cursor);
    pages.push(page);
    cursor = page.nextCursor;
    if (cursor === null) break;
  }
  return {
    runtime,
    pages,
    activities: pages.flatMap((p) => p.activities),
    fragments: pages.flatMap((p) => p.fragments),
  };
}

describe('piece:youtube', () => {
  it('records each comment and paged reply on its video thread, by channel', async () => {
    const { activities } = await walk();
    expect(
      activities.map((a) => ({
        id: a.externalId,
        who: a.identityExternalId,
        ref: a.ref,
        payload: a.payload,
      })),
    ).toEqual([
      {
        id: 'C1',
        who: 'channel:UCadaxxxxxxxxxxxxxxxxxxx',
        ref: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        payload: { title: 'Release walkthrough', thread_ref: 'youtube:video:dQw4w9WgXcQ' },
      },
      {
        id: 'C1.R1',
        who: 'channel:UCgracexxxxxxxxxxxxxxxxx',
        ref: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        payload: { title: 'Release walkthrough', thread_ref: 'youtube:video:dQw4w9WgXcQ' },
      },
    ]);
  });

  it('keeps a literal video title through both the thread and reply cursors', async () => {
    const { activities } = await walk(youtubeRuntime('NA'));
    expect(activities.map((a) => a.payload?.title)).toEqual(['NA', 'NA']);
  });

  it('keeps the words transient and stores no description, likes or address', async () => {
    const { pages, activities, fragments } = await walk();
    expect(activities.map((a) => a.body)).toEqual(['SECRET-WORDS-1', 'SECRET-WORDS-2']);
    const text = pages.map(stored).join('');
    expect(text).not.toMatch(/SECRET-/);
    expect(text).not.toContain('likeCount');
    expect(fragments.some((f) => f.field === 'email')).toBe(false);
    expect(fragments.every((f) => f.verified === false)).toBe(true);
  });

  it('treats comments turned off as empty, and walks only video ids', async () => {
    const { runtime } = await walk();
    const asked = runtime.asked
      .filter((a) => a.url === '/commentThreads')
      .map((a) => a.query.videoId);
    expect(asked).toEqual(['dQw4w9WgXcQ', 'offoffoff01']);
    expect(runtime.asked.every((a) => a.url?.startsWith('/'))).toBe(true);
  });

  it('preserves permanent mapping failures through a fan-out page', async () => {
    const invalid = comment('C1', 'ada', '', '2026-09-10T00:00:00Z');
    invalid.snippet.authorDisplayName = 'x'.repeat(9 * 1024 * 1024);
    const runtime = fakeRuntime((url) =>
      url === '/playlistItems'
        ? {
            status: 200,
            body: { items: [{ snippet: { resourceId: { videoId: 'dQw4w9WgXcQ' } } }] },
          }
        : {
            status: 200,
            body: { items: [{ snippet: { topLevelComment: invalid, totalReplyCount: 0 } }] },
          },
    );
    const error = await walk(runtime).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(IngestValidationError);
    expect(error).toMatchObject({ message: expect.stringContaining('resource budget') });
  });

  it('fails the walk on any other refusal, such as an exhausted quota', async () => {
    const runtime = fakeRuntime((url) =>
      url === '/playlistItems'
        ? {
            status: 200,
            body: {
              items: [{ snippet: { title: 'v', resourceId: { videoId: 'dQw4w9WgXcQ' } } }],
            },
          }
        : { ok: false, error: 'http', httpStatus: 403, vendorCodes: [] },
    );
    await expect(walk(runtime)).rejects.toThrow('403');
  });

  it('refuses verification when uploads work but the comment endpoint refuses access', async () => {
    const runtime = fakeRuntime((url, _query, invocation) =>
      invocation.kind === 'verify'
        ? { ok: true, result: { valid: true }, store: {} }
        : url === '/playlistItems'
          ? {
              status: 200,
              body: { items: [{ snippet: { resourceId: { videoId: 'LIK50Aq0glg' } } }] },
            }
          : { ok: false, error: 'http', httpStatus: 403, vendorCodes: ['quotaExceeded'] },
    );
    const connector = createPieceConnector(pieceMapping('piece:youtube'), runtime);
    const ctx = context(connector.configSchema.parse({ uploads_playlist: PLAYLIST }));
    expect((await connector.verify(ctx)).ok).toBe(false);
    expect(runtime.asked.map((a) => a.url)).toEqual([
      undefined,
      '/playlistItems',
      '/commentThreads',
    ]);
    const first = await connector.backfill(ctx, null);
    expect(first.nextCursor).not.toBeNull();
    const error = await connector.backfill(ctx, first.nextCursor).catch((error: unknown) => error);
    expect(pieceFailureDetails(error)).toEqual({
      stage: 'children',
      status: 403,
      reasons: ['quotaExceeded'],
    });
  });

  it('preserves a fan-out poll rate limit for the scheduler', async () => {
    const runtime = fakeRuntime(() => ({
      ok: false,
      error: 'rate_limit',
      retryAfterSeconds: 3600,
    }));
    const connector = createPieceConnector(pieceMapping('piece:youtube'), runtime);
    const ctx = context(connector.configSchema.parse({ uploads_playlist: PLAYLIST }));
    const mapping = pieceMapping('piece:youtube');
    const recipe = mapping.piece.triggers.find((t) => t.kind === 'recipe-poll')?.recipe;
    if (!recipe) throw new Error('Missing poll recipe');
    const error = await runRecipe(mapping, recipe, ctx, null, runtime).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(ConnectorRateLimitError);
    expect(error).toMatchObject({ retryAfterSeconds: 3600 });
  });

  it('is idempotent and requests the scope Google requires for both comment reads', async () => {
    const first = await walk();
    const second = await walk();
    expect(second.activities.map((a) => a.externalId)).toEqual(
      first.activities.map((a) => a.externalId),
    );
    expect(pieceMapping('piece:youtube').piece.setup.auth).toMatchObject({
      scopes: ['https://www.googleapis.com/auth/youtube.force-ssl'],
    });
    expect(first.runtime.asked.every((a) => a.propsValue.method === 'GET')).toBe(true);
  });

  it('asks existing readonly grants to reconnect before verifying or importing', async () => {
    const runtime = youtubeRuntime();
    const connector = createPieceConnector(pieceMapping('piece:youtube'), runtime);
    const base = context(connector.configSchema.parse({ uploads_playlist: PLAYLIST }));
    const ctx = {
      ...base,
      credentials: {
        ...base.credentials,
        scope: 'https://www.googleapis.com/auth/youtube.readonly',
      },
    };
    expect(await connector.verify(ctx)).toMatchObject({
      ok: false,
      message: expect.stringContaining('Reconnect YouTube with youtube.force-ssl'),
    });
    await expect(connector.backfill(ctx, null)).rejects.toThrow('Reconnect YouTube');
    expect(runtime.asked).toEqual([]);
  });

  it.each([false, true])(
    'reports whether verification exercised comment access: populated=%s',
    async (populated) => {
      const runtime = fakeRuntime((url, _query, invocation) =>
        invocation.kind === 'verify'
          ? { ok: true, result: { valid: true }, store: {} }
          : {
              status: 200,
              body: {
                items:
                  url === '/playlistItems' && populated
                    ? [{ snippet: { resourceId: { videoId: 'LIK50Aq0glg' } } }]
                    : [],
              },
            },
      );
      const connector = createPieceConnector(pieceMapping('piece:youtube'), runtime);
      const base = context(connector.configSchema.parse({ uploads_playlist: PLAYLIST }));
      const ctx = {
        ...base,
        credentials: {
          ...base.credentials,
          scope: 'https://www.googleapis.com/auth/youtube.force-ssl',
        },
      };
      const result = await connector.verify(ctx);
      expect(result).toMatchObject({ ok: true, details: { commentAccessChecked: populated } });
      if (!populated) expect(result.message).toContain('comment access has not been tested');
    },
  );

  it('resumes every reply page before advancing the outer thread page', async () => {
    const runtime = fakeRuntime((url, query) => {
      if (url === '/playlistItems')
        return {
          status: 200,
          body: { items: [{ snippet: { title: 'v', resourceId: { videoId: 'dQw4w9WgXcQ' } } }] },
        };
      if (url === '/commentThreads')
        return {
          status: 200,
          body: query.pageToken
            ? { items: [] }
            : {
                items: [
                  {
                    snippet: {
                      totalReplyCount: 101,
                      topLevelComment: comment('C1', 'ada', 'private', '2026-09-15T10:00:00Z'),
                    },
                  },
                ],
                nextPageToken: 'threads-2',
              },
        };
      if (url === '/comments')
        return {
          status: 200,
          body: {
            items: Array.from({ length: query.pageToken ? 1 : 100 }, (_, i) => {
              const reply = comment(
                `C1.R${query.pageToken ? 100 : i}`,
                'grace',
                'private',
                '2026-09-15T11:00:00Z',
              );
              return { ...reply, snippet: { ...reply.snippet, parentId: 'C1' } };
            }),
            ...(query.pageToken ? {} : { nextPageToken: 'replies-2' }),
          },
        };
      return undefined;
    });
    let cursor: ReturnType<typeof PieceCursor.parse> | null = null;
    const activities = [];
    for (let i = 0; i < 10; i++) {
      const connector = createPieceConnector(pieceMapping('piece:youtube'), runtime);
      const page = await connector.backfill(
        context(connector.configSchema.parse({ uploads_playlist: PLAYLIST })),
        cursor,
      );
      activities.push(...page.activities);
      cursor = JSON.parse(JSON.stringify(page.nextCursor));
      expect(JSON.stringify(cursor)).not.toContain('private');
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(activities).toHaveLength(102);
    expect(activities[101]?.context?.response).toEqual({
      kind: 'root_response',
      targetContentKey: 'C1',
    });
    expect(runtime.asked.map((a) => [a.url, a.query.pageToken])).toEqual([
      ['/playlistItems', undefined],
      ['/commentThreads', undefined],
      ['/comments', undefined],
      ['/comments', 'replies-2'],
      ['/commentThreads', 'threads-2'],
    ]);
  });

  it.each([
    { status: 404, code: 'commentNotFound' as const, skipped: true },
    { status: 403, code: undefined, skipped: false },
  ])(
    'handles reply refusal $code without claiming complete history',
    async ({ status, code, skipped }) => {
      const base = youtubeRuntime();
      const runtime = {
        ...base,
        invoke: async (...args: Parameters<NonNullable<typeof base.invoke>>) => {
          const props = args[1].propsValue as { url?: { url?: string } };
          if (props.url?.url === '/comments')
            return {
              ok: false as const,
              error: 'http' as const,
              httpStatus: status,
              vendorCodes: code ? [code] : [],
            };
          return base.invoke?.(...args) as ReturnType<NonNullable<typeof base.invoke>>;
        },
      };
      if (skipped) {
        const result = await walk(runtime);
        expect(result.activities).toHaveLength(1);
        expect(result.pages.some((p) => p.stats?.unavailableReplyParents === 1)).toBe(true);
      } else await expect(walk(runtime)).rejects.toThrow('403');
    },
  );

  it('refuses an uploads playlist value that is not one', () => {
    const connector = createPieceConnector(pieceMapping('piece:youtube'));
    for (const bad of ['UCaaaaaaaaaaaaaaaaaaaaaa', 'UU../../channels/xxxxxxxxx', 'https://x.y/UU'])
      expect(() => connector.configSchema.parse({ uploads_playlist: bad })).toThrow();
  });
});
