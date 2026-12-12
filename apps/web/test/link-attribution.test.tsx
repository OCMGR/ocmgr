/**
 * Attribution where people already look (ADR 0046):
 *
 * 1. **The member** gets one line naming the link behind their first
 *    conversion, exact or likely, and their own clicks in the history panel —
 *    beside the contributions, never as one of them.
 * 2. **The organisation** gets a compact table of the links that brought its
 *    people in.
 * 3. **A conversion row** in the feed says which link it came via.
 *
 * The organisation and the feed carry it on reads they already make; the
 * member page asks two link reads, and only while links are on. Nothing
 * renders while they are off.
 */
import { screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
import { ACTIVITY, ORGANISATIONS, STATS, server } from './server.js';

const LINK_ID = '11111111-1111-4111-8111-111111111111';
const VIA = {
  linkId: LINK_ID,
  url: 'https://goto.community/october-issue',
  channel: 'newsletter',
  source: 'newsletter',
  campaign: 'october',
  content: 'October issue',
  basis: 'utm_link',
  exact: true,
} as const;

function linksOn() {
  server.use(
    http.get('/v1/stats', () =>
      HttpResponse.json({ ...STATS, trackedLinks: { enabled: true, hosts: [] } }),
    ),
  );
}

const conversion = (basis: 'utm_link' | 'member_time') => ({
  activityId: '22222222-2222-4222-8222-222222222222',
  type: 'joined_community',
  occurredAt: '2026-10-02T09:00:00Z',
  memberId: '44444444-4444-4444-8444-444444444444',
  communityEventId: null,
  linkId: LINK_ID,
  linkUrl: VIA.url,
  channel: 'newsletter',
  source: 'newsletter',
  campaign: 'october',
  content: 'October issue',
  basis,
  exact: basis !== 'member_time',
  clickId: null,
  windowMs: null,
  modelVersion: 1,
  resolvedAt: '2026-10-02T09:05:00Z',
});

it('names the first link and lists own clicks beside, not inside, the history', async () => {
  linksOn();
  const asked: URL[] = [];
  server.use(
    http.get('/v1/attribution/conversions', ({ request }) => {
      asked.push(new URL(request.url));
      return HttpResponse.json({ conversions: [conversion('utm_link')], nextCursor: null });
    }),
    http.get('/v1/members/:id/link-clicks', () =>
      HttpResponse.json({
        clicks: [
          {
            id: '33333333-3333-4333-8333-333333333333',
            clickedAt: '2026-10-02T08:00:00Z',
            via: 'qr',
            referrerHost: null,
            linkId: LINK_ID,
            url: VIA.url,
            channel: 'print',
            source: 'poster',
            campaign: null,
            content: null,
          },
        ],
        nextCursor: null,
      }),
    ),
  );
  mountAt('/members/mem-1');
  const line = await screen.findByTestId('first-via');
  expect(line).toHaveTextContent('First came via Newsletter · October issue (exact)');
  expect(within(line).getByRole('link')).toHaveAttribute('href', `/links/${LINK_ID}`);
  expect(asked[0]?.searchParams.get('member_id')).toBe('mem-1');
  expect(asked[0]?.searchParams.get('sort')).toBe('oldest');
  expect(asked[0]?.searchParams.get('limit')).toBe('1');
  const clicks = await screen.findByRole('region', { name: 'Link clicks' });
  expect(clicks).toHaveTextContent('Print · goto.community/october-issue');
  expect(clicks).toHaveTextContent('QR scan');
  expect(clicks).toHaveTextContent('2 Oct');
  // The clicks are their own section, not rows of the contribution feed.
  expect(screen.getByRole('region', { name: 'Contribution history' })).toContainElement(clicks);
});

it('labels an inferred first link as likely', async () => {
  linksOn();
  server.use(
    http.get('/v1/attribution/conversions', () =>
      HttpResponse.json({ conversions: [conversion('member_time')], nextCursor: null }),
    ),
    http.get('/v1/members/:id/link-clicks', () =>
      HttpResponse.json({ clicks: [], nextCursor: null }),
    ),
  );
  mountAt('/members/mem-1');
  expect(await screen.findByTestId('first-via')).toHaveTextContent(
    'First came via Newsletter · October issue (likely)',
  );
  expect(screen.queryByRole('region', { name: 'Link clicks' })).toBeNull();
});

it('asks nothing about links on a member while links are off', async () => {
  const asked: string[] = [];
  server.use(
    http.get('/v1/attribution/conversions', ({ request }) => {
      asked.push(request.url);
      return HttpResponse.json({ conversions: [], nextCursor: null });
    }),
    http.get('/v1/members/:id/link-clicks', ({ request }) => {
      asked.push(request.url);
      return HttpResponse.json({ clicks: [], nextCursor: null });
    }),
  );
  mountAt('/members/mem-1');
  await screen.findByRole('region', { name: 'Contribution history' });
  expect(screen.queryByTestId('first-via')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Link clicks' })).toBeNull();
  expect(asked).toEqual([]);
});

it('rolls up the links that brought an organisation’s people in', async () => {
  server.use(
    http.get('/v1/organisations/:id', () =>
      HttpResponse.json({
        ...ORGANISATIONS[0],
        people: [],
        peopleTotal: 0,
        teamExcluded: 0,
        limit: 1,
        links: [
          {
            linkId: LINK_ID,
            url: VIA.url,
            channel: 'newsletter',
            source: 'newsletter',
            campaign: 'october',
            content: null,
            people: 4,
            conversions: 3,
          },
        ],
      }),
    ),
  );
  mountAt(`/organisations/${ORGANISATIONS[0]?.key}`);
  const table = await screen.findByRole('table', { name: 'Links that brought people in' });
  const row = within(table).getByRole('row', { name: /Newsletter · october/ });
  expect(
    within(row)
      .getAllByRole('cell')
      .map((c) => c.textContent),
  ).toEqual(['Newsletter · october', '4', '3']);
  expect(within(row).getByRole('link')).toHaveAttribute('href', `/links/${LINK_ID}`);
});

it('leaves the organisation without a links section while links are off', async () => {
  mountAt(`/organisations/${ORGANISATIONS[0]?.key}`);
  await screen.findByText('Recent activity');
  expect(screen.queryByText('Links that brought people in')).toBeNull();
});

it('tags a conversion row in the feed with the link it came via, and no other row', async () => {
  const registration = {
    ...ACTIVITY[0],
    id: 'act-conv',
    type: 'event_registered',
    title: 'Berlin meetup',
    ref: 'luma:berlin',
    url: undefined,
    attribution: { ...VIA, basis: 'member_time', exact: false },
  };
  server.use(
    http.get('/v1/activity', () =>
      HttpResponse.json({ events: [registration, ACTIVITY[1]], limit: 25, total: 2 }),
    ),
  );
  mountAt('/activity?view=all');
  const tag = await screen.findByRole('link', { name: 'via Newsletter · October issue (likely)' });
  expect(tag).toHaveAttribute('href', `/links/${LINK_ID}`);
  expect(screen.getAllByRole('link', { name: /^via / })).toHaveLength(1);
});
