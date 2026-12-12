/**
 * A write that changes who is one person has to reach the lists that show
 * people. The Members table, an organisation's People tab and a segment's
 * Members tab are all `members-table` entries, and a member page's pending
 * accounts are `member-review` — none of them under `['members']`, which is
 * only the ⌘K palette's search. Leaving them fresh would keep merged or
 * split people unchanged on screen until another read.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  useBulkSegment,
  useBulkTag,
  useDecide,
  useMergeMembers,
  useOrganisationAlias,
  useSetCustomField,
  useSetWorkspaceSettings,
  useSplitIdentity,
  useTagMember,
  useTagOrganisation,
  useTagOrganisations,
  useUndoBulkAction,
  useUnmerge,
} from '../src/api/queries.js';
import { reset, server } from './server.js';

beforeEach(reset);

const TABLE = ['members-table', null, null, null, null, false] as const;
const PENDING = ['member-review', 'mem-1'] as const;
const ORGANISATIONS = ['organisations', null, null, null, null, null, 'members', null] as const;
const ORGANISATION = ['organisation', 'domain:acme.io', null] as const;
const QUEUE = ['review', 'open', null] as const;

function seeded() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  client.setQueryData(TABLE, { pages: [], pageParams: [] });
  client.setQueryData(PENDING, { items: [] });
  client.setQueryData(ORGANISATIONS, { pages: [], pageParams: [] });
  client.setQueryData(ORGANISATION, {});
  client.setQueryData(QUEUE, { pages: [], pageParams: [] });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

const invalidated = (client: QueryClient, key: readonly unknown[]) =>
  client.getQueryState(key)?.isInvalidated === true;

describe('a write that changes who is one person', () => {
  it('undoing a merge marks the member lists stale', async () => {
    const { client, wrapper } = seeded();
    const { result } = renderHook(() => useUnmerge(), { wrapper });
    await act(() => result.current.mutateAsync({ linkId: 'link-1', reason: 'not them' }));
    expect(invalidated(client, TABLE)).toBe(true);
    expect(invalidated(client, PENDING)).toBe(true);
    expect(invalidated(client, ORGANISATIONS)).toBe(true);
    expect(invalidated(client, ORGANISATION)).toBe(true);
  });

  it('splitting an account off marks the member lists stale', async () => {
    const { client, wrapper } = seeded();
    const { result } = renderHook(() => useSplitIdentity(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ memberId: 'mem-1', identityId: 'id-1' }).catch(() => {});
    });
    expect(invalidated(client, TABLE)).toBe(true);
    expect(invalidated(client, PENDING)).toBe(true);
    expect(invalidated(client, ORGANISATIONS)).toBe(true);
    expect(invalidated(client, ORGANISATION)).toBe(true);
  });

  // The Glance and the member's Activity tab read events through the member's
  // accounts, so splitting an account must refresh both event counts.
  it.each([
    ['undoing a merge', 'unmerge'],
    ['splitting an account off', 'split'],
  ] as const)("%s refreshes the member's activity", async (_label, which) => {
    const { client, wrapper } = seeded();
    const GLANCE = ['activity', 'mem-1', '2026-07-01'] as const;
    const FEED = ['activity-feed', 'mem-1'] as const;
    for (const key of [GLANCE, FEED]) client.setQueryData(key, {});
    const { result } = renderHook(() => ({ unmerge: useUnmerge(), split: useSplitIdentity() }), {
      wrapper,
    });
    await act(async () => {
      const call =
        which === 'unmerge'
          ? result.current.unmerge.mutateAsync({ linkId: 'link-1', reason: 'not them' })
          : result.current.split.mutateAsync({ memberId: 'mem-1', identityId: 'id-1' });
      await call.catch(() => {});
    });
    expect(invalidated(client, GLANCE)).toBe(true);
    expect(invalidated(client, FEED)).toBe(true);
  });

  // A segment's History tab shows entries and departures, so merges and
  // splits must refresh its transitions.
  it.each([
    ['undoing a merge', 'unmerge'],
    ['splitting an account off', 'split'],
  ] as const)("%s refreshes a segment's history", async (_label, which) => {
    const { client, wrapper } = seeded();
    const HISTORY = ['segment-history', 'seg-1'] as const;
    client.setQueryData(HISTORY, { pages: [], pageParams: [] });
    const { result } = renderHook(() => ({ unmerge: useUnmerge(), split: useSplitIdentity() }), {
      wrapper,
    });
    await act(async () => {
      const call =
        which === 'unmerge'
          ? result.current.unmerge.mutateAsync({ linkId: 'link-1', reason: 'not them' })
          : result.current.split.mutateAsync({ memberId: 'mem-1', identityId: 'id-1' });
      await call.catch(() => {});
    });
    expect(invalidated(client, HISTORY)).toBe(true);
  });

  it('undoing a bulk action marks the member lists stale', async () => {
    server.use(
      http.post('/v1/audit-groups/:id/undo', () =>
        HttpResponse.json({ groupId: 'group-1', undone: 2, auditIds: [] }),
      ),
    );
    const { client, wrapper } = seeded();
    const { result } = renderHook(() => useUndoBulkAction(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ groupId: 'group-1' }).catch(() => {});
    });
    expect(invalidated(client, TABLE)).toBe(true);
    expect(invalidated(client, PENDING)).toBe(true);
    expect(invalidated(client, ORGANISATIONS)).toBe(true);
    expect(invalidated(client, ORGANISATION)).toBe(true);
  });

  it('a decision in the queue marks the member lists stale', async () => {
    const { client, wrapper } = seeded();
    const { result } = renderHook(() => useDecide({ status: 'open' }), { wrapper });
    await act(() => result.current.mutateAsync({ id: 'rev-1', decision: 'merge', reason: 'r' }));
    expect(invalidated(client, TABLE)).toBe(true);
    expect(invalidated(client, PENDING)).toBe(true);
    expect(invalidated(client, ORGANISATIONS)).toBe(true);
    expect(invalidated(client, ORGANISATION)).toBe(true);
  });

  // Every merge path must refresh History's audit rows and links, the ⌘K
  // palette and an open segment's counts.
  it('a decision in the queue refreshes everything a merge does', async () => {
    const { client, wrapper } = seeded();
    const AUDIT = ['audit', null, null, null] as const;
    const LINKS = ['links', null, null, null, null, false, 'weakest'] as const;
    const PALETTE = ['members', 'ada', null, null] as const;
    const SEGMENT = ['segment', 'seg-1'] as const;
    for (const key of [AUDIT, LINKS, PALETTE, SEGMENT]) client.setQueryData(key, {});
    const { result } = renderHook(() => useDecide({ status: 'open' }), { wrapper });
    await act(() => result.current.mutateAsync({ id: 'rev-1', decision: 'merge', reason: 'r' }));
    for (const key of [AUDIT, LINKS, PALETTE, SEGMENT, QUEUE]) {
      expect(invalidated(client, key), key.join('/')).toBe(true);
    }
  });

  it('merging two members by hand marks the lists, pending accounts and queue stale', async () => {
    const { client, wrapper } = seeded();
    const { result } = renderHook(() => useMergeMembers(), { wrapper });
    await act(() =>
      result.current.mutateAsync({ memberId: 'mem-1', otherMemberId: 'mem-2', reason: 'same' }),
    );
    expect(invalidated(client, TABLE)).toBe(true);
    expect(invalidated(client, PENDING)).toBe(true);
    expect(invalidated(client, ORGANISATIONS)).toBe(true);
    expect(invalidated(client, ORGANISATION)).toBe(true);
    expect(invalidated(client, QUEUE)).toBe(true);
  });

  it('aliasing one organization to another redraws the Organization column', async () => {
    server.use(
      http.post('/v1/organisations/aliases', () =>
        HttpResponse.json({ canonical: 'domain:acme.io', alias: 'domain:acme.com' }),
      ),
    );
    const { client, wrapper } = seeded();
    const { result } = renderHook(() => useOrganisationAlias(), { wrapper });
    await act(async () => {
      await result.current
        .mutateAsync({ canonical: 'domain:acme.io', alias: 'domain:acme.com' })
        .catch(() => {});
    });
    expect(invalidated(client, TABLE)).toBe(true);
  });
});

// The destination form reads "Personal data is held back/included" from the
// topics read, which derives it from this setting.
it('switching personal data in event bodies refreshes the topics read', async () => {
  const { client, wrapper } = seeded();
  client.setQueryData(['event-topics'], { topics: [], includePersonalData: false });
  const { result } = renderHook(() => useSetWorkspaceSettings(), { wrapper });
  await act(async () => {
    await result.current.mutateAsync({ eventsIncludePersonalData: true }).catch(() => {});
  });
  expect(invalidated(client, ['event-topics'])).toBe(true);
});

// Tagging somebody or setting a custom field re-evaluates their segments
// in the same transaction; refresh both the segment list's five-minute
// cache and an open segment's page.
it.each([
  ['tagging a member', 'tag'],
  ['setting a custom field', 'custom'],
  // `organisation.tags` is a segment field: tagging a company re-evaluates its
  // people's segments in the same transaction.
  ['tagging an organization', 'organisation'],
  ['untagging an organization', 'untag-organisation'],
  ['tagging several organizations', 'organisations'],
] as const)('%s refreshes segment counts and history', async (_label, which) => {
  const { client, wrapper } = seeded();
  const SEGMENTS = ['segments', null, null] as const;
  const SEGMENT = ['segment', 'seg-1'] as const;
  const HISTORY = ['segment-history', 'seg-1', null] as const;
  for (const key of [SEGMENTS, SEGMENT, HISTORY]) client.setQueryData(key, {});
  const { result } = renderHook(
    () => ({
      tag: useTagMember(),
      custom: useSetCustomField(),
      organisation: useTagOrganisation(),
      organisations: useTagOrganisations(),
    }),
    { wrapper },
  );
  await act(async () => {
    const call =
      which === 'tag'
        ? result.current.tag.mutateAsync({ memberId: 'mem-1', tag: 'champion' })
        : which === 'custom'
          ? result.current.custom.mutateAsync({ memberId: 'mem-1', field: 'plan', value: 'Pro' })
          : which === 'organisations'
            ? result.current.organisations.mutateAsync({
                organisations: ['org-1'],
                tag: 'customer',
              })
            : result.current.organisation.mutateAsync({
                organisation: 'org-1',
                tag: 'customer',
                remove: which === 'untag-organisation',
              });
    await call.catch(() => {});
  });
  for (const key of [SEGMENTS, SEGMENT, HISTORY]) {
    expect(invalidated(client, key), key.join('/')).toBe(true);
  }
});

it('sends a rollback preview for splits without invalidating saved views', async () => {
  const { client, wrapper } = seeded();
  let received: unknown;
  server.use(
    http.post('/v1/members/:id/split', async ({ request }) => {
      received = await request.json();
      return HttpResponse.json({ dryRun: true, linksRemoved: 1, auditIds: [] });
    }),
  );
  const { result } = renderHook(useSplitIdentity, { wrapper });
  await act(() =>
    result.current.mutateAsync({ memberId: 'mem-1', identityId: 'id-1', dryRun: true }),
  );
  expect(received).toMatchObject({ dry_run: true });
  expect(invalidated(client, TABLE)).toBe(false);
});

it.each(['tag', 'segment'] as const)(
  'previews %s additions as one atomic 10,000-member selection',
  async (kind) => {
    const { client, wrapper } = seeded();
    const bodies: unknown[] = [];
    server.use(
      http.post(
        kind === 'tag' ? '/v1/tags/:id/members' : '/v1/segments/:id/members',
        async ({ request }) => {
          bodies.push(await request.json());
          return HttpResponse.json({ dryRun: true, changed: 10_000, added: 10_000 });
        },
      ),
    );
    const { result } = renderHook(() => ({ tag: useBulkTag(), segment: useBulkSegment() }), {
      wrapper,
    });
    const memberIds = Array.from({ length: 10_000 }, (_, i) => `member-${i}`);
    await act(async () => {
      if (kind === 'tag')
        await result.current.tag.mutateAsync({ tag: 'speaker', memberIds, dryRun: true });
      else
        await result.current.segment.mutateAsync({ segment: 'speakers', memberIds, dryRun: true });
    });
    expect(bodies).toEqual([expect.objectContaining({ member_ids: memberIds, dry_run: true })]);
    expect(invalidated(client, TABLE)).toBe(false);
  },
);
