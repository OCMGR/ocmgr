import { screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { keyboardFocus } from './member-focus.js';
import { mountAt } from './render.js';
import { recorded, server, setAuth } from './server.js';

it('pins a segment through update_segment', async () => {
  const { user } = mountAt('/segments?open=seg-1');
  await user.click(await screen.findByRole('button', { name: 'More actions' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Pin to Home' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'PATCH' && r.path === '/v1/segments/seg-1')?.body,
    ).toEqual({ pinned: true }),
  );
});

it('watches this person in the current teammate’s DM', async () => {
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Notify me' }));
  await user.click(screen.getByRole('button', { name: 'Follow' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({ filter: { member: 'mem-1' }, destination_user_email: 'ada@lattice.com' }),
  );
  // The rule's name is free text erasure never reaches, so it must not carry
  // the watched person's name.
  const body = recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')
    ?.body as { name?: string };
  expect(body.name).not.toContain('Priya');
});

it('says the member’s activity could not be read, not that there was none', async () => {
  server.use(
    http.get('/v1/activity/summary', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'database down' } }, { status: 500 }),
    ),
  );
  mountAt('/members/mem-1');
  expect(
    await screen.findByText(/Couldn't load activity totals./, {}, { timeout: 4000 }),
  ).toBeVisible();
  expect(screen.queryByText(/Nothing in the last twelve weeks/)).toBeNull();
});

it('says the member’s activity is being read, not that there was none, while it is', async () => {
  server.use(http.get('/v1/activity/summary', () => new Promise<never>(() => {})));
  mountAt('/members/mem-1');
  expect(
    (await screen.findByRole('img', { name: /^Contributions per week/ })).closest('[aria-busy]'),
  ).toHaveAttribute('aria-busy', 'true');
  expect(screen.queryByText(/Nothing in the last twelve weeks/)).toBeNull();
});

// A Slack export is also a `slack` source, but create_routing_rule refuses
// it as a destination. Selection must find the live Slack connection.
it('points Notify me at the Slack Web API connection, never an export', async () => {
  const base = {
    kind: 'slack',
    status: 'active',
    internal: false,
    hasCredentials: true,
    createdAt: '2026-01-01T00:00:00Z',
    identityCount: 1,
  };
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          { ...base, id: 'c-export', name: 'Slack export', connector: 'slack-export' },
          { ...base, id: 'c-api', name: 'Slack', connector: 'slack' },
        ],
      }),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Notify me' }));
  await user.click(screen.getByRole('button', { name: 'Follow' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({ destination_connection_id: 'c-api' }),
  );
});

it('points a segment’s Notify me at the Slack Web API connection, never an export', async () => {
  const base = {
    kind: 'slack',
    status: 'active',
    internal: false,
    hasCredentials: true,
    createdAt: '2026-01-01T00:00:00Z',
    identityCount: 1,
  };
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          { ...base, id: 'c-export', name: 'Slack export', connector: 'slack-export' },
          { ...base, id: 'c-api', name: 'Slack', connector: 'slack' },
        ],
      }),
    ),
  );
  const { user } = mountAt('/segments?open=seg-1');
  await user.click(await screen.findByRole('button', { name: 'Use this segment' }));
  await user.click(screen.getByRole('menuitem', { name: 'Notify me' }));
  await user.click(await screen.findByRole('button', { name: 'Notify me' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({ destination_connection_id: 'c-api', filter: { segment: 'seg-1' } }),
  );
});

it('disables a segment’s Notify me for a member, and says why', async () => {
  setAuth({ role: 'member' });
  const { user } = mountAt('/segments?open=seg-1');
  await user.click(await screen.findByRole('button', { name: 'Use this segment' }));
  const button = screen.getByRole('menuitem', { name: 'Notify me' });
  expect(button).toBeDisabled();
  await user.hover(button.closest('span') as HTMLElement);
  expect(await screen.findByRole('dialog', { name: 'Notify me' })).toHaveTextContent(
    'Only a workspace owner',
  );
});

it('inserts a workspace @mention and sends the selected user ID', async () => {
  const { user } = mountAt('/members/mem-1');
  await screen.findByRole('option', { name: 'Grace Hopper' });
  await user.selectOptions(screen.getByLabelText('Mention a teammate'), 'user-2');
  expect(screen.getByLabelText('Add a note')).toHaveValue('@Grace Hopper ');
  await user.click(screen.getByRole('button', { name: 'Save note' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'POST' && r.path === '/v1/notes')?.body).toMatchObject(
      { mentions: ['user-2'] },
    ),
  );
});

it('opens busiest threads with filters and displays metadata counts only', async () => {
  const requests: URL[] = [];
  server.use(
    http.get('/v1/activity/threads', ({ request }) => {
      requests.push(new URL(request.url));
      return HttpResponse.json({
        threads: [
          {
            connectionId: 'c1',
            threadRef: 'github:thread:1',
            source: 'github',
            ref: 'https://example.org/1',
            tone: 'negative',
            negative: 2,
            replies: 7,
            participants: 3,
            lastActivityAt: new Date().toISOString(),
            answered: false,
          },
        ],
        limit: 25,
      });
    }),
  );
  mountAt('/activity?view=threads&source=github&tone=negative');
  expect(
    await screen.findByText('Tone: negative · 2 negative · 7 replies · 3 participants'),
  ).toBeVisible();
  expect(screen.getByRole('link', { name: 'github:thread:1' })).toHaveAttribute(
    'href',
    'https://example.org/1',
  );
  expect(requests[0]?.searchParams.get('team')).toBe('false');
  expect(requests[0]?.searchParams.get('source')).toBe('github');
  expect(requests[0]?.searchParams.get('tone')).toBe('negative');
});

/*
 * Both actions require `admin` on the server; a `member` has only `write`,
 * so offering the controls would lead to a 403.
 */
it('disables Notify me for a member, and says why', async () => {
  setAuth({ role: 'member' });
  mountAt('/members/mem-1');
  const button = await screen.findByRole('button', { name: 'Notify me' });
  expect(button).toBeDisabled();
  keyboardFocus(button.closest('[tabindex]') as HTMLElement);
  expect(await screen.findByText('Ask an owner to turn this on.')).toBeVisible();
});

it('offers Export CSV on Activity to an owner only', async () => {
  const owner = mountAt('/activity');
  expect(await screen.findByRole('link', { name: 'Export CSV' })).toBeVisible();
  owner.unmount();
  setAuth({ role: 'member' });
  mountAt('/activity');
  await screen.findByRole('heading', { name: 'Activity' });
  expect(screen.queryByRole('link', { name: 'Export CSV' })).toBeNull();
});

it('shows combined weekly totals independently of the paged contribution history', async () => {
  let requests = 0;
  server.use(
    http.get('/v1/activity/summary', ({ request }) => {
      requests++;
      expect(new URL(request.url).searchParams.get('days')).toBe('168');
      return HttpResponse.json({
        until: new Date().toISOString(),
        sources: [
          {
            source: 'slack',
            total: 6001,
            buckets: [...Array<number>(12).fill(0), 1001, ...Array<number>(10).fill(0), 5000],
          },
          {
            source: 'github',
            total: 7,
            buckets: [...Array<number>(12).fill(0), 7, ...Array<number>(11).fill(0)],
          },
        ],
      });
    }),
  );
  mountAt('/members/mem-1');
  expect(
    await screen.findByRole('img', {
      name: 'Contributions per week: 1008, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5000',
    }),
  ).toBeVisible();
  expect(requests).toBe(1);
  expect(recorded.some((request) => request.path === '/v1/activity')).toBe(true);
});
