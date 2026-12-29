import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertComparableConfig } from '@ocmgr/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { parse } from 'yaml';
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
  expect(patches()).toContainEqual({
    config: { signature: { algorithm: 'hmac-sha256' } },
    expected: { config: { signature: { algorithm: 'none' } } },
  });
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
      config: { mapping: 'webhook-github-star' },
      expected: { config: { mapping: 'generic-users-activities' } },
    }),
  );
  expect(await within(panel).findByText(/Replay a failed delivery/)).toBeVisible();

  await user.click(within(panel).getByRole('button', { name: 'Use a secret URL instead' }));
  await waitFor(() =>
    expect(patches()).toContainEqual({
      config: { signature: { algorithm: 'none' } },
      expected: { config: { signature: null } },
    }),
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

function mappingFixture(initial: Record<string, unknown>) {
  let config = initial;
  const writes: unknown[] = [];
  const connection = () => ({ ...generic, config, credentials: [], auth: { kind: 'secret' } });
  server.use(
    http.get('/v1/connections/c-generic', () => HttpResponse.json(connection())),
    http.patch('/v1/connections/c-generic', async ({ request }) => {
      const body = (await request.json()) as { config: Record<string, unknown>; replace?: boolean };
      writes.push(body);
      config = body.replace ? body.config : { ...config, ...body.config };
      // The connector fills in its default mapping when the key is cleared.
      if (config.mapping === null) config = { ...config, mapping: 'generic-users-activities' };
      return HttpResponse.json(connection());
    }),
  );
  const { user, queryClient } = mountAt('/sources/c-generic?tab=settings');
  return {
    user,
    writes,
    changeOnServer: (next: Record<string, unknown>) => {
      config = next;
    },
    refresh: async (next: Record<string, unknown>) => {
      config = next;
      await act(() => queryClient.refetchQueries({ queryKey: ['connection', 'c-generic'] }));
    },
  };
}
// The mapping as it ships. Its samples name a click token, which the server
// refuses in `expected`.
const builtIn = parse(
  readFileSync(
    join(
      import.meta.dirname,
      '../../../packages/connectors/catalogue/generic-users-activities.yaml',
    ),
    'utf8',
  ),
) as Record<string, unknown>;

it.each([
  ['switching to a named mapping', 'webhook-github-star', 'webhook-github-star'],
  ['clearing it', '', null],
])('saves %s when the stored mapping is a copy of the built-in one', async (_, text, sent) => {
  expect(() => assertComparableConfig({ mapping: builtIn })).toThrow(/sensitive/);
  const initial = { mapping: builtIn, trusted: true };
  const { user, writes } = mappingFixture(initial);
  const input = await screen.findByLabelText(/^JSON mapping/);
  fireEvent.change(input, { target: { value: text } });
  await user.click(screen.getByRole('button', { name: 'Save mapping settings' }));
  await screen.findByText(/Replay a failed delivery/);
  expect(writes).toEqual([{ config: { mapping: sent }, expectedConfig: initial }]);
  expect(input).toHaveValue(text || 'generic-users-activities');
});

it.each([
  ['a named mapping', 'webhook-github-star', 'webhook-github-star'],
  ['no mapping', '', null],
])(
  'shows a conflict and keeps the edit when the inline mapping moves before %s is saved',
  async (_, text, sent) => {
    const theirs = { mapping: { ...builtIn, title: 'Changed by a colleague' } };
    const { user, writes, changeOnServer } = mappingFixture({ mapping: builtIn });
    const input = await screen.findByLabelText(/^JSON mapping/);
    fireEvent.change(input, { target: { value: text } });
    changeOnServer(theirs);
    let refused: unknown;
    server.use(
      http.patch(
        '/v1/connections/c-generic',
        async ({ request }) => {
          refused = await request.json();
          return HttpResponse.json(
            { error: { code: 'CONFLICT', message: 'Connection configuration changed.' } },
            { status: 409 },
          );
        },
        { once: true },
      ),
    );
    const save = screen.getByRole('button', { name: 'Save mapping settings' });
    await user.click(save);
    expect(await screen.findByText(/JSON mapping changed elsewhere/)).toBeVisible();
    expect(refused).toEqual({ config: { mapping: sent }, expectedConfig: { mapping: builtIn } });
    expect(input).toHaveValue(text);
    expect(save).toBeDisabled();
    expect(writes).toEqual([]);

    // After reviewing theirs, the same edit saves against the refreshed config.
    await user.click(screen.getByRole('button', { name: 'Reset conflicting edits' }));
    expect((input as HTMLTextAreaElement).value).toContain('Changed by a colleague');
    fireEvent.change(input, { target: { value: text } });
    await user.click(save);
    await screen.findByText(/Replay a failed delivery/);
    expect(writes).toEqual([{ config: { mapping: sent }, expectedConfig: theirs }]);
  },
);

it('replaces an edited inline mapping as a unit without writing engine metadata', async () => {
  const columns = {
    id: { aliases: ['id'], skip: true },
    name: { aliases: ['name'], field: 'name', transform: 'text' },
  };
  const users = {
    records: '/users',
    external_id: { from: ['id'], fallback: 'drop' },
    unknown_columns: 'ignore',
    columns,
  };
  const mapping = {
    id: 'guests',
    version: 1,
    title: 'Guests',
    format: 'json',
    source_kind: 'generic',
    streams: { users },
    samples: [
      {
        name: 'Guest',
        stream: 'users',
        json: { id: 'ada', name: 'Ada' },
        expect: { externalId: 'id:ada', fragments: [{ field: 'name', value: 'Ada' }] },
      },
    ],
  };
  const stored = {
    ...mapping,
    streams: {
      users: {
        ...users,
        columns: { ...columns, title: { aliases: ['title'], field: 'title', transform: 'text' } },
      },
    },
  };
  const signature = { algorithm: 'hmac-sha256' };
  const initial = {
    connector: 'generic',
    _reauthPriorStatus: 'active',
    mapping: stored,
    dedupeKey: '/id',
    trusted: true,
    signature,
  };
  const { user, writes } = mappingFixture(initial);
  fireEvent.change(await screen.findByLabelText(/^JSON mapping/), {
    target: { value: JSON.stringify(mapping) },
  });
  await user.clear(screen.getByLabelText('Delivery ID JSON pointer'));
  await user.click(screen.getByRole('button', { name: 'Save mapping settings' }));
  await screen.findByText(/Replay a failed delivery/);
  expect(writes).toEqual([
    { expectedConfig: initial, replace: true, config: { mapping, trusted: true, signature } },
  ]);
  expect(screen.getByRole('button', { name: 'Save mapping settings' })).toBeDisabled();
});

it('preserves pointer spaces and a refreshed mapping, then drops success on the next edit', async () => {
  const { user, writes, refresh } = mappingFixture({
    mapping: 'generic-users-activities',
    dedupeKey: '/old',
  });
  const input = await screen.findByLabelText('Delivery ID JSON pointer');
  fireEvent.change(input, { target: { value: '/delivery id  ' } });
  const updated = { mapping: 'webhook-github-star', dedupeKey: '/old' };
  await refresh(updated);
  await screen.findByDisplayValue('webhook-github-star');
  const save = screen.getByRole('button', { name: 'Save mapping settings' });
  await user.click(save);
  await screen.findByText(/Replay a failed delivery/);
  expect(writes).toEqual([
    { expected: { config: { dedupeKey: '/old' } }, config: { dedupeKey: '/delivery id  ' } },
  ]);
  expect(input).toHaveValue('/delivery id  ');
  expect(save).toBeDisabled();
  fireEvent.change(input, { target: { value: '/next' } });
  expect(save).toBeEnabled();
  expect(screen.queryByText(/Replay a failed delivery/)).toBeNull();
});

it('protects a concurrent pointer edit until the owner reviews the refreshed settings', async () => {
  const { user, writes, refresh } = mappingFixture({ dedupeKey: '/old' });
  const input = await screen.findByLabelText('Delivery ID JSON pointer');
  fireEvent.change(input, { target: { value: '/mine' } });
  await refresh({ dedupeKey: '/theirs' });
  expect(await screen.findByText(/Delivery ID JSON pointer changed elsewhere/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Save mapping settings' })).toBeDisabled();
  expect(writes).toEqual([]);
  expect(input).toHaveValue('/mine');
  await user.click(screen.getByRole('button', { name: 'Reset conflicting edits' }));
  expect(input).toHaveValue('/theirs');
});

it('reloads a conflict at save time and lets the owner retain independent changes', async () => {
  const { user, writes, changeOnServer } = mappingFixture({ dedupeKey: '/old' });
  const input = await screen.findByLabelText('Delivery ID JSON pointer');
  fireEvent.change(input, { target: { value: '/mine' } });
  await user.selectOptions(screen.getByLabelText('Trust pushed email verification'), 'true');
  changeOnServer({ dedupeKey: '/theirs' });
  server.use(
    http.patch(
      '/v1/connections/c-generic',
      () =>
        HttpResponse.json(
          { error: { code: 'CONFLICT', message: 'Connection configuration changed.' } },
          { status: 409 },
        ),
      { once: true },
    ),
  );
  const save = screen.getByRole('button', { name: 'Save mapping settings' });
  await user.click(save);
  const reset = await screen.findByRole('button', { name: 'Reset conflicting edits' });
  expect(input).toHaveValue('/mine');
  await user.click(reset);
  expect(input).toHaveValue('/theirs');
  await user.click(save);
  await screen.findByText(/Replay a failed delivery/);
  expect(writes).toEqual([{ expected: { config: { trusted: null } }, config: { trusted: true } }]);
});

it('follows later refreshes once the stored value agrees with a local edit', async () => {
  const { refresh } = mappingFixture({ dedupeKey: '/old' });
  const input = await screen.findByLabelText('Delivery ID JSON pointer');
  fireEvent.change(input, { target: { value: '/mine' } });
  await refresh({ dedupeKey: '/mine' });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Save mapping settings' })).toBeDisabled(),
  );
  await refresh({ dedupeKey: '/later' });
  await waitFor(() => expect(input).toHaveValue('/later'));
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
