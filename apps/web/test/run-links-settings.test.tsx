import { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { applyLinkDecision, runsKey } from '../src/screens/run-link.js';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

beforeEach(reset);
const row = (id: string, address: string, allowed: boolean) => ({
  id,
  agent: 'OpenClaw',
  address,
  allowed,
  decided_at: '2026-12-21T12:00:00Z',
});
function fixture(rows: ReturnType<typeof row>[]) {
  let current = rows;
  const read = vi.fn(() =>
    HttpResponse.json({
      // The API puts allowed addresses first.
      addresses: [...current].sort((a, b) => Number(b.allowed) - Number(a.allowed)),
    }),
  );
  const change = vi.fn(async ({ request, params }) => {
    const { allowed } = (await request.json()) as { allowed: boolean };
    current = current.map((r) => (r.id === params.id ? { ...r, allowed } : r));
    return HttpResponse.json(current.find((r) => r.id === params.id));
  });
  server.use(
    http.get('/v1/run-link-addresses', read),
    http.patch('/v1/run-link-addresses/:id', change),
  );
  return { read, change };
}

it('lets an owner stop and restore links to an address with no run to open', async () => {
  setAuth({ workflows: true });
  const { change } = fixture([
    row('a1', 'https://gateway.example.com', true),
    row('a2', 'https://old.example.com:8443', false),
  ]);
  const { user } = mountAt('/settings?section=access');
  const section = within(await screen.findByRole('region', { name: 'Run links' }));
  const hosts = () => section.getAllByText(/example\.com/).map((node) => node.textContent);
  expect(hosts()).toEqual(['gateway.example.com', 'old.example.com:8443']);
  expect(section.getByText('Allowed')).toBeVisible();
  expect(section.getByText('Off')).toBeVisible();

  await user.click(
    section.getByRole('button', { name: 'Stop linking to OpenClaw at gateway.example.com' }),
  );
  await section.findByRole('button', { name: 'Allow links to OpenClaw at gateway.example.com' });
  expect(change).toHaveBeenCalledTimes(1);
  expect(section.queryByText('Allowed')).toBeNull();

  await user.click(
    section.getByRole('button', { name: 'Allow links to OpenClaw at old.example.com:8443' }),
  );
  await section.findByRole('button', { name: 'Stop linking to OpenClaw at old.example.com:8443' });
  // The API now lists the other address first. The rows must not swap.
  expect(hosts()).toEqual(['gateway.example.com', 'old.example.com:8443']);
});

it('says when a change was not saved and keeps the old state', async () => {
  setAuth({ workflows: true });
  fixture([row('a1', 'https://gateway.example.com', true)]);
  server.use(
    http.patch('/v1/run-link-addresses/:id', () =>
      HttpResponse.json({ error: { code: 'INTERNAL', message: 'Not saved.' } }, { status: 500 }),
    ),
  );
  const { user } = mountAt('/settings?section=access');
  const stop = await screen.findByRole('button', { name: /Stop linking to OpenClaw at gateway/ });
  await user.click(stop);
  expect(await screen.findByText('Not saved.')).toBeVisible();
  await waitFor(() => expect(stop).toBeEnabled());
  expect(screen.getByText('Allowed')).toBeVisible();
});

it('shows the saved choice and offers a retry when the refresh after it fails', async () => {
  setAuth({ workflows: true });
  const { read } = fixture([row('a1', 'https://gateway.example.com', true)]);
  const { user } = mountAt('/settings?section=access');
  const stop = await screen.findByRole('button', { name: /Stop linking to OpenClaw at gateway/ });
  let broken = true;
  server.use(
    http.get('/v1/run-link-addresses', () =>
      broken
        ? HttpResponse.json({ error: { code: 'INTERNAL', message: 'No.' } }, { status: 500 })
        : read(),
    ),
  );
  await user.click(stop);
  const section = within(screen.getByRole('region', { name: 'Run links' }));
  expect(await section.findByText('Couldn’t load the latest run links.')).toBeVisible();
  expect(section.getByText('Off')).toBeVisible();
  expect(
    section.getByRole('button', { name: 'Allow links to OpenClaw at gateway.example.com' }),
  ).toBeEnabled();

  broken = false;
  await user.click(section.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(section.queryByRole('alert')).toBeNull());
  expect(section.getByText('Off')).toBeVisible();
});

it('keeps a saved choice when an older read of the list finishes after it', async () => {
  setAuth({ workflows: true });
  const { read, change } = fixture([row('a1', 'https://gateway.example.com', true)]);
  const { user, router } = mountAt('/settings?section=access');
  const stop = await screen.findByRole('button', { name: /Stop linking to OpenClaw at gateway/ });
  let save = () => {};
  const saving = new Promise<void>((done) => {
    save = done;
  });
  let finish = () => {};
  const older = new Promise<void>((done) => {
    finish = done;
  });
  const began = vi.fn();
  server.use(
    http.patch('/v1/run-link-addresses/:id', async (info) => {
      await saving;
      return change(info);
    }),
    http.get(
      '/v1/run-link-addresses',
      async () => {
        const before = read();
        began();
        await older;
        return before;
      },
      { once: true },
    ),
  );
  await user.click(stop);
  // Leave and come back while the change is still being saved.
  await act(() => router.navigate({ to: '/settings', search: { section: 'workspace' } }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Run links' })).toBeNull());
  await act(() => router.navigate({ to: '/settings', search: { section: 'access' } }));
  await waitFor(() => expect(began).toHaveBeenCalled());

  save();
  await waitFor(() => expect(change).toHaveBeenCalled());
  await act(() => new Promise((done) => setTimeout(done, 50)));
  finish();
  await act(() => new Promise((done) => setTimeout(done, 50)));
  const section = within(await screen.findByRole('region', { name: 'Run links' }));
  expect(section.getByText('Off')).toBeVisible();
  expect(section.queryByText('Allowed')).toBeNull();
});

it('offers a retry when the list does not load', async () => {
  setAuth({ workflows: true });
  fixture([row('a1', 'https://gateway.example.com', true)]);
  let broken = true;
  server.use(
    http.get('/v1/run-link-addresses', () =>
      broken
        ? HttpResponse.json({ error: { code: 'INTERNAL', message: 'No.' } }, { status: 500 })
        : undefined,
    ),
  );
  const { user } = mountAt('/settings?section=access');
  const section = within(await screen.findByRole('region', { name: 'Run links' }));
  expect(section.getByText('Couldn’t load run links.')).toBeVisible();
  broken = false;
  await user.click(section.getByRole('button', { name: 'Try again' }));
  expect(await section.findByText('gateway.example.com')).toBeVisible();
});

it('shows nothing before the first decision', async () => {
  setAuth({ workflows: true });
  const { read } = fixture([]);
  mountAt('/settings?section=access');
  await waitFor(() => expect(read).toHaveBeenCalled());
  expect(await screen.findByRole('heading', { name: 'Agents & connectors' })).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'Run links' })).toBeNull();
});

