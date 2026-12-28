import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, it, vi } from 'vitest';
import type { Connection } from '../src/api/client.js';
import { mountAt } from './render.js';
import { server } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

afterEach(() => vi.useRealTimers());

const slack = SOURCE_FIXTURES[0] as Connection;
const capability = () => screen.getByText('Can DM team').closest('li');

it('shows the persisted verification on both tabs independently of the browser clock', async () => {
  let connection = slack;
  const verified = {
    ok: true,
    message: 'Browser check succeeded',
    details: { imWrite: true, chatWrite: true },
  };
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [connection] })),
    http.post('/v1/connections/:id/verify', () => {
      connection = { ...slack, lastVerify: { ...verified, checkedAt: '2026-01-01T00:00:00Z' } };
      return HttpResponse.json(verified);
    }),
  );
  const { user, queryClient } = mountAt('/sources/c1');
  await user.click(await screen.findByRole('button', { name: 'Verify now' }));
  await waitFor(() =>
    expect(queryClient.getMutationCache().getAll().at(-1)?.state.status).toBe('success'),
  );
  expect(capability()).toHaveAttribute('data-ok', 'true');
  await user.click(
    within(screen.getByRole('navigation', { name: 'Source sections' })).getByRole('link', {
      name: 'Settings',
    }),
  );
  const explanation = async (label: string, message: string) => {
    const trigger = await screen.findByText(label);
    await user.hover(trigger);
    const popover = await screen.findByRole('dialog', { name: label });
    await waitFor(() => expect(popover).toHaveTextContent(message));
    await user.keyboard('{Escape}');
    // Escape keeps the tooltip dismissed until the pointer leaves the trigger.
    await user.unhover(trigger);
  };
  await explanation('Check passed', verified.message);

  // A later CLI check is authoritative even if the server clock lags the browser.
  const message = 'Slack rejected the token';
  connection = {
    ...slack,
    lastVerify: {
      ok: false,
      message: 'Slack rejected the token. Reconnect the app or replace the bot token.',
      details: { imWrite: true, chatWrite: false, hint: 'private-provider-detail' },
      checkedAt: '2026-01-01T00:01:00Z',
    },
  };
  await act(() => queryClient.invalidateQueries({ queryKey: ['connections'] }));
  await explanation('Check failed', message);
  await user.click(
    within(screen.getByRole('navigation', { name: 'Source sections' })).getByRole('link', {
      name: 'Overview',
    }),
  );
  await explanation('Check failed', message);
  expect(screen.getByText('Can post to Slack').closest('li')).toHaveAttribute('data-ok', 'false');
  expect(JSON.stringify(queryClient.getQueryData(['connections']))).not.toContain(
    'private-provider-detail',
  );
  await user.click(
    within(screen.getByRole('navigation', { name: 'Source sections' })).getByRole('link', {
      name: 'Settings',
    }),
  );
  connection = { ...slack };
  delete connection.lastVerify;
  await act(() => queryClient.invalidateQueries({ queryKey: ['connections'] }));
  expect(await screen.findByText('Not checked yet.')).toBeVisible();
});

it.each(['overview', 'settings', 'runs'])(
  'shows verification pending and request errors on %s',
  async (tab) => {
    let respond!: () => void;
    const pending = new Promise<void>((resolve) => {
      respond = resolve;
    });
    server.use(
      http.post('/v1/connections/:id/verify', async () => {
        await pending;
        return HttpResponse.json(
          {
            error: {
              code: 'FORBIDDEN',
              message: 'private-provider-detail',
              hint: 'private-provider-detail',
            },
          },
          { status: 403 },
        );
      }),
    );
    const { user } = mountAt(`/sources/c1?tab=${tab}`);
    const trigger = await screen.findByRole('button', { name: 'Actions for Slack' });
    await user.click(trigger);
    expect(document.activeElement).toHaveTextContent('Check again');
    await user.keyboard('{Enter}');
    try {
      expect(await screen.findByText('Checking connection…')).toHaveAttribute('role', 'status');
    } finally {
      respond();
    }
    expect(
      (await screen.findAllByRole('alert')).some((alert) =>
        alert.textContent?.includes('Verification requires admin scope'),
      ),
    ).toBe(true);
    expect(document.body).not.toHaveTextContent('private-provider-detail');
    expect(screen.queryByText('Checking connection…')).toBeNull();
  },
);

it.each([
  [false, true, false],
  [true, false, false],
  [false, false, false],
  [undefined, true, false],
  [true, true, true],
])('reports DM capability for chatWrite=%s imWrite=%s as %s', async (chatWrite, imWrite, ok) => {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          { ...slack, lastVerify: { ...slack.lastVerify, details: { chatWrite, imWrite } } },
        ],
      }),
    ),
  );
  mountAt('/sources/c1');
  await screen.findByText('Can DM team');
  expect(capability()).toHaveAttribute('data-ok', String(ok));
  expect(capability()).toHaveTextContent(ok ? 'Yes:' : 'No:');
});

