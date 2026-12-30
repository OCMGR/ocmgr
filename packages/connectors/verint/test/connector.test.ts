import {
  ActivityEvent,
  type ConnectorContext,
  ConnectorRateLimitError,
  connectorPollingEnabled,
  IdentityFragment,
} from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createVerintConnector, VerintConfig, VerintCursor } from '../src/index.js';

const now = '2026-09-13T10:00:00.000Z';
const config = VerintConfig.parse({
  baseUrl: 'https://community.example/sub/',
  version: '13',
  pageSize: 2,
});
const ctx: ConnectorContext<typeof config> = {
  config,
  credentials: { apiKey: 'private-key', apiUsername: 'reader' },
  connectionId: 'connection',
  ingestRunId: 'run',
  now: () => now,
  pieceStore: { existing: 'retained' },
};
const user = (Id: number) => ({
  Id,
  Username: `u${Id}`,
  DisplayName: `User ${Id}`,
  JoinDate: '2020-01-01T00:00:00Z',
  PrivateEmail: `u${Id}@example.org`,
  PublicEmail: `u${Id}@example.org`,
  AccountStatus: 'Approved',
  ProfileUrl: `https://community.example/u/${Id}`,
  Bio: 'BODY NEVER STORE',
  CurrentStatus: { Body: 'BODY NEVER STORE' },
});
const thread = (Id: number, ForumId = 10) => ({
  Id,
  ForumId,
  Date: '2020-01-01T00:00:00Z',
  Author: user(1),
  ThreadType: 'Question',
  Body: '<p>BODY NEVER STORE</p>',
  Approved: true,
});
const reply = (Id: number, Author = 2, extra = {}) => ({
  Id,
  ThreadId: 20,
  ForumId: 10,
  Date: '2020-01-02T00:00:00Z',
  Author: user(Author),
  ParentId: 0,
  Body: '<p>BODY NEVER STORE</p>',
  Approved: true,
  ...extra,
});
const doc = (key: string, rows: unknown[], PageIndex = 0, TotalCount = rows.length) => ({
  [key]: rows,
  PageIndex,
  PageSize: 2,
  TotalCount,
  Errors: [],
});
function mock(...documents: unknown[]) {
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), init });
    const value = documents.shift();
    if (value === undefined) throw new Error('Unexpected request');
    return value instanceof Response ? value : Response.json(value);
  });
  return { connector: createVerintConnector({ fetch: fetcher as typeof fetch }), calls, fetcher };
}
async function cursorFor(stream: 'threads' | 'replies') {
  const { connector } = mock(
    doc('Users', []),
    doc('Forums', [{ Id: 10, Group: { Id: 5 } }]),
    doc('Threads', [thread(20)]),
  );
  let cursor = (await connector.backfill(ctx, null)).nextCursor;
  cursor = (await connector.backfill(ctx, cursor)).nextCursor;
  return stream === 'threads' ? cursor : (await connector.backfill(ctx, cursor)).nextCursor;
}
describe('Verint Community13 REST', () => {
  it('uses explicit version, scoped root and opt-in polling; secrets have no env fallback', () => {
    const { connector } = mock();
    expect(() => VerintConfig.parse({ baseUrl: config.baseUrl, version: '12' })).toThrow();
    expect(() => VerintConfig.parse({ baseUrl: 'http://host', version: '13' })).toThrow();
    expect(() =>
      VerintConfig.parse({ baseUrl: 'https://user:pass@host', version: '13' }),
    ).toThrow();
    expect(config.baseUrl).toBe('https://community.example/sub');
    expect(connector.polling).toEqual({
      intervalMinutes: 1440,
      defaultEnabled: false,
      walk: 'reconciliation',
    });
    expect(connector.durableState).toBe(true);
    expect(connector.identityScopeKeys).toEqual(['baseUrl', 'version']);
    expect(
      connector.setup.inputs
        .filter((input) => input.kind === 'secret')
        .map((input) => [input.name, input.env]),
    ).toEqual([
      ['apiKey', undefined],
      ['apiUsername', undefined],
    ]);
    expect(connector.handleWebhook).toBeUndefined();
  });
  it('includes quiet users/all statuses, unverified email and joins, using exact token header', async () => {
    const { connector, calls } = mock(
      doc('Users', [user(1), user(2)], 0, 3),
      doc('Users', [user(3)], 1, 3),
    );
    const first = await connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    expect(first.fragments.filter((f) => f.field === 'email')).toHaveLength(2);
    expect(first.fragments.every((f) => !f.verified)).toBe(true);
    expect(first.activities.map((a) => a.externalId)).toEqual(['user:1:joined', 'user:2:joined']);
    const second = await connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(second);
    expect(second.nextCursor?.stream).toBe('forums');
    expect(calls[0]?.url.pathname).toBe('/sub/api.ashx/v2/users.json');
    expect(calls[0]?.url.searchParams.get('AccountStatus')).toBe('All');
    expect(calls[0]?.url.searchParams.get('IncludeHidden')).toBe('false');
    expect(calls[1]?.url.searchParams.get('PageIndex')).toBe('1');
    expect(calls[0]?.init?.headers).toMatchObject({
      'Rest-User-Token': Buffer.from('private-key:reader').toString('base64'),
    });
    expect(calls[0]?.init?.redirect).toBe('error');
    expect(JSON.stringify(first)).not.toContain('BODY NEVER STORE');
    for (const f of first.fragments) IdentityFragment.parse(f);
    for (const a of first.activities) ActivityEvent.parse(a);
  });
  it('resumes all nested pages and batches without retaining content or losing parent page continuation', async () => {
    const { connector, calls } = mock(
      doc('Users', []),
      doc('Forums', [{ Id: 10, Group: { Id: 5 } }, { Id: 11 }], 0, 3),
      doc('Threads', [thread(20), thread(21)], 0, 3),
      doc('Replies', [reply(30), reply(31)], 0, 3),
      doc('Replies', [reply(32)], 1, 3),
      doc('Replies', []),
      doc('Threads', [thread(22)], 1, 3),
      doc('Replies', []),
      doc('Threads', [], 0, 0),
      doc('Forums', [{ Id: 12 }], 1, 3),
      doc('Threads', [], 0, 0),
    );
    let cursor: VerintCursor | null = null;
    const events = [];
    let last: Awaited<ReturnType<typeof connector.backfill>> | undefined;
    do {
      last = await connector.backfill(ctx, cursor);
      events.push(...last.activities);
      cursor = last.nextCursor;
      if (cursor) {
        expect(JSON.stringify(cursor)).not.toContain('BODY');
        expect(cursor.forums.length).toBeLessThanOrEqual(100);
      }
    } while (cursor);
    expect(
      calls.map(
        (c) =>
          `${c.url.pathname.replace('/sub/api.ashx/v2/', '')}:${c.url.searchParams.get('PageIndex')}`,
      ),
    ).toEqual([
      'users.json:0',
      'forums.json:0',
      'forums/10/threads.json:0',
      'forums/10/threads/20/replies.json:0',
      'forums/10/threads/20/replies.json:1',
      'forums/10/threads/21/replies.json:0',
      'forums/10/threads.json:1',
      'forums/10/threads/22/replies.json:0',
      'forums/11/threads.json:0',
      'forums.json:1',
      'forums/12/threads.json:0',
    ]);
    expect(events.map((a) => a.externalId)).toEqual([
      'thread:20',
      'thread:21',
      'reply:30',
      'reply:31',
      'reply:32',
      'thread:22',
    ]);
    expect(events.every((event) => event.body === 'BODY NEVER STORE')).toBe(true);
    expect(last?.pieceStore).toEqual({ existing: 'retained', 'verint:lastCompletedAt': now });
  });
  it('maps nested replies, suppresses self-edges and records answer state without inventing acceptance time', async () => {
    const cursor = await cursorFor('replies');
    const { connector } = mock(
      doc(
        'Replies',
        [reply(30, 2, { IsAnswer: true }), reply(31, 3, { ParentId: 30, IsSuggestedAnswer: true })],
        0,
        3,
      ),
      doc('Replies', [reply(32, 2, { ParentId: 30 })], 1, 3),
    );
    const a = await connector.backfill(ctx, cursor);
    assertTransientPrivacy(a);
    expect(a.activities[0]).toMatchObject({
      type: 'reply_created',
      payload: {
        parentExternalId: 'thread:20',
        targetIdentityExternalId: '1',
        is_answer: true,
        group_id: '5',
      },
    });
    expect(a.activities[1]?.payload).toMatchObject({
      parentExternalId: 'reply:30',
      targetIdentityExternalId: '2',
      is_suggested_answer: true,
    });
    const b = await connector.backfill(ctx, a.nextCursor);
    assertTransientPrivacy(b);
    expect(b.activities[0]?.payload.parentExternalId).toBe('reply:30');
    expect(b.activities[0]?.payload).not.toHaveProperty('targetIdentityExternalId');
    expect(a.activities).toHaveLength(2);
  });
  it('preserves unknown parent link without attributing a nested reply to the thread author', async () => {
    const { connector } = mock(doc('Replies', [reply(30, 2, { ParentId: 999 })]));
    const result = await connector.backfill(ctx, await cursorFor('replies'));
    assertTransientPrivacy(result);
    expect(result.activities[0]?.payload).toMatchObject({ parentExternalId: 'reply:999' });
    expect(result.activities[0]?.payload).not.toHaveProperty('targetIdentityExternalId');
    expect(result.warnings?.join(' ')).toContain('outside the bounded cache');
  });
  it('does not identify anonymous contributions or invent events for deleted and unapproved content', async () => {
    const cursor = await cursorFor('replies');
    const { connector } = mock(
      doc(
        'Replies',
        [reply(30, 2, { IsAnonymous: true }), reply(31, 3, { IsDeleted: true })],
        0,
        3,
      ),
      doc('Replies', [reply(32, 4, { Approved: false })], 1, 3),
    );
    const a = await connector.backfill(ctx, cursor);
    assertTransientPrivacy(a);
    const b = await connector.backfill(ctx, a.nextCursor);
    assertTransientPrivacy(b);
    expect([...a.fragments, ...a.activities, ...b.fragments, ...b.activities]).toEqual([]);
    expect(a.stats.skipped).toBe(2);
  });
  it('refuses content from another parent scope', async () => {
    const { connector } = mock(doc('Replies', [reply(30, 2, { ThreadId: 99 })]));
    await expect(connector.backfill(ctx, await cursorFor('replies'))).rejects.toThrow(
      'different forum or thread',
    );
  });
  it('never guesses a timezone-less date, then normalises deterministically once told', async () => {
    // Throwing inside the row loop would strand this page and every page
    // behind it. The warning tells the operator which setting they need.
    const u = { ...user(1), JoinDate: '2020-01-01T00:00:00' };
    const { connector } = mock(doc('Users', [u]), doc('Users', [u]));
    const unset = await connector.backfill(ctx, null);
    assertTransientPrivacy(unset);
    expect(unset.activities).toEqual([]);
    expect((unset.warnings ?? []).join(' ')).toContain('unqualifiedDateOffset');
    const result = await connector.backfill(
      { ...ctx, config: { ...config, unqualifiedDateOffset: '+02:00' } },
      null,
    );
    assertTransientPrivacy(result);
    expect(result.activities[0]?.occurredAt).toBe('2019-12-31T22:00:00.000Z');
  });
  it.each([
    { ...doc('Users', [user(1)]), PageIndex: 1 },
    { ...doc('Users', []), Users: undefined },
    doc('Users', [user(1), user(1)]),
  ])('fails malformed/incomplete pagination without marking completion', async (response) => {
    const { connector } = mock(response);
    await expect(connector.backfill(ctx, null)).rejects.toThrow();
  });
  it('rejects overlapping continuation pages and changes to source scope', async () => {
    const { connector } = mock(
      doc('Users', [user(1), user(2)], 0, 3),
      doc('Users', [user(2)], 1, 3),
    );
    const first = await connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    await expect(
      connector.backfill(
        { ...ctx, config: { ...config, baseUrl: 'https://different.example' } },
        first.nextCursor,
      ),
    ).rejects.toThrow('scope changed');
    await expect(connector.backfill(ctx, first.nextCursor)).rejects.toThrow('overlapping');
  });
  it('sanitises HTTP200 vendor error envelopes', async () => {
    const { connector } = mock({ Errors: ['private-key BODY NEVER STORE'] });
    await expect(connector.backfill(ctx, null)).rejects.toThrow('Verint API reported an error');
  });
  it('defers Retry-After without sleeping, consuming more requests or modifying cursor', async () => {
    const sleep = vi.fn();
    const fetcher = vi.fn(
      async () =>
        new Response('', {
          status: 429,
          headers: { 'Retry-After': 'Sun, 13 Sep 2026 10:02:00 GMT' },
        }),
    );
    const connector = createVerintConnector({ fetch: fetcher, sleep });
    const error = await connector
      .backfill({ ...ctx, deferRateLimits: true }, null)
      .catch((error) => error);
    expect(error).toBeInstanceOf(ConnectorRateLimitError);
    expect(error.retryAfterSeconds).toBe(120);
    expect(sleep).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('requires vault credentials even when a token-like environment value exists', async () => {
    const { connector, fetcher } = mock();
    await expect(connector.backfill({ ...ctx, credentials: {} }, null)).rejects.toThrow('vault');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('reports bounded forum discovery truthfully and verifies both read surfaces', async () => {
    const forums = doc(
      'Forums',
      [{ Id: 10, Name: 'Forum', Group: { Id: 5, Name: 'Group' } }, { Id: 11 }],
      0,
      3,
    );
    const { connector } = mock(forums, doc('Users', [user(1)]), forums);
    expect(await connector.discover(ctx)).toMatchObject({
      total: 3,
      truncated: true,
      forums: [{ id: '10', groupId: '5' }, { id: '11' }],
    });
    const result = await connector.verify(ctx);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.details)).toContain('operator-declared');
    expect(result.details).toMatchObject({ timestampsNeedOffset: false });
  });
  it.each([{ users: [] }, { users: [{ Id: 1 }] }])(
    'leaves the offset check out without a sampled join date ($users)',
    async ({ users }) => {
      const { connector } = mock(doc('Users', users), doc('Forums', []));
      const result = await connector.verify(ctx);
      expect(result.ok).toBe(true);
      expect(result.details).not.toHaveProperty('timestampsNeedOffset');
    },
  );
  it('says during verification that timestamps with no zone need an offset', async () => {
    const pages = () => [
      doc('Users', [{ ...user(1), JoinDate: '2020-01-01T00:00:00' }]),
      doc('Forums', [{ Id: 10, Name: 'Forum' }]),
    ];
    const unset = await mock(...pages()).connector.verify(ctx);
    expect(unset).toMatchObject({ ok: true, details: { timestampsNeedOffset: true } });
    expect(unset.message).toMatch(/sampled member join dates/i);
    expect(unset.message).toContain(
      'skips threads, replies and joins without a time zone until unqualifiedDateOffset is set',
    );
    const set = await mock(...pages()).connector.verify({
      ...ctx,
      config: { ...config, unqualifiedDateOffset: '+02:00' },
    });
    expect(set).toMatchObject({ ok: true, details: { timestampsNeedOffset: false } });
    expect(set.message).not.toContain('unqualifiedDateOffset');
  });
});

describe('Verint transport bounds', () => {
  it('caps maliciously large Retry-After values', async () => {
    const { connector } = mock(
      new Response('', { status: 429, headers: { 'Retry-After': '9999999999999999999999' } }),
    );
    const result = await connector
      .backfill({ ...ctx, deferRateLimits: true }, null)
      .catch((error) => error);
    expect(result.retryAfterSeconds).toBe(86400);
  });
  it('rejects oversized responses before parsing or retaining provider text', async () => {
    const { connector } = mock(new Response('x'.repeat(4 * 1024 * 1024 + 1)));
    await expect(connector.backfill(ctx, null)).rejects.toThrow('oversized JSON');
  });
  it('retries short synchronous rate limits within a bounded budget', async () => {
    const sleep = vi.fn(async () => {});
    let count = 0;
    const fetcher = vi.fn(async () =>
      ++count < 3
        ? new Response('', { status: 429, headers: { 'Retry-After': '1' } })
        : Response.json(doc('Users', [])),
    );
    const connector = createVerintConnector({ fetch: fetcher, sleep });
    const result = await connector.backfill(ctx, null);
    assertTransientPrivacy(result);
    expect(result.nextCursor?.stream).toBe('forums');
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('abandons an in-process rate-limit wait when the run is cancelled', async () => {
    // A 30s Retry-After is waited out in process; cancellation must release
    // the run's slot without waiting for the delay to expire.
    const controller = new AbortController();
    const connector = createVerintConnector({
      fetch: async () => new Response('', { status: 429, headers: { 'Retry-After': '30' } }),
    });
    const started = Date.now();
    const page = connector.backfill({ ...ctx, signal: controller.signal }, null);
    setTimeout(() => controller.abort(), 20);
    await expect(page).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it('never interprets a missing date as the ingestion time', async () => {
    const { connector } = mock(doc('Users', [{ ...user(1), JoinDate: 'invalid' }]));
    const result = await connector.backfill(ctx, null);
    assertTransientPrivacy(result);
    expect(result.activities).toEqual([]);
    expect(result.fragments.some((f) => f.field === 'handle')).toBe(true);
  });
});

describe('Verint terminal pagination contradictions', () => {
  it('rejects a page longer than its own reported total', async () => {
    const { connector } = mock(doc('Users', [user(1)], 0, 0));
    await expect(connector.backfill(ctx, null)).rejects.toThrow('row count contradicts');
  });
  it.each([
    { name: 'a short terminal page', responses: [doc('Users', [user(1)], 0, 2)] },
    {
      name: 'a missing final record after a valid continuation page',
      responses: [doc('Users', [user(1), user(2)], 0, 3), doc('Users', [], 1, 3)],
    },
    {
      name: 'an empty first page under a non-zero total',
      responses: [{ ...doc('Users', []), TotalCount: 4 }],
    },
  ])('warns rather than wedging on %s', async ({ responses }) => {
    // Deletions between requests can leave fewer rows than the total implies.
    // Refusing the page would make progress depend on the vendor's counter
    // being fresh, so the discrepancy is reported without stopping the walk.
    const { connector } = mock(...responses);
    let page = await connector.backfill(ctx, null);
    assertTransientPrivacy(page);
    for (let i = 1; i < responses.length; i++)
      page = await connector.backfill(ctx, page.nextCursor);
    expect((page.warnings ?? []).join(' ')).toContain('Reconcile source counts');
  });
  it('allows a newly empty final page after a shrinking total with a reconciliation warning', async () => {
    const { connector } = mock(doc('Users', [user(1), user(2)], 0, 3), doc('Users', [], 1, 1));
    const first = await connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    const second = await connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(second);
    expect(second.nextCursor?.stream).toBe('forums');
    expect(second.warnings?.join(' ')).toContain('total shrank');
    expect(second.pieceStore).toBeUndefined();
  });
});

it('keeps a complete name prefix and the exact join instant with a configured offset', async () => {
  const prefix = 'a'.repeat(499);
  const { connector } = mock(
    doc('Users', [
      {
        ...user(1),
        DisplayName: `${prefix}🎉 Ada`,
        JoinDate: '2024-03-01T02:00:00.123456',
      },
    ]),
  );
  const page = await connector.backfill(
    { ...ctx, config: { ...config, unqualifiedDateOffset: '+05:30' } },
    null,
  );
  const at = '2024-02-29T20:30:00.123456Z';
  expect(page.activities[0]?.occurredAt).toBe(at);
  expect(page.fragments.find((f) => f.field === 'joined_at')?.value).toBe(at);
  expect(page.fragments.find((f) => f.field === 'name')?.value).toBe(prefix);
});

it('does not normalize impossible calendar dates into fabricated join events', async () => {
  const { connector } = mock(doc('Users', [{ ...user(1), JoinDate: '2026-02-30T12:00:00Z' }]));
  expect((await connector.backfill(ctx, null)).activities).toEqual([]);
});

/**
 * One unusable record must cost that record, not the collection it arrived in
 * and every page behind it. `backfill.ts` wraps a connector throw as a
 * `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor never
 * advances and the same page replays forever.
 */
describe('Verint stranded records are skipped and counted, never fatal', () => {
  it('ingests the rest of a users page beside the system placeholder account', async () => {
    // `Id: 0` is Verint's system/placeholder account, and `AccountStatus: All`
    // is what this connector asks for, so the row is expected.
    const { connector } = mock(doc('Users', [user(1), { ...user(0), Id: 0 }], 0, 2));
    const page = await connector.backfill(ctx, null);
    assertTransientPrivacy(page);
    expect(page.stats.records).toBe(2);
    expect(page.stats.skipped).toBe(1);
    expect((page.warnings ?? []).join(' ')).toContain('no usable ID');
    expect(page.fragments.some((f) => f.externalId === '1')).toBe(true);
  });

  it('resumes from that cursor with no gap and no duplicate', async () => {
    const { connector, calls } = mock(
      doc('Users', [user(1), { ...user(0), Id: 0 }], 0, 4),
      doc('Users', [user(3), user(4)], 1, 4),
    );
    const first = await connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    const second = await connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(second);
    // The page index advances by the page the source sent, not by what survived.
    expect(calls[1]?.url.searchParams.get('PageIndex')).toBe('1');
    const ingested = [...first.fragments, ...second.fragments].map((f) => f.externalId);
    expect(new Set(ingested)).toEqual(new Set(['1', '3', '4']));
  });

  it('keeps a threads page when one record carries a legacy unzoned date', async () => {
    const { connector } = mock(
      doc('Users', []),
      doc('Forums', [{ Id: 10, Group: { Id: 5 } }]),
      doc('Threads', [thread(20), { ...thread(21), Date: '2020-01-01T00:00:00' }], 0, 2),
    );
    let page = await connector.backfill(ctx, null);
    assertTransientPrivacy(page);
    page = await connector.backfill(ctx, page.nextCursor);
    page = await connector.backfill(ctx, page.nextCursor);
    expect(page.stats.skipped).toBe(1);
    expect((page.warnings ?? []).join(' ')).toContain('unqualifiedDateOffset');
    expect(page.activities).toHaveLength(1);
  });

  it('still refuses content from a different forum', async () => {
    // A misconfigured scope, not a stranded record: it must stop the run.
    const { connector } = mock(
      doc('Users', []),
      doc('Forums', [{ Id: 10, Group: { Id: 5 } }]),
      doc('Threads', [{ ...thread(20), ForumId: 99 }], 0, 1),
    );
    let page = await connector.backfill(ctx, null);
    assertTransientPrivacy(page);
    page = await connector.backfill(ctx, page.nextCursor);
    await expect(connector.backfill(ctx, page.nextCursor)).rejects.toThrow('different forum');
  });
});

/**
 * Requiring the `PageSize` echo to equal `config.pageSize` would prevent
 * backfills on servers that clamp the page size below the configured value.
 */
describe('a server-clamped page size', () => {
  const clamped = (key: string, rows: unknown[], PageIndex = 0, TotalCount = rows.length) => ({
    [key]: rows,
    PageIndex,
    PageSize: 1,
    TotalCount,
    Errors: [],
  });

  it('walks at the size the server is actually paging by, and says so', async () => {
    const { connector } = mock(clamped('Users', [user(1)], 0, 2));
    const page = await connector.backfill(ctx, null);
    assertTransientPrivacy(page);
    expect(page.warnings?.join(' ')).toContain('clamped the page size to 1');
    // Offsets mean the server's size: page 0 of 2 records at 1 per page has a
    // second page, where the configured size of 2 would end the walk and lose
    // the record on it.
    expect(page.nextCursor?.page).toBe(1);
    expect(page.fragments.some((f) => f.externalId === '1')).toBe(true);
  });

  it('still refuses a page larger than the one it asked for', async () => {
    const wide = { Users: [user(1)], PageIndex: 0, PageSize: 50, TotalCount: 1, Errors: [] };
    const { connector } = mock(wide);
    await expect(connector.backfill(ctx, null)).rejects.toThrow(/larger than the 2 requested/);
  });
});

describe('the daily-reconciliation switch the setup form offers', () => {
  it('is the one core reads to schedule a poll', () => {
    const connector = createVerintConnector();
    expect(connector.polling).toEqual({
      intervalMinutes: 1440,
      defaultEnabled: false,
      walk: 'reconciliation',
    });
    expect(connector.setup?.inputs.some((i) => i.name === 'enabled')).toBe(true);
    expect(connectorPollingEnabled(connector, {})).toBe(false);
    expect(connectorPollingEnabled(connector, { enabled: true })).toBe(true);
  });
});

/**
 * The reply-author cache must exceed the maximum page size of 100 so replies
 * can resolve parents more than one page back without an out-of-cache warning.
 */
describe('bounded caches and counted requests', () => {
  it('lets the reply-author cache hold more than one page', () => {
    const parsed = VerintCursor.parse({
      scope: 'x',
      stream: 'replies',
      page: 0,
      replyAuthors: Array.from({ length: 250 }, (_, i) => ({
        id: String(i + 1),
        author: String(i + 1),
      })),
    });
    expect(parsed.replyAuthors).toHaveLength(250);
  });

  it('refuses a misspelled key inside a nested cursor shape', () => {
    expect(() =>
      VerintCursor.parse({
        scope: 'x',
        stream: 'threads',
        page: 0,
        forums: [{ id: '1', groupid: '2' }],
      }),
    ).toThrow();
  });

  it('counts the requests it actually made, retries included', async () => {
    const { connector } = mock(
      new Response('', { status: 429, headers: { 'retry-after': '0' } }),
      doc('Users', [user(1)]),
    );
    const page = await connector.backfill(ctx, null);
    assertTransientPrivacy(page);
    expect(page.stats.requests).toBe(2);
  });

  it('counts one page’s requests, not every earlier page’s on the same connector', async () => {
    const { connector } = mock(doc('Users', [user(1)], 0, 3), doc('Users', [user(2)], 1, 3));
    const first = await connector.backfill(ctx, null);
    const second = await connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(second);
    expect(first.stats.requests).toBe(1);
    expect(second.stats.requests).toBe(1);
  });

  it('carries more than one page of reply authors forward in the cursor it writes', async () => {
    const cursor = await cursorFor('replies');
    if (!cursor) throw new Error('Expected a replies cursor');
    const held = Array.from({ length: 150 }, (_, i) => ({
      id: String(1000 + i),
      author: String(1000 + i),
    }));
    const { connector } = mock(doc('Replies', [reply(30, 2), reply(31, 3)], 0, 10));
    const page = await connector.backfill(ctx, { ...cursor, replyAuthors: held });
    assertTransientPrivacy(page);
    expect(page.nextCursor?.replyAuthors).toHaveLength(152);
  });

  /** Source-supplied URLs follow the same HTTPS rule as `baseUrl`. */
  it('keeps an https profile URL and drops an http one', async () => {
    const { connector } = mock(
      doc('Users', [
        { ...user(1), ProfileUrl: 'http://community.example/u/1' },
        { ...user(2), ProfileUrl: 'https://community.example/u/2' },
      ]),
    );
    const page = await connector.backfill(ctx, null);
    assertTransientPrivacy(page);
    const urls = page.fragments.filter((f) => f.field === 'profile_url').map((f) => f.value);
    expect(urls).toEqual(['https://community.example/u/2']);
  });
});

it.each([{ rows: [] }, { rows: [{ Id: 0 }] }])(
  'continues forum pagination past unusable rows $rows',
  async ({ rows }) => {
    const { connector, calls } = mock(
      doc('Users', []),
      doc('Forums', rows, 0, 3),
      doc('Forums', [{ Id: 10, Group: { Id: 5 } }], 1, 3),
      doc('Threads', [thread(20)]),
      doc('Replies', []),
    );
    const users = await connector.backfill(ctx, null);
    const skipped = await connector.backfill(ctx, users.nextCursor);
    expect(skipped.nextCursor).toMatchObject({ stream: 'forums', page: 1 });
    expect(skipped.pieceStore).toBeUndefined();
    const forums = await connector.backfill(ctx, skipped.nextCursor);
    const threads = await connector.backfill(ctx, forums.nextCursor);
    expect(threads.activities).toHaveLength(1);
    expect((await connector.backfill(ctx, threads.nextCursor)).nextCursor).toBeNull();
    expect(calls[2]?.url.searchParams.get('PageIndex')).toBe('1');
  },
);
