import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

beforeEach(reset);

it('keeps profile, enrichment, organization and note controls without their explanatory sentences', async () => {
  mountAt('/members/mem-1');
  expect(await screen.findByRole('heading', { name: 'Profile' })).toBeVisible();
  expect(await screen.findByLabelText('Add a note')).toBeVisible();
  expect(await screen.findByText('Set up enrichment')).toBeVisible();
  for (const sentence of [
    /Each value says where it came from/,
    /Every link can be undone/,
    /Datum never buys data/,
    /Enriched attributes in Profile/,
    /Organizations are derived from non-enrichment/,
    /Community context added by your team/,
  ])
    expect(screen.queryByText(sentence)).toBeNull();
});

it('keeps account evidence without the merge explanation', async () => {
  mountAt('/members/mem-1?tab=accounts');
  expect(await screen.findByRole('heading', { name: 'Why these are one person' })).toBeVisible();
  expect(screen.queryByText(/Every merge, with what it was decided on/)).toBeNull();
  expect(screen.getByRole('heading', { name: 'Linked accounts' })).toBeVisible();
});

it('keeps the workspace History link on its own', async () => {
  mountAt('/members/mem-1?tab=history');
  expect(await screen.findByRole('link', { name: 'History →' })).toHaveAttribute(
    'href',
    '/history',
  );
  expect(screen.queryByText(/The whole workspace.s trail/)).toBeNull();
});

it('links the empty member routing card to routing settings', async () => {
  server.use(http.get('/v1/routing-rules', () => HttpResponse.json({ rules: [], total: 0 })));
  mountAt('/members/mem-1');
  const link = await screen.findByRole('link', { name: 'Add routing rule' });
  expect(link).toHaveAttribute('href', '/settings?section=routing&rule=new&member=mem-1');
  await waitFor(() => expect(link.parentElement).toHaveTextContent('no ruleAdd routing rule'));
});

it('keeps busiest threads without the explanatory paragraph', async () => {
  mountAt('/activity?view=threads');
  expect(await screen.findByRole('button', { name: 'Busiest threads' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(screen.queryByText(/Observed replies after the first recorded contribution/)).toBeNull();
});

it('omits unsupplied headcount and its old on-page explanation', async () => {
  mountAt('/organisations/lattice.com?tab=about');
  await screen.findByRole('table', { name: 'Key people' });
  expect(screen.queryByText('No headcount: connect an enrichment provider.')).toBeNull();
  expect(screen.queryByText(/this row is derived from the addresses/)).toBeNull();
});