it.each(['Escape', 'Enter'])('returns source actions focus after %s', async (key) => {
  const { user } = mountAt('/sources/c1?tab=settings');
  const trigger = await screen.findByRole('button', { name: 'Actions for Slack' });
  await user.click(trigger);
  expect(screen.getByRole('menuitem', { name: 'Check again' })).toHaveFocus();
  await user.keyboard(`{${key}}`);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(trigger).toHaveFocus();
});

it.each(['succeeded', 'failed'])(
  'polls a queued run through progress to %s, then stops',
  async (status) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const oldRun = {
      kind: 'backfill',
      status: 'succeeded',
      startedAt: '2026-09-01T09:00:00Z',
      finishedAt: '2026-09-01T09:01:00Z',
    };
    let connection: Connection = { ...slack, lastRun: oldRun };
    let reads = 0;
    server.use(
      http.get('/v1/connections', () => {
        reads++;
        return HttpResponse.json({ connections: [connection] });
      }),
      http.post('/v1/connections/:id/backfill', () =>
        HttpResponse.json({ status: 'enqueued', job_id: 'queued-run' }, { status: 202 }),
      ),
    );
    const { user, unmount } = mountAt('/sources/c1?tab=runs');
    const button = await screen.findByRole('button', { name: 'Run now' });
    const idleReads = reads;
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(reads).toBe(idleReads);
    await user.click(button);
    expect(await screen.findByText('Run queued.')).toBeVisible();
    expect(button).toBeDisabled();
    const queuedReads = reads;
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await waitFor(() => expect(reads).toBeGreaterThan(queuedReads));
    expect(screen.getByText('Run queued.')).toBeVisible();
    connection = {
      ...connection,
      lastRun: {
        kind: 'backfill',
        status: 'running',
        startedAt: '2026-10-17T09:00:00Z',
        progress: { done: 1, estimated: 3 },
      },
    };
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByText('Backfill · page 1 of ~3')).toBeVisible();
    expect(screen.queryByText('Run queued.')).toBeNull();
    expect(button).toBeDisabled();
    connection = {
      ...connection,
      lastRun: {
        ...(connection.lastRun as NonNullable<Connection['lastRun']>),
        progress: { done: 2, estimated: 3 },
      },
    };
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByText('Backfill · page 2 of ~3')).toBeVisible();
    connection = {
      ...connection,
      lastRun: {
        ...(connection.lastRun as NonNullable<Connection['lastRun']>),
        status: 'deferred',
        finishedAt: '2026-10-17T09:00:30Z',
      },
    };
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByText('Backfill · waiting to retry')).toBeVisible();
    expect(button).toBeDisabled();
    const waitingReads = reads;
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await waitFor(() => expect(reads).toBeGreaterThan(waitingReads));
    connection = {
      ...connection,
      lastRun: {
        ...(connection.lastRun as NonNullable<Connection['lastRun']>),
        status,
        finishedAt: '2026-10-17T09:01:00Z',
        ...(status === 'failed' ? { error: 'Import failed' } : {}),
      },
    };
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(
      await screen.findByText(
        status === 'failed' ? 'Backfill failed · Import failed' : 'Backfill · succeeded',
      ),
    ).toBeVisible();
    await waitFor(() => expect(button).toBeEnabled());
    const finishedReads = reads;
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(reads).toBe(finishedReads);
    unmount();
  },
);

it('restarts from the beginning when the saved import position no longer fits', async () => {
  const bodies: unknown[] = [];
  const reason = 'The import cannot continue from its saved position. Restart the import.';
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          {
            ...slack,
            // A delivery that arrived after the failed import.
            lastRun: {
              kind: 'webhook',
              status: 'succeeded',
              startedAt: '2026-12-28T14:19:00Z',
              finishedAt: '2026-12-28T14:19:01Z',
            },
            restartRequired: reason,
          },
        ],
      }),
    ),
    http.post('/v1/connections/:id/backfill', async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({ status: 'no_worker', hint: 'Start a worker to import.' });
    }),
  );
  const { user } = mountAt('/sources/c1');
  await user.click(await screen.findByRole('button', { name: 'Restart import' }));
  await waitFor(() => expect(bodies).toEqual([{ cursor: null }]));
  expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
});

it('offers the restart when a delivery lands before the refused import is seen', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let connection: Connection = slack;
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [connection] })),
    http.post('/v1/connections/:id/backfill', () =>
      HttpResponse.json({ status: 'enqueued', job_id: 'queued-run' }, { status: 202 }),
    ),
  );
  const { user, unmount } = mountAt('/sources/c1');
  await user.click(await screen.findByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled());
  connection = {
    ...connection,
    lastRun: { kind: 'webhook', status: 'succeeded', startedAt: '2026-10-17T10:00:00Z' },
    restartRequired: 'The import cannot continue from its saved position. Restart the import.',
  };
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  const restart = await screen.findByRole('button', { name: 'Restart import' });
  await waitFor(() => expect(restart).toBeEnabled());
  // Its own restart is followed like any other import.
  await user.click(restart);
  await waitFor(() => expect(restart).toBeDisabled());
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(restart).toBeDisabled();
  unmount();
});

