import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { recorded, reset, server } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

const generic = SOURCE_FIXTURES.find((c) => c.id === 'c-generic');

beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/connections', () => HttpResponse.json({ connections: [generic] })),
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        id: 'c-generic',
        kind: 'generic',
        name: 'Product webhooks',
        credentials: ['secret'],
        config: { mapping: 'generic-users-activities' },
        status: 'active',
        auth: { kind: 'secret' },
        inbound: { last24h: 0, failed: 0, lastReceivedAt: null, lastProcessedAt: null },
      }),
    ),
  );
});

const patches = () => recorded.filter((r) => r.method === 'PATCH').map((r) => r.body);

it('explains how to retire a shared secret URL when enabling HMAC signing', async () => {
  server.use(
    http.get('/v1/connections/:id', () =>
      HttpResponse.json({
        ...generic,
        credentials: ['secret'],
        config: { signature: { algorithm: 'none' } },
        auth: { kind: 'secret' },
      }),
    ),
  );
  const { user } = mountAt('/sources/c-generic?tab=settings');
  const panel = within(await screen.findByRole('region', { name: 'Webhook source settings' }));
  await user.click(panel.getByRole('button', { name: 'Use HMAC signing' }));
  expect(
    await panel.findByText(/To retire the previous secret URL, replace the webhook secret/),
  ).toBeVisible();
  expect(patches()).toContainEqual({ config: { signature: { algorithm: 'hmac-sha256' } } });
});

it('lets an owner change the mapping, switch to a secret URL and replace the secret', async () => {
  const { user, queryClient } = mountAt('/sources/c-generic?tab=settings');
  const panel = await screen.findByRole('region', { name: 'Webhook source settings' });
  const mapping = within(panel).getByLabelText(/^JSON mapping/);
  expect(mapping).toHaveValue('generic-users-activities');
  await user.clear(mapping);
  await user.type(mapping, 'webhook-github-star');
  await user.click(within(panel).getByRole('button', { name: 'Save mapping settings' }));
  await waitFor(() =>
    expect(patches()).toContainEqual({
      config: { mapping: 'webhook-github-star', dedupeKey: null, trusted: false },
    }),
  );
  expect(await within(panel).findByText(/Replay a failed delivery/)).toBeVisible();

  await user.click(within(panel).getByRole('button', { name: 'Use a secret URL instead' }));
  await waitFor(() =>
    expect(patches()).toContainEqual({ config: { signature: { algorithm: 'none' } } }),
  );
  expect(await screen.findByText(/to\s+get the current address/)).toBeVisible();

  await user.click(within(panel).getByRole('button', { name: 'Generate' }));
  const secret = within(panel).getByLabelText(/Replace webhook secret/) as HTMLInputElement;
  expect(secret.value).toMatch(/^[a-f0-9]{64}$/);
  const generated = secret.value;
  const mutations = queryClient.getMutationCache().getAll();
  await user.click(within(panel).getByRole('button', { name: 'Replace secret' }));
  await waitFor(() =>
    expect(patches()).toContainEqual({
      config: {},
      credentials: { secret: generated },
    }),
  );
  await waitFor(() => expect(secret.value).toBe(''));
  // Includes the cached options, which could retain the secret in a closure.
  expect(queryClient.getMutationCache().getAll()).toEqual(mutations);
});

it('keeps a pending or failed secret replacement local to the form', async () => {
  let finish = () => {};
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const draft = 'replacement-kept-only-in-the-form';
  server.use(
    http.patch('/v1/connections/:id', async () => {
      await waiting;
      return HttpResponse.json({ error: { code: 'USAGE', message: draft } }, { status: 400 });
    }),
  );
  const { user, queryClient } = mountAt('/sources/c-generic?tab=settings');
  const panel = within(await screen.findByRole('region', { name: 'Webhook source settings' }));
  const input = panel.getByLabelText(/^Replace webhook secret/);
  const button = panel.getByRole('button', { name: 'Replace secret' });
  await user.type(input, draft);
  const mutations = queryClient.getMutationCache().getAll();
  try {
    await user.click(button);
    expect(button).toBeDisabled();
    expect(queryClient.getMutationCache().getAll()).toEqual(mutations);
  } finally {
    finish();
  }
  expect(await panel.findByRole('alert')).toHaveTextContent('Could not replace the webhook secret');
  expect(panel.getByRole('alert')).not.toHaveTextContent(draft);
  expect(input).toHaveValue(draft);
  expect(queryClient.getMutationCache().getAll()).toEqual(mutations);
});

it('says a mapping is not valid JSON beside its save button', async () => {
  const { user } = mountAt('/sources/c-generic?tab=settings');
  const panel = within(await screen.findByRole('region', { name: 'Webhook source settings' }));
  const mapping = panel.getByLabelText(/^JSON mapping/);
  await user.clear(mapping);
  await user.type(mapping, '{{broken');
  const save = panel.getByRole('button', { name: 'Save mapping settings' });
  await user.click(save);
  const problem = await panel.findByRole('alert');
  expect(problem).toHaveTextContent('The mapping is not valid JSON.');
  expect(save.closest('form')).toContainElement(problem);
  expect(patches()).toEqual([]);
});