it.each([
  ['a member', { workflows: true, role: 'member' as const }],
  ['a viewer', { workflows: true, role: 'viewer' as const }],
  ['an instance with workflows off', { workflows: false }],
])('does not ask for the list for %s', async (_, auth) => {
  setAuth(auth);
  const { read } = fixture([row('a1', 'https://gateway.example.com', true)]);
  mountAt('/settings?section=access');
  expect(await screen.findByRole('heading', { name: 'Agents & connectors' })).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'Run links' })).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it('changes one agent and leaves another at the same address alone', async () => {
  setAuth({ workflows: true });
  const { change } = fixture([
    row('a1', 'https://agents.example.com', true),
    { ...row('a2', 'https://agents.example.com', true), agent: 'Hermes' },
  ]);
  const { user } = mountAt('/settings?section=access');
  const section = within(await screen.findByRole('region', { name: 'Run links' }));
  const names = () =>
    section.getAllByRole('button').map((button) => button.getAttribute('aria-label'));
  expect(names()).toEqual([
    'Stop linking to Hermes at agents.example.com',
    'Stop linking to OpenClaw at agents.example.com',
  ]);

  await user.click(
    section.getByRole('button', { name: 'Stop linking to Hermes at agents.example.com' }),
  );
  await waitFor(() =>
    expect(names()).toEqual([
      'Allow links to Hermes at agents.example.com',
      'Stop linking to OpenClaw at agents.example.com',
    ]),
  );
  expect(section.getAllByText(/^(Allowed|Off)$/).map((node) => node.textContent)).toEqual([
    'Off',
    'Allowed',
  ]);
  expect(change).toHaveBeenCalledTimes(1);
  expect(change.mock.calls[0]?.[0].params.id).toBe('a2');
});

it.each([true, false])('applies a decision to every cached run it covers (%s)', async (allowed) => {
  const cache = new QueryClient();
  const address = 'https://gateway.example.com';
  const link = `${address}/automations?job=a&run=b`;
  const before = allowed ? ('declined' as const) : ('allowed' as const);
  const run = (id: string, agent = 'OpenClaw', at = address) => {
    const data = {
      id,
      agent,
      link: allowed ? null : link,
      link_address: { address: at, state: before },
    };
    cache.setQueryData([...runsKey('ws-1'), id], data);
    return data;
  };
  run('same-1');
  run('same-2');
  const kept = [run('host', 'OpenClaw', 'https://other.example.com'), run('agent', 'Hermes')];
  const rows = [row('a1', address, !allowed), { ...row('a2', address, !allowed), agent: 'Hermes' }];
  cache.setQueryData([...runsKey('ws-1'), 'addresses'], { addresses: rows });

  await applyLinkDecision(cache, 'ws-1', { agent: 'OpenClaw', address, allowed });
  for (const id of ['same-1', 'same-2'])
    expect(cache.getQueryData([...runsKey('ws-1'), id])).toMatchObject({
      link: null,
      link_address: { address, state: allowed ? 'allowed' : 'declined' },
    });
  for (const data of kept) expect(cache.getQueryData([...runsKey('ws-1'), data.id])).toEqual(data);
  expect(cache.getQueryData([...runsKey('ws-1'), 'addresses'])).toEqual({
    addresses: [{ ...rows[0], allowed }, rows[1]],
  });
});
