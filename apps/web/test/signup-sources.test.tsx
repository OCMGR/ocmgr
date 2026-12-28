/**
 * Links, "Where signups came from" (ADR 0046): the headline and the three
 * groups account for every signup, and the two selects are the report's own
 * arguments, kept in the address.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { STATS, server } from './server.js';

const LINK_ID = '11111111-1111-4111-8111-111111111111';
const NONE = { click_token: 0, utm_link: 0, member_time: 0 };
const REPORT = {
  by: 'link',
  event_id: null,
  since: '2026-09-01T00:00:00Z',
  team: false,
  modelVersion: 2,
  rows: [
    {
      key: LINK_ID,
      label: 'https://goto.community/october-issue',
      attributed: true,
      link: { channel: 'newsletter', source: 'newsletter', campaign: 'october', content: 'issue' },
      conversions: { click_token: 1, utm_link: 40, member_time: 7 },
      unattributed: 0,
      sources: [
        { source: 'luma', conversions: 40 },
        { source: 'typeform', conversions: 8 },
      ],
      clicks: 1284,
      uniqueClicks: 1010,
    },
    {
      key: '22222222-2222-4222-8222-222222222222',
      label: 'https://goto.community/quiet',
      attributed: true,
      link: { channel: 'print', source: 'poster', campaign: null, content: null },
      conversions: NONE,
      unattributed: 0,
      sources: [],
      clicks: 9,
      uniqueClicks: 9,
    },
    {
      key: null,
      label: null,
      attributed: false,
      conversions: NONE,
      unattributed: 136,
      sources: [{ source: 'luma', conversions: 136 }],
      clicks: 0,
      uniqueClicks: 0,
    },
  ],
  reported: [
    {
      adNetwork: null,
      source: 'linkedin',
      campaign: 'autumn-meetup',
      conversions: 80,
      sources: [{ source: 'luma', conversions: 80 }],
    },
  ],
  totals: {
    conversions: 184,
    click_token: 1,
    utm_link: 40,
    member_time: 7,
    unattributed: 136,
    reported: 83,
  },
};

let asked: URLSearchParams[] = [];
function signups(report: unknown = REPORT) {
  server.use(
    http.get('/v1/stats', () =>
      HttpResponse.json({ ...STATS, trackedLinks: { enabled: true, hosts: [] } }),
    ),
    http.get('/v1/tracked-links', () => HttpResponse.json({ links: [], nextCursor: null })),
    http.get('/v1/attribution/report', ({ request }) => {
      asked.push(new URL(request.url).searchParams);
      return HttpResponse.json(report as object);
    }),
  );
}

beforeEach(() => {
  asked = [];
  signups();
});

const cells = (row: HTMLElement) =>
  within(row)
    .getAllByRole('cell')
    .map((c) => c.textContent);

it('opens from the Links tab and accounts for every signup', async () => {
  const { router } = mountAt('/links');
  fireEvent.click(await screen.findByRole('link', { name: 'Where signups came from' }));
  expect(await screen.findByText('131')).toBeVisible();
  expect(screen.getByTestId('signups-known')).toHaveTextContent(
    '131 of 184 signups have a known source',
  );
  expect(router.state.location.search).toEqual({ view: 'signups' });
  const table = screen.getByRole('table', { name: 'Where signups came from' });
  for (const [group, count] of [
    ['Your links', '48 signups'],
    ['Other links and ads', '83 signups'],
    ['No source reported', '53 signups'],
  ])
    expect(within(table).getByText(group as string)).toHaveTextContent(`${group} · ${count}`);
  const link = within(table).getByRole('row', { name: /Newsletter · issue/ });
  expect(cells(link)).toEqual([
    'Newsletter · issuegoto.community/october-issue',
    'Luma+1',
    '1,284',
    '48',
  ]);
  expect(within(link).getByRole('link')).toHaveAttribute('href', `/links/${LINK_ID}`);
  const reported = within(table).getByRole('row', { name: /LinkedIn · autumn-meetup/ });
  expect(cells(reported)).toEqual(['LinkedIn · autumn-meetup', 'Luma', '–', '80']);
  // Sources past the report's limit still add up.
  expect(cells(within(table).getByRole('row', { name: /Other sources/ }))[3]).toBe('3');
  // A link nobody signed up from is on the Links tab, not here.
  expect(within(table).queryByText(/Print/)).toBeNull();
});

it('asks for the chosen source and period, and keeps both in the address', async () => {
  const { router } = mountAt('/links?view=signups');
  await screen.findByText('131');
  expect(Object.fromEntries(asked[0] ?? [])).toMatchObject({
    by: 'link',
    types: 'events_and_forms',
  });
  expect(asked[0]?.get('since')).toMatch(/T00:00:00Z$/);
  fireEvent.change(screen.getByRole('combobox', { name: 'Signed up on' }), {
    target: { value: 'typeform' },
  });
  await waitFor(() => expect(asked.at(-1)?.get('source')).toBe('typeform'));
  expect(asked.at(-1)?.get('types')).toBe('events_and_forms');
  fireEvent.change(screen.getByRole('combobox', { name: 'Period' }), { target: { value: '30' } });
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ view: 'signups', on: 'typeform', days: 30 }),
  );
  fireEvent.change(screen.getByRole('combobox', { name: 'Signed up on' }), {
    target: { value: 'all' },
  });
  await waitFor(() => expect(asked.at(-1)?.has('types')).toBe(false));
  expect(asked.at(-1)?.has('source')).toBe(false);
});

it('says when nobody signed up', async () => {
  signups({
    ...REPORT,
    rows: [],
    reported: [],
    totals: { ...REPORT.totals, conversions: 0, unattributed: 0, reported: 0 },
  });
  mountAt('/links?view=signups');
  expect(await screen.findByText('No signups in this period.')).toBeVisible();
  expect(screen.getByTestId('signups-known')).toBeEmptyDOMElement();
});

it('offers a retry when the report fails', async () => {
  server.use(
    http.get('/v1/attribution/report', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'Unreachable' } }, { status: 400 }),
    ),
  );
  mountAt('/links?view=signups');
  expect(await screen.findByRole('button', { name: /try again|retry/i })).toBeVisible();
});
