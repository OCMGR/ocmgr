/**
 * Attribution where people already look (ADR 0046):
 *
 * 1. **The member** gets one line saying how they first came — a link,
 *    exact or likely, or what the source reported — and their own clicks in the history panel —
 *    beside the contributions, never as one of them.
 * 2. **The organisation** gets a compact table of the links that brought its
 *    people in.
 * 3. **A conversion row** in the feed says which link it came via, or
 *    what its source reported.
 *
 * The organisation, the feed and the member carry it on reads they already
 * make; the member page asks one link read, and only while links are on. Nothing
 * renders while they are off.
 */
import { screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mountAt } from './render.js';
import { ACTIVITY, MEMBER, ORGANISATIONS, STATS, server } from './server.js';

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

function cameVia(firstCameVia: unknown) {
  server.use(
    http.get('/v1/members/:id', () => HttpResponse.json({ ...MEMBER, firstCameVia })),
    http.get('/v1/members/:id/link-clicks', () =>
      HttpResponse.json({ clicks: [], nextCursor: null }),
    ),
  );
}
const FIRST = { occurredAt: '2026-10-02T09:00:00Z', source: 'luma' };

it('names the first link and lists own clicks beside, not inside, the history', async () => {
  linksOn();
  cameVia({ ...FIRST, link: VIA });
  server.use(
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
  const clicks = await screen.findByRole('region', { name: 'Link clicks' });
  expect(clicks).toHaveTextContent('Print · goto.community/october-issue');
  expect(clicks).toHaveTextContent('QR scan');
  expect(clicks).toHaveTextContent('2 Oct');
  // The clicks are their own section, not rows of the contribution feed.
  expect(screen.getByRole('region', { name: 'Contribution history' })).toContainElement(clicks);
});

it('labels an inferred first link as likely', async () => {
  linksOn();
  cameVia({ ...FIRST, link: { ...VIA, basis: 'member_time', exact: false } });
  mountAt('/members/mem-1');
  expect(await screen.findByTestId('first-via')).toHaveTextContent(
    'First came via Newsletter · October issue (likely)',
  );
  expect(screen.queryByRole('region', { name: 'Link clicks' })).toBeNull();
});

it.each([
  [{ adNetwork: null, source: 'linkedin', campaign: 'autumn-meetup' }, 'LinkedIn · autumn-meetup'],
  [{ adNetwork: 'google', source: 'google', campaign: null }, 'Google Ads'],
  // Meta marks ordinary Facebook and Instagram links too, so a named source wins.
  [{ adNetwork: 'meta', source: 'instagram', campaign: null }, 'Instagram'],
  [{ adNetwork: 'meta', source: null, campaign: 'spring' }, 'Facebook or Instagram · spring'],
  [{ adNetwork: null, source: 'news.example', campaign: null }, 'news.example'],
])('says what the source reported when no link explains them: %o', async (reported, label) => {
  linksOn();
  cameVia({ ...FIRST, reported });
  mountAt('/members/mem-1');
  const line = await screen.findByTestId('first-via');
  expect(line).toHaveTextContent(`First came via ${label}, reported by Luma`);
  expect(within(line).queryByRole('link')).toBeNull();
});

it('asks nothing about links on a member while links are off', async () => {
  const asked: string[] = [];
  server.use(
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

it('tags a conversion row with the source it reported, which links nowhere', async () => {
  const registration = {
    ...ACTIVITY[0],
    id: 'act-reported',
    source: 'luma',
    type: 'event_registered',
    title: 'Berlin meetup',
    ref: 'luma:berlin',
    url: undefined,
    reportedSource: { adNetwork: 'google', source: null, campaign: 'community-night' },
  };
  server.use(
    http.get('/v1/activity', () =>
      HttpResponse.json({ events: [registration, ACTIVITY[1]], limit: 25, total: 2 }),
    ),
  );
  mountAt('/activity?view=all');
  const tag = await screen.findByText('via Google Ads · community-night');
  expect(tag).toHaveAttribute('title', 'Reported by Luma');
  expect(screen.queryByRole('link', { name: /^via / })).toBeNull();
});