it('does not poll a refused enqueue and keeps the worker hint visible', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let reads = 0;
  server.use(
    http.get('/v1/connections', () => {
      reads++;
      return HttpResponse.json({ connections: [slack] });
    }),
    http.post('/v1/connections/:id/backfill', () =>
      HttpResponse.json({ status: 'no_worker', hint: 'Start a worker to import.' }),
    ),
  );
  const { user, unmount } = mountAt('/sources/c1');
  await user.click(await screen.findByRole('button', { name: 'Run now' }));
  expect(await screen.findByText("No worker is running, so this can't start yet.")).toBeVisible();
  const before = reads;
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(reads).toBe(before);
  expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled();
  unmount();
});

it('ignores an unrelated webhook, then notices an import that finishes between polls', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let connection: Connection = slack;
  let reads = 0;
  server.use(
    http.get('/v1/connections', () => {
      reads++;
      return HttpResponse.json({ connections: [connection] });
    }),
    http.post('/v1/connections/:id/backfill', () =>
      HttpResponse.json({ status: 'enqueued', job_id: 'queued-run' }, { status: 202 }),
    ),
  );
  const { user, unmount } = mountAt('/sources/c1?tab=runs');
  await user.click(await screen.findByRole('button', { name: 'Run now' }));
  await screen.findByText('Run queued.');
  connection = {
    ...connection,
    lastRun: { kind: 'webhook', status: 'succeeded', startedAt: '2026-10-17T10:00:00Z' },
  };
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(await screen.findByText('Webhook · succeeded')).toBeVisible();
  expect(screen.getByText('Run queued.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
  connection = {
    ...connection,
    lastRun: {
      kind: 'backfill',
      status: 'failed',
      startedAt: '2026-10-17T10:01:00Z',
      error: 'Import failed',
    },
  };
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(await screen.findByText('Backfill failed · Import failed')).toBeVisible();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled());
  expect(screen.queryByText('Run queued.')).toBeNull();
  const completedReads = reads;
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(reads).toBe(completedReads);
  unmount();
});

it('stops polling when leaving the source and does not carry its queued notice to another source', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let reads = 0;
  server.use(
    http.get('/v1/connections', () => {
      reads++;
      return HttpResponse.json({ connections: SOURCE_FIXTURES });
    }),
    http.post('/v1/connections/:id/backfill', () =>
      HttpResponse.json({ status: 'enqueued', job_id: 'queued-run' }, { status: 202 }),
    ),
  );
  const { user, router, unmount } = mountAt('/sources/c1');
  await user.click(await screen.findByRole('button', { name: 'Run now' }));
  await screen.findByText('Run queued.');
  await act(() => router.navigate({ to: '/sources/$id', params: { id: 'c-hubspot' } }));
  await screen.findByRole('heading', { name: 'HubSpot', level: 1 });
  expect(screen.queryByText('Run queued.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled();
  const navigationReads = reads;
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(reads).toBe(navigationReads);
  unmount();
  await act(() => vi.advanceTimersByTimeAsync(120_000));
  expect(reads).toBe(navigationReads);
});

it('lets an outside click move focus away from source actions', async () => {
  const { user } = mountAt('/sources/c1');
  const trigger = await screen.findByRole('button', { name: 'Actions for Slack' });
  await user.click(trigger);
  await user.tab();
  const overview = within(screen.getByRole('navigation', { name: 'Source sections' })).getByRole(
    'link',
    { name: 'Overview' },
  );
  await user.click(overview);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(overview).toHaveFocus();
});

it.each([false, true])(
  'only polls a deferred walk when it is the latest import (%s)',
  async (current) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let reads = 0;
    const latest = {
      id: 'latest',
      kind: 'backfill',
      status: current ? 'deferred' : 'succeeded',
      startedAt: '2026-10-18T09:00:00Z',
      finishedAt: '2026-10-18T09:01:00Z',
      pages: current ? 0 : 1,
      counts: {},
    };
    server.use(
      http.get('/v1/connections/:id/runs', () => {
        reads++;
        return HttpResponse.json({
          runs: [
            {
              ...latest,
              id: 'delivery',
              kind: 'webhook',
              status: 'succeeded',
              startedAt: '2026-10-18T09:02:00Z',
            },
            latest,
            {
              ...latest,
              id: 'abandoned',
              status: 'deferred',
              pages: 0,
              startedAt: '2026-10-17T09:00:00Z',
            },
          ],
        });
      }),
    );
    const { unmount } = mountAt('/sources/c1?tab=runs');
    await screen.findAllByText('Backfill · waiting to retry');
    const initialReads = reads;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    if (current) expect(reads).toBeGreaterThan(initialReads);
    else expect(reads).toBe(initialReads);
    unmount();
  },
);
