import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { keyboardFocus } from './member-focus.js';
import { deferredResponse, mountAt } from './render.js';
import { recorded, reset, server, setAuth } from './server.js';

const destination = {
  id: 'webhook-1',
  type: 'webhook',
  topics: ['member.created'],
  disabledAt: null,
  createdAt: null,
  target: 'https://example.com/events',
  config: { url: 'https://example.com/events' },
  recentFailures: 0,
  lastAttemptStatus: null,
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/events', () => HttpResponse.json({ eventsDeliverySince: null, events: [] })),
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, hosted: false, destinations: [] }),
    ),
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        // What a denied instance lists: only the transports the egress
        // boundary covers.
        webhooksOnly: true,
        types: [
          {
            type: 'webhook',
            label: 'Webhook',
            configFields: [
              { key: 'url', label: 'URL', required: true, sensitive: false, type: 'text' },
            ],
            credentialFields: [],
          },
          { type: 'hookdeck', label: 'Hookdeck', configFields: [], credentialFields: [] },
          { type: 'rabbitmq', label: 'RabbitMQ', configFields: [], credentialFields: [] },
        ],
      }),
    ),
    http.get('/v1/events/topics', () =>
      HttpResponse.json({
        includePersonalData: false,
        topics: [
          {
            topic: 'member.created',
            description: 'A new member.',
            sample: { member_id: 'sample' },
          },
          { topic: 'activity.created', description: 'A new activity.', sample: {} },
        ],
      }),
    ),
  );
});
it('offers native n8n setup without Outpost and downloads inactive templates without credentials', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: false, hosted: false, destinations: [] }),
    ),
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        configured: false,
        webhooksOnly: true,
        types: [
          {
            type: 'n8n',
            label: 'n8n',
            configFields: [
              {
                key: 'reporter_key',
                type: 'text',
                label: 'Reporter',
                required: true,
                sensitive: false,
              },
            ],
            credentialFields: [],
          },
        ],
      }),
    ),
    http.get('/v1/api-keys', () =>
      HttpResponse.json({
        keys: [
          { id: 'general', name: 'General credentials', scopes: ['read'] },
          { id: 'report', name: 'Welcome reports', scopes: [] },
          { id: 'revoked', name: 'Retired', scopes: [], revokedAt: '2026-01-01T00:00:00Z' },
        ],
      }),
    ),
    http.get('/v1/events/subscriptions/triggers', () => HttpResponse.json({ events: [] })),
  );
  const { user } = mountAt('/destinations');
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'n8n' }));
  expect(await screen.findByRole('option', { name: 'Welcome reports' })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: 'General credentials' })).toBeNull();
  expect(screen.queryByRole('option', { name: 'Retired' })).toBeNull();
  for (const name of [/Download n8n template/, /Download error workflow/]) {
    const link = screen.getByRole('link', { name }).getAttribute('href') ?? '';
    const json = decodeURIComponent(link.slice(link.indexOf(',') + 1));
    expect(JSON.parse(json).active).toBe(false);
    expect(json).toContain(`${window.location.origin}/v1/automations/callback`);
    expect(json).not.toContain('ocmgr_live_');
  }
  expect(screen.getByRole('button', { name: 'Create destination' })).toBeDisabled();
});

it('offers Discourse Workflows with one template that also reports failures', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: false, hosted: false, destinations: [] }),
    ),
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        configured: false,
        webhooksOnly: true,
        types: [
          {
            type: 'discourse_workflows',
            label: 'Discourse Workflows',
            configFields: [],
            credentialFields: [],
          },
        ],
      }),
    ),
    http.get('/v1/events/subscriptions/triggers', () => HttpResponse.json({ events: [] })),
  );
  const { user } = mountAt('/destinations');
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'Discourse Workflows' }));
  const link = await screen.findByRole('link', { name: /Download Discourse template/ });
  expect(screen.queryByRole('link', { name: /Download error workflow/ })).toBeNull();
  const href = link.getAttribute('href') ?? '';
  const json = decodeURIComponent(href.slice(href.indexOf(',') + 1));
  expect(json).toContain(`${window.location.origin}/v1/automations/callback`);
  expect(json).not.toContain('datum.example.org');
  expect(json).not.toContain('ocmgr_live_');
  const types = JSON.parse(json).nodes.map((node: { type: string }) => node.type);
  expect(types).toEqual(expect.arrayContaining(['trigger:webhook', 'trigger:error']));
});

it('opens a filtered destination grid from Sources and starts the selected mapping', async () => {
  const { user, router } = mountAt('/sources');
  await user.click(await screen.findByRole('link', { name: 'Destinations' }));
  expect(await screen.findByRole('heading', { name: 'Explore destinations' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'Destinations' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  const storage = await screen.findByRole('button', { name: /^Storage / });
  const tile = () => screen.getByRole('button', { name: 'Snowflake' }).className;
  const size = tile();
  await user.click(storage);
  expect(tile()).toBe(size);
  expect(screen.queryByRole('button', { name: 'Salesforce' })).toBeNull();
  await user.type(screen.getByRole('searchbox', { name: 'Search destinations' }), 'snow');
  expect(screen.queryByRole('button', { name: 'BigQuery' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Snowflake' }));
  expect(await screen.findByLabelText('Write to')).toHaveValue('snowflake');
  expect(router.state.location.search).toMatchObject({ add: 'piece:snowflake' });
  await user.type(screen.getByLabelText('Call it'), 'Member backup');
  await user.selectOptions(screen.getByLabelText('Write to'), 'postgres');
  expect(await screen.findByRole('heading', { name: 'Set up Postgres' })).toBeVisible();
  expect(router.state.location.search).toMatchObject({ add: 'piece:postgres' });
  expect(screen.getByLabelText('Call it')).toHaveValue('Member backup');
  expect(screen.getByLabelText('Write to')).toHaveValue('postgres');
  const setup = within(screen.getByRole('complementary', { name: 'Set up Postgres' }));
  await user.click(setup.getByRole('button', { name: 'Cancel' }));
  const guard = await screen.findByRole('dialog', { name: 'Unsaved changes' });
  await user.click(within(guard).getByRole('button', { name: 'Stay here' }));
  expect(screen.getByLabelText('Call it')).toHaveValue('Member backup');
});

it.each(['/settings?section=destinations&', '/settings/destinations?'])(
  'preserves old links from %s',
  async (prefix) => {
    const { router } = mountAt(prefix + 'agent=a&grant=g&subscription=s&subscriber=client#details');
    await waitFor(() => expect(router.state.location.pathname).toBe('/destinations'));
    expect(router.state.location.search).toEqual({
      agent: 'a',
      grant: 'g',
      subscription: 's',
      subscriber: 'client',
    });
    expect(router.state.location.hash).toBe('details');
  },
);

it('keeps reporting instructions tied to the confirmed steps through edits and failed saves', async () => {
  const routine = { ...destination, id: 'cr_digest', type: 'claude_routine' };
  const gate = deferredResponse();
  const reporter = '018f0000-0000-7000-8000-000000000001';
  let fail = false;
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, destinations: [routine] }),
    ),
    http.get('/v1/destinations/cr_digest', () => HttpResponse.json(routine)),
    http.get('/v1/api-keys', () =>
      HttpResponse.json({
        keys: [{ id: reporter, name: 'Digest reports', scopes: [], revokedAt: null }],
      }),
    ),
    http.put('/v1/events/subscriptions/cr_digest/reporting', async ({ request }) => {
      const { enabled } = (await request.json()) as { enabled: boolean };
      await gate.promise;
      return fail
        ? HttpResponse.json({ error: { code: 'USAGE', message: 'Try again' } }, { status: 400 })
        : HttpResponse.json({ revision: 1, enabled });
    }),
  );
  const { user } = mountAt('/settings?section=destinations&destination=cr_digest');
  await user.click(await screen.findByText('Claude workflow reporting'));
  const connection = screen.getByRole('combobox', { name: /Reporting connection/ });
  await screen.findByRole('option', { name: 'Digest reports' });
  await user.selectOptions(connection, reporter);
  const name = screen.getByLabelText('Workflow name');
  const steps = screen.getByLabelText('Steps in order, separated by commas');
  await user.type(name, 'Weekly digest');
  await user.type(steps, 'Draft');
  const save = screen.getByRole('button', { name: 'Save reporting plan' });
  const instructions = 'Instructions for your Claude routine';
  expect(screen.queryByLabelText(instructions)).toBeNull();
  try {
    await user.click(save);
    for (const control of [connection, name, steps]) expect(control).toBeDisabled();
  } finally {
    gate.resolve();
  }
  const text = (await screen.findByLabelText(instructions)) as HTMLTextAreaElement;
  expect(text.value).toContain('step_1 = Draft');
  await user.type(steps, ', Publish');
  expect(screen.queryByText(/Reporting paired/)).toBeNull();
  expect(screen.getByText(/last saved plan/)).toBeVisible();
  expect(text.value).not.toContain('Publish');
  fail = true;
  await user.click(save);
  await screen.findByText(/Could not save reporting/);
  expect(text.value).not.toContain('Publish');
  expect(steps).toHaveValue('Draft, Publish');
  fail = false;
  await user.click(save);
  await waitFor(() => expect(text.value).toContain('step_2 = Publish'));
  await user.click(screen.getByRole('button', { name: 'Disable reporting' }));
  await screen.findByText(/Reporting disabled/);
  expect(screen.queryByLabelText(instructions)).toBeNull();
});

it('creates a webhook, protects the one-time secret, and keeps it out of query caches', async () => {
  let received: unknown;
  server.use(
    http.post('/v1/destinations', async ({ request }) => {
      received = await request.json();
      return HttpResponse.json({ destination, signingSecret: 'test-only-signing-secret' });
    }),
  );
  const { user, queryClient } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'Webhook' }));
  fireEvent.change(await screen.findByLabelText('URL *'), {
    target: { value: destination.target },
  });
  expect(screen.getByText('Personal data is held back in event bodies.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Create destination' }));
  expect(await screen.findByText('test-only-signing-secret')).toBeVisible();
  expect(received).toMatchObject({ type: 'webhook', config: destination.config });
  expect(
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ),
  ).not.toContain('test-only-signing-secret');
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
  await user.click(screen.getByRole('link', { name: 'Sources' }));
  expect(await screen.findByRole('dialog', { name: 'Keep your new credential' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Stay here' }));
  await user.click(screen.getByRole('button', { name: 'I’ve saved it' }));
  await waitFor(() => expect(screen.queryByText('test-only-signing-secret')).toBeNull());
});
it('uses Outbox for self-hosted history and keeps portal links out of setup', async () => {
  const { user } = mountAt('/settings?section=destinations');
  expect(
    await screen.findByRole('link', { name: /View delivery history in Outbox/ }),
  ).toHaveAttribute('href', '/outbox');
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  expect(screen.queryByRole('button', { name: 'Open delivery portal' })).toBeNull();
});

it('shows service failure as an error rather than a missing profile', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json(
        { error: { code: 'CONNECTOR', message: 'Delivery service unavailable' } },
        { status: 503 },
      ),
    ),
  );
  mountAt('/settings?section=destinations');
  expect(await screen.findByRole('alert')).toHaveTextContent('Delivery service unavailable');
  expect(screen.queryByText(/isn’t switched on for this instance/)).toBeNull();
});
it('does not offer destination mutations to a member', async () => {
  setAuth({ role: 'member' });
  mountAt('/settings?section=destinations');
  expect(await screen.findByRole('switch', { name: 'Enabled Champions → HubSpot' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Add destination' })).toBeNull();
});

it('links to the steps that turn delivery on when the profile is off', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: false, hosted: false, destinations: [] }),
    ),
  );
  mountAt('/settings?section=destinations');
  expect(await screen.findByText('Off', { exact: true })).toBeVisible();
  // ADR 0019: a step somebody can run. The reader of this notice on a
  // self-host install *is* the operator, so it leads to the docs section with
  // the command rather than leaving them to search for it.
  expect(screen.getByRole('link', { name: /How to switch it on/ })).toHaveAttribute(
    'href',
    expect.stringContaining('ocmgr.com/docs/self-hosting/profiles'),
  );
  expect(screen.queryByText(/outpost|hookdeck/i)).toBeNull();
});
it('drops a new signing secret when the owner leaves without keeping it', async () => {
  const detail = { ...destination, id: 'webhook-1' };
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, hosted: false, destinations: [detail] }),
    ),
    http.get('/v1/destinations/webhook-1', () => HttpResponse.json(detail)),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
    http.post('/v1/destinations/webhook-1/rotate-secret', () =>
      HttpResponse.json({ signingSecret: 'left-behind' }),
    ),
  );
  const { user, router } = mountAt('/destinations?destination=webhook-1');
  await user.click(await screen.findByRole('button', { name: 'Rotate signing secret' }));
  await user.click(await screen.findByRole('button', { name: 'Rotate secret' }));
  expect(await screen.findByText('left-behind')).toBeVisible();
  void router.navigate({ to: '/destinations' });
  await user.click(await screen.findByRole('button', { name: 'Leave without keeping it' }));
  await waitFor(() => expect(router.state.location.search).not.toHaveProperty('destination'));
  expect(screen.queryByText('left-behind')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('rotates a secret once and archives a destination back to the list', async () => {
  const detail = { ...destination, id: 'webhook-1' };
  let archived = false;
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        hosted: false,
        destinations: archived ? [] : [detail],
      }),
    ),
    http.get('/v1/destinations/webhook-1', () =>
      archived
        ? HttpResponse.json({ error: { code: 'NOT_FOUND', message: 'Gone' } }, { status: 404 })
        : HttpResponse.json(detail),
    ),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
    http.post('/v1/destinations/webhook-1/rotate-secret', () =>
      HttpResponse.json({ signingSecret: 'rotated-only-secret' }),
    ),
    http.delete('/v1/destinations/webhook-1', () => {
      archived = true;
      return HttpResponse.json({ success: true });
    }),
  );
  const { user, queryClient, router } = mountAt(
    '/settings?section=destinations&destination=webhook-1',
  );
  await user.click(await screen.findByRole('button', { name: 'Rotate signing secret' }));
  await user.click(await screen.findByRole('button', { name: 'Rotate secret' }));
  expect(await screen.findByText('rotated-only-secret')).toBeVisible();
  // The rotate path is the *second* one-time secret, and the one a reader
  // meets after the destination already exists. It must stay out of the
  // caches for the same reason the created one does.
  expect(
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ),
  ).not.toContain('rotated-only-secret');
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
  await user.click(screen.getByRole('button', { name: 'I’ve saved it' }));

  await user.click(screen.getByRole('button', { name: 'Archive destination' }));
  const dialog = await screen.findByRole('dialog', { name: 'Archive this destination?' });
  await user.click(within(dialog).getByRole('button', { name: 'Archive and keep history' }));
  // Staying would leave the reader on a detail page for a destination the
  // list no longer offers, whose only content is that page's own 404.
  await waitFor(() => expect(router.state.location.search).not.toHaveProperty('destination'));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('tells a hosted customer delivery is not on yet, and never points at a docker command', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: false, hosted: true, destinations: [] }),
    ),
  );
  mountAt('/settings?section=destinations');
  expect(await screen.findByText('Off', { exact: true })).toBeVisible();
  // The operator switches it on; a hosted customer cannot run a compose
  // profile and must not be sent to the page that says how.
  expect(screen.queryByText(/docker compose/)).toBeNull();
  expect(screen.queryByRole('link', { name: /How to switch it on/ })).toBeNull();
});

it('shows a hosted customer no terminal command at all', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, hosted: true, destinations: [] }),
    ),
  );
  mountAt('/settings?section=destinations');
  await screen.findByRole('link', { name: 'Champions → HubSpot' });
  expect(screen.queryByText(/ocmgr events publish/)).toBeNull();
  expect(screen.queryByText(/docker compose/)).toBeNull();
});

it('lists event destinations and sinks together, each with its status', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        hosted: false,
        destinations: [
          { ...destination, lastAttemptStatus: 'success' },
          {
            ...destination,
            id: 'webhook-2',
            target: 'https://hooks.example.org/broken',
            recentFailures: 3,
          },
        ],
      }),
    ),
  );
  mountAt('/settings?section=destinations');
  // Named by host, with the full address beneath, and the detail page's health
  // on the card.
  const ok = (await screen.findByRole('link', { name: 'example.com' })).closest(
    'div.relative',
  ) as HTMLElement;
  expect(within(ok).getByRole('switch')).toBeChecked();
  expect(within(ok).getByText('https://example.com/events')).toBeVisible();
  expect(within(ok).getByText('Active')).toBeVisible();
  expect(within(ok).getByText('Delivering')).toBeVisible();
  const broken = screen
    .getByRole('link', { name: 'hooks.example.org' })
    .closest('div.relative') as HTMLElement;
  expect(within(broken).getByRole('switch')).toBeChecked();
  expect(within(broken).getByText('Failing')).toBeVisible();
  // Missing seven-day stats do not fall back to an unbounded failure total.
  expect(within(broken).queryByRole('img')).toBeNull();
  // The sinks from the shared fixtures sit in the same list.
  expect(await screen.findByRole('link', { name: 'Champions → HubSpot' })).toHaveAttribute(
    'href',
    expect.stringContaining('destination=sink%3Asink-1'),
  );
});

it('summarises recent events from what their payloads carry', async () => {
  server.use(
    http.get('/v1/events', () =>
      HttpResponse.json({
        eventsDeliverySince: null,
        events: [
          {
            id: 'ev-1',
            topic: 'segment.member_entered',
            payload: { segment_name: 'Champions', member_id: 'm-1' },
            occurredAt: new Date().toISOString(),
            position: '1',
            attempts: 0,
            status: 'unpublished',
            lastError: 'delivery not switched on',
          },
        ],
      }),
    ),
  );
  mountAt('/outbox?view=events');
  expect(await screen.findByText('Entered Champions')).toBeVisible();
  expect(screen.getByRole('link', { name: /Joined a segment/ })).toBeVisible();
  expect(screen.queryByText('Not sent · delivery not switched on')).toBeNull();
  // The log's status, in the words the docs use.
  expect(screen.getByText('Not sent')).toBeVisible();
});

it('keeps archived destinations apart, marked Archived, with no second archive (F-events-8)', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        hosted: false,
        destinations: [
          { ...destination, disabledAt: new Date().toISOString() },
          {
            ...destination,
            id: 'webhook-archived',
            target: 'https://old.example.net/hook',
            disabledAt: new Date().toISOString(),
            archivedAt: new Date().toISOString(),
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/settings?section=destinations');
  // Switched off reads as switched off, not "Enabled" beside an off switch.
  const off = (await screen.findByRole('link', { name: 'example.com' })).closest(
    'div.relative',
  ) as HTMLElement;
  expect(within(off).getByText('Off')).toBeVisible();
  expect(within(off).queryByText('Enabled')).toBeNull();
  const summary = screen.getByText('Archived · 1');
  const archived = screen
    .getByRole('link', { name: 'old.example.net', hidden: true })
    .closest('div.relative') as HTMLElement;
  expect(archived.closest('details')).not.toBeNull();
  await user.click(summary);
  expect(within(archived).getByText('Archived')).toBeVisible();
  await user.click(within(archived).getByRole('button', { name: 'Actions for old.example.net' }));
  expect(await screen.findByRole('menuitem', { name: 'Enable' })).toBeVisible();
  expect(screen.queryByRole('menuitem', { name: 'Archive destination' })).toBeNull();
});

it('switches personal data on from the toggle, and only for an owner', async () => {
  const { user } = mountAt('/settings?section=destinations');
  const toggle = await screen.findByRole('switch', { name: 'Include personal data in events' });
  await waitFor(() => expect(toggle).toBeEnabled());
  expect(toggle).toHaveAttribute('aria-checked', 'false');
  await user.click(toggle);
  await user.click(screen.getByRole('button', { name: 'Include personal data' }));
  await waitFor(() =>
    expect(recorded.some((r) => r.method === 'PATCH' && r.path === '/v1/settings')).toBe(true),
  );
});

it('does not let a member change the personal-data setting', async () => {
  setAuth({ role: 'member' });
  mountAt('/settings?section=destinations');
  expect(
    await screen.findByRole('switch', { name: 'Include personal data in events' }),
  ).toBeDisabled();
});

it('shows the full type picker on a hosted instance whose operator allows queue destinations', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, hosted: true, destinations: [] }),
    ),
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        webhooksOnly: false,
        types: [
          {
            type: 'webhook',
            label: 'Webhook',
            configFields: [
              { key: 'url', label: 'URL', required: true, sensitive: false, type: 'text' },
            ],
            credentialFields: [],
          },
          { type: 'rabbitmq', label: 'RabbitMQ', configFields: [], credentialFields: [] },
        ],
      }),
    ),
  );
  const { user } = mountAt('/settings?section=destinations');
  await screen.findByRole('link', { name: 'Champions → HubSpot' });
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'RabbitMQ' }));
  expect(await screen.findByRole('heading', { name: 'New RabbitMQ' })).toBeVisible();
});

it('keeps the picker to the boundary transports on a hosted instance when queue destinations are not allowed', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, hosted: true, destinations: [] }),
    ),
  );
  const { user } = mountAt('/settings?section=destinations');
  await screen.findByRole('link', { name: 'Champions → HubSpot' });
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  expect(await screen.findByRole('button', { name: 'Webhook' })).toBeEnabled();
  // RabbitMQ tunnels through the egress proxy; Hookdeck stays CLI and API only.
  expect(await screen.findByRole('button', { name: 'RabbitMQ' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Hookdeck' })).toBeNull();
  await user.click(await screen.findByRole('button', { name: 'Webhook' }));
  expect(await screen.findByLabelText('URL *')).toBeVisible();
});

function allowQueues() {
  server.use(
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        webhooksOnly: false,
        types: [
          {
            type: 'webhook',
            label: 'Webhook',
            configFields: [
              { key: 'url', label: 'URL', required: true, sensitive: false, type: 'text' },
            ],
            credentialFields: [],
          },
          {
            type: 'rabbitmq',
            label: 'RabbitMQ',
            configFields: [
              {
                key: 'server_url',
                label: 'Server',
                required: true,
                sensitive: false,
                type: 'text',
              },
            ],
            credentialFields: [
              { key: 'password', label: 'Password', required: true, sensitive: true, type: 'text' },
            ],
          },
        ],
      }),
    ),
  );
}

it.each(['Cancel', 'Escape'])(
  'protects a pending list rotation after dismissing with %s',
  async (dismiss) => {
    let finish = () => {};
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    server.use(
      http.get('/v1/destinations', () =>
        HttpResponse.json({ configured: true, hosted: false, destinations: [destination] }),
      ),
      http.post('/v1/destinations/webhook-1/rotate-secret', async () => {
        await response;
        return HttpResponse.json({ signingSecret: 'row-rotated-secret' });
      }),
    );
    try {
      const { user, router } = mountAt('/settings?section=destinations');
      await user.click(await screen.findByRole('button', { name: /Actions for example.com/ }));
      await user.click(screen.getByRole('menuitem', { name: 'Rotate signing secret' }));
      await user.click(screen.getByRole('button', { name: 'Rotate secret' }));
      if (dismiss === 'Cancel') await user.click(screen.getByRole('button', { name: 'Cancel' }));
      else await user.keyboard('{Escape}');
      await user.click(screen.getByRole('link', { name: 'Sources' }));
      const waiting = await screen.findByRole('dialog', { name: 'Please wait' });
      expect(within(waiting).queryByRole('button', { name: 'Discard changes' })).toBeNull();
      expect(router.state.location.pathname).toBe('/destinations');
      await user.click(within(waiting).getByRole('button', { name: 'Stay here' }));
      finish();
      expect(await screen.findByText('row-rotated-secret')).toBeVisible();
      await user.click(screen.getByRole('link', { name: 'Sources' }));
      expect(await screen.findByRole('dialog', { name: 'Keep your new credential' })).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'Stay here' }));
      expect(screen.getByText('row-rotated-secret')).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'I’ve saved it' }));
      await user.click(screen.getByRole('link', { name: 'Sources' }));
      await waitFor(() => expect(router.state.location.pathname).toBe('/sources'));
    } finally {
      finish();
    }
  },
);

it('blocks every event type until a newly created webhook secret is saved', async () => {
  allowQueues();
  server.use(
    http.post('/v1/destinations', () =>
      HttpResponse.json({ destination, signingSecret: 'keep-webhook-secret' }),
    ),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'Webhook' }));
  fireEvent.change(await screen.findByLabelText('URL *'), {
    target: { value: destination.target },
  });
  await user.click(screen.getByRole('button', { name: 'Create destination' }));
  expect(await screen.findByText('keep-webhook-secret')).toBeVisible();
  vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue(undefined as unknown as Clipboard);
  await user.click(screen.getByRole('button', { name: 'Copy secret' }));
  expect(await screen.findByText('Could not copy. Select the text and copy it.')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Add destination' }));
  expect(screen.getByRole('button', { name: 'Add destination' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'RabbitMQ' })).toBeNull();
  expect(screen.getByText('keep-webhook-secret')).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'New RabbitMQ' })).toBeNull();
  await user.keyboard('{Escape}');
  await user.click(screen.getByRole('button', { name: 'I’ve saved it' }));
  await user.click(screen.getByRole('button', { name: 'Add destination' }));
  expect(await screen.findByRole('button', { name: 'RabbitMQ' })).toBeEnabled();
});

it('requires discarding a draft before changing type and sends only the new type fields', async () => {
  allowQueues();
  let received: unknown;
  server.use(
    http.post('/v1/destinations', async ({ request }) => {
      received = await request.json();
      return HttpResponse.json({ destination, signingSecret: 'new-webhook-secret' });
    }),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'RabbitMQ' }));
  fireEvent.change(await screen.findByLabelText('Server *'), {
    target: { value: 'amqp://example.com' },
  });
  fireEvent.change(screen.getByLabelText('Password * · write-only'), {
    target: { value: 'draft-only-password' },
  });
  await user.click(screen.getByRole('button', { name: 'Webhook' }));
  const blocked = await screen.findByRole('dialog', { name: 'Unsaved changes' });
  await user.click(within(blocked).getByRole('button', { name: 'Stay here' }));
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  const discard = await screen.findByRole('dialog', { name: 'Discard changes?' });
  await user.click(within(discard).getByRole('button', { name: 'Cancel' }));
  expect(screen.getByLabelText('Password * · write-only')).toHaveValue('draft-only-password');
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Discard changes' }));
  await user.click(screen.getByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'Webhook' }));
  fireEvent.change(await screen.findByLabelText('URL *'), {
    target: { value: destination.target },
  });
  await user.click(screen.getByRole('button', { name: 'Create destination' }));
  await screen.findByText('new-webhook-secret');
  expect(received).toEqual({
    type: 'webhook',
    config: { url: destination.target },
    topics: ['member.created', 'activity.created'],
  });
});

it('keeps private destination write failures off the page and out of the mutation cache', async () => {
  allowQueues();
  server.use(
    http.post('/v1/destinations', () =>
      HttpResponse.json(
        {
          error: { code: 'CONNECTOR', message: 'synthetic-provider-detail' },
        },
        { status: 500 },
      ),
    ),
  );
  const { user, queryClient } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'RabbitMQ' }));
  fireEvent.change(await screen.findByLabelText('Server *'), {
    target: { value: 'amqps://queue.example' },
  });
  fireEvent.change(screen.getByLabelText('Password * · write-only'), {
    target: { value: 'synthetic-provider-detail' },
  });
  await user.click(screen.getByRole('button', { name: 'Create destination' }));
  expect(
    await screen.findByText(
      'Could not save the destination. Check the settings and credentials and retry.',
    ),
  ).toBeVisible();
  expect(screen.queryByText('synthetic-provider-detail')).toBeNull();
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
});

it('keeps a saving editor mounted when another destination type or section is chosen', async () => {
  allowQueues();
  let finish = () => {};
  const response = new Promise<void>((resolve) => {
    finish = resolve;
  });
  server.use(
    http.post('/v1/destinations', async () => {
      await response;
      return HttpResponse.json({ destination, signingSecret: 'pending-created-secret' });
    }),
  );
  try {
    const { user } = mountAt('/settings?section=destinations');
    await user.click(await screen.findByRole('button', { name: 'Add destination' }));
    await user.click(await screen.findByRole('button', { name: 'Webhook' }));
    fireEvent.change(await screen.findByLabelText('URL *'), {
      target: { value: destination.target },
    });
    await user.click(screen.getByRole('button', { name: 'Create destination' }));
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'RabbitMQ' }));
    const blocked = await screen.findByRole('dialog', { name: 'Please wait' });
    await user.click(within(blocked).getByRole('button', { name: 'Stay here' }));
    await user.click(screen.getByRole('link', { name: 'Sources' }));
    expect(await screen.findByRole('dialog', { name: 'Please wait' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Stay here' }));
    finish();
    expect(await screen.findByText('pending-created-secret')).toBeVisible();
  } finally {
    finish();
  }
});

it.each([false, true])(
  'keeps setup advice in a tooltip when delivery is off (hosted: %s)',
  async (hosted) => {
    server.use(
      http.get('/v1/destinations', () =>
        HttpResponse.json({ configured: false, hosted, destinations: [] }),
      ),
    );
    const { user } = mountAt('/settings?section=destinations');
    expect(await screen.findByText('Off', { exact: true })).toBeVisible();
    expect(screen.queryByText(/Earlier events remain/)).toBeNull();
    if (!hosted) {
      await user.hover(screen.getByRole('link', { name: /How to switch it on/ }));
      expect(
        await screen.findByText(
          'Delivery needs the events profile on this instance. Every event is still recorded.',
        ),
      ).toBeVisible();
    } else expect(screen.getByRole('button', { name: 'Switch on delivery' })).toBeDisabled();
  },
);

it('omits publication status from recent events, keeping attempt failures separate', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        hosted: false,
        destinations: [{ ...destination, lastAttemptStatus: 'failed' }],
      }),
    ),
    http.get('/v1/events', () =>
      HttpResponse.json({
        eventsDeliverySince: null,
        events: [
          {
            id: 'published-event',
            topic: 'member.created',
            payload: {},
            occurredAt: new Date().toISOString(),
            position: '1',
            attempts: 1,
            status: 'published',
          },
        ],
      }),
    ),
  );
  mountAt('/settings?section=destinations');
  expect(
    await screen.findByRole('link', { name: /View delivery history in Outbox/ }),
  ).toBeVisible();
  expect(screen.queryByText('Published')).toBeNull();
  expect(screen.queryByText('Sent')).toBeNull();
});

it('keeps rotation unavailable during creation and protects the next rotation secret', async () => {
  allowQueues();
  let finish = () => {};
  const response = new Promise<void>((resolve) => {
    finish = resolve;
  });
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, hosted: false, destinations: [destination] }),
    ),
    http.post('/v1/destinations', async () => {
      await response;
      return HttpResponse.json({ destination: { ...destination, type: 'rabbitmq' } });
    }),
    http.post('/v1/destinations/webhook-1/rotate-secret', () =>
      HttpResponse.json({ signingSecret: 'keep-concurrent-secret' }),
    ),
  );
  try {
    const { user } = mountAt('/settings?section=destinations');
    await user.click(await screen.findByRole('button', { name: 'Add destination' }));
    await user.click(await screen.findByRole('button', { name: 'RabbitMQ' }));
    fireEvent.change(await screen.findByLabelText('Server *'), {
      target: { value: 'amqp://example.com' },
    });
    fireEvent.change(screen.getByLabelText('Password * · write-only'), {
      target: { value: 'draft-password' },
    });
    await user.click(screen.getByRole('button', { name: 'Create destination' }));
    expect(screen.queryByRole('button', { name: 'Actions for example.com' })).toBeNull();
    finish();
    await user.click(await screen.findByRole('button', { name: 'Actions for example.com' }));
    await user.click(screen.getByRole('menuitem', { name: 'Rotate signing secret' }));
    await user.click(screen.getByRole('button', { name: 'Rotate secret' }));
    expect(await screen.findByText('keep-concurrent-secret')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'New RabbitMQ' })).toBeNull();
    expect(screen.getByText('keep-concurrent-secret')).toBeVisible();
  } finally {
    finish();
  }
});

// Queue counts belong to owners; the status strip reports publication state.
it('keeps waiting counts private for non-owners', async () => {
  setAuth({ role: 'member' });
  server.use(
    http.get('/v1/ops', () => {
      throw new Error('Member must not read ops');
    }),
  );
  mountAt('/settings?section=destinations');
  expect(await screen.findByText('Events waiting')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Replay waiting events' })).toBeNull();
  await waitFor(() => expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3));
});
it('shows delivery off and links to infrastructure setup without a notice paragraph', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: false, hosted: false, destinations: [] }),
    ),
  );
  mountAt('/settings?section=destinations');
  expect(await screen.findByRole('link', { name: /How to switch it on/ })).toBeVisible();
  expect(screen.getByText('Off', { exact: true })).toBeVisible();
  expect(screen.queryByText(/unpublished historical events/)).toBeNull();
});
it('shows a backlog read error without claiming the queue is empty', async () => {
  server.use(
    http.get('/v1/ops', () =>
      HttpResponse.json({ error: { code: 'DATABASE', message: 'Unavailable' } }, { status: 503 }),
    ),
  );
  mountAt('/settings?section=destinations');
  expect(await screen.findByText(/Couldn't read delivery status/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Replay waiting events' })).toBeNull();
});

it('points at the Fire URL when the routine URL is wrong, before and after saving (F-events-11)', async () => {
  server.use(
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        webhooksOnly: true,
        types: [
          {
            type: 'claude_routine',
            label: 'Claude routine',
            configFields: [
              { key: 'url', label: 'Fire URL', required: true, sensitive: false, type: 'text' },
            ],
            credentialFields: [
              { key: 'token', label: 'Token', required: true, sensitive: true, type: 'text' },
            ],
          },
        ],
      }),
    ),
    http.get('/v1/events/subscriptions/triggers', () =>
      HttpResponse.json({ events: [{ name: 'member.created', inputSchema: { properties: {} } }] }),
    ),
    http.post('/v1/destinations/volume', () =>
      HttpResponse.json({ eventsLast7Days: 1, highVolume: false }),
    ),
    http.post('/v1/destinations', () =>
      HttpResponse.json(
        {
          error: {
            code: 'USAGE',
            message: 'The routine token is missing or malformed.',
            hint: 'Paste the API trigger token Claude showed when you added the trigger, not a Claude API key.',
          },
        },
        { status: 400 },
      ),
    ),
  );
  const { user } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'Claude routine' }));
  const url = await screen.findByLabelText('Fire URL *');
  fireEvent.change(url, { target: { value: 'https://example.com/hook' } });
  expect(await screen.findByText(/Paste the Fire URL from Claude/)).toBeVisible();
  expect(url).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByRole('button', { name: 'Create routine' })).toBeDisabled();
  fireEvent.change(url, {
    target: { value: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire' },
  });
  expect(screen.queryByText(/Paste the Fire URL from Claude/)).toBeNull();
  fireEvent.change(screen.getByLabelText('Token * · write-only'), { target: { value: 'x' } });
  await user.click(screen.getByRole('button', { name: 'Create routine' }));
  // The server's hint says what to do, not only that something was invalid.
  expect(await screen.findByText(/not a Claude API key/)).toBeVisible();
});

it('sets up a Claude routine with filters, volume advice and write-only credentials', async () => {
  let received: unknown;
  server.use(
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        webhooksOnly: true,
        types: [
          {
            type: 'claude_routine',
            label: 'Claude routine',
            configFields: [
              { key: 'url', label: 'Fire URL', required: true, sensitive: false, type: 'text' },
              {
                key: 'instructions',
                label: 'Instructions',
                required: false,
                sensitive: false,
                type: 'text',
              },
            ],
            credentialFields: [
              { key: 'token', label: 'Token', required: true, sensitive: true, type: 'text' },
            ],
          },
        ],
      }),
    ),
    http.get('/v1/events/subscriptions/triggers', () =>
      HttpResponse.json({
        events: [
          { name: 'member.created', inputSchema: { properties: { source: { type: 'string' } } } },
        ],
      }),
    ),
    http.post('/v1/destinations/volume', () =>
      HttpResponse.json({ eventsLast7Days: 1200, highVolume: true }),
    ),
    http.post('/v1/destinations', async ({ request }) => {
      received = await request.json();
      return HttpResponse.json({ destination: { ...destination, type: 'claude_routine' } });
    }),
  );
  const { user, queryClient } = mountAt('/settings?section=destinations');
  await user.click(await screen.findByRole('button', { name: 'Add destination' }));
  await user.click(await screen.findByRole('button', { name: 'Claude routine' }));
  fireEvent.change(await screen.findByLabelText('Fire URL *'), {
    target: { value: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire' },
  });
  const tokenInput = screen.getByLabelText('Token * · write-only');
  expect(tokenInput).toHaveAttribute('type', 'password');
  fireEvent.change(tokenInput, { target: { value: 'TEST-ROUTINE-TOKEN' } });
  fireEvent.change(screen.getByLabelText('Instructions'), {
    target: { value: 'Write a briefing' },
  });
  expect(screen.getByLabelText('Instructions')).toHaveAttribute('maxlength', '4000');
  // A new routine starts on demand only; choose a topic first.
  expect(
    screen.getByLabelText('Only when a teammate sends someone (no automatic events)'),
  ).toBeChecked();
  await user.click(await screen.findByRole('checkbox', { name: /^member\.created/ }));
  fireEvent.change(await screen.findByLabelText('member.created source'), {
    target: { value: 'github' },
  });
  expect(await screen.findByText('High volume')).toBeVisible();
  expect(screen.getByText('1,200 matching events in the last 7 days')).toBeVisible();
  for (const label of [
    'Fire URL *',
    'Token * · write-only',
    'Instructions',
    'member.created source',
  ]) {
    // The colour-token guard verifies bg-ground resolves in both schemes.
    expect(screen.getByLabelText(label)).toHaveClass('bg-ground');
  }
  await user.click(screen.getByRole('button', { name: 'Create routine' }));
  await waitFor(() =>
    expect(received).toMatchObject({
      type: 'claude_routine',
      credentials: { token: 'TEST-ROUTINE-TOKEN' },
      config: { instructions: 'Write a briefing' },
      filters: { 'member.created': { source: 'github' } },
    }),
  );
  expect(
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ),
  ).not.toContain('TEST-ROUTINE-TOKEN');
  await waitFor(() => expect(screen.queryByLabelText('Token * · write-only')).toBeNull());
});

it('saves a local automation with its expected config and no event triggers', async () => {
  const existing = {
    ...destination,
    id: 'cr_edit',
    type: 'n8n',
    topics: [],
    config: { workflow: 'Hello' },
  };
  let received: unknown;
  server.use(
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        types: [
          {
            type: 'n8n',
            label: 'n8n',
            credentialFields: [],
            configFields: [
              {
                key: 'workflow',
                label: 'Workflow',
                type: 'text',
                required: true,
                sensitive: false,
              },
            ],
          },
        ],
      }),
    ),
    http.get('/v1/events/subscriptions/triggers', () => HttpResponse.json({ events: [] })),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
    http.get('/v1/destinations/cr_edit', () => HttpResponse.json(existing)),
    http.patch('/v1/destinations/cr_edit', async ({ request }) => {
      received = await request.json();
      return HttpResponse.json({ destination: existing });
    }),
  );
  const { user } = mountAt('/settings?section=destinations&destination=cr_edit');
  await user.click(await screen.findByRole('button', { name: 'Edit' }));
  await user.type(await screen.findByDisplayValue('Hello'), ' again');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(received).toEqual({
      config: { workflow: 'Hello again' },
      expected: { config: { workflow: 'Hello' } },
    }),
  );
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull());
});

async function editAutomation() {
  const initial = {
    ...destination,
    id: 'cr_edit',
    type: 'n8n',
    config: { workflow: 'Welcome' },
    filters: { 'member.created': { source: 'github' } },
  };
  let current = initial;
  const writes: unknown[] = [];
  server.use(
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        types: [
          {
            type: 'n8n',
            label: 'n8n',
            credentialFields: [],
            configFields: [
              {
                key: 'workflow',
                label: 'Workflow',
                type: 'text',
                required: true,
                sensitive: false,
              },
            ],
          },
        ],
      }),
    ),
    http.get('/v1/events/subscriptions/triggers', () =>
      HttpResponse.json({
        events: [
          { name: 'member.created', inputSchema: { properties: { source: { type: 'string' } } } },
        ],
      }),
    ),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
    http.post('/v1/destinations/volume', () =>
      HttpResponse.json({ eventsLast7Days: 6, highVolume: false }),
    ),
    http.get('/v1/destinations/cr_edit', () => HttpResponse.json(current)),
    http.patch('/v1/destinations/cr_edit', async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json(current);
    }),
  );
  const { user, queryClient } = mountAt('/settings?section=destinations&destination=cr_edit');
  await user.click(await screen.findByRole('button', { name: 'Edit' }));
  const title = await screen.findByDisplayValue('Welcome');
  const source = await screen.findByLabelText('member.created source');
  return {
    user,
    title,
    source,
    writes,
    save: () => user.click(screen.getByRole('button', { name: 'Save changes' })),
    refresh: async (changes: Partial<typeof initial>) => {
      current = { ...initial, ...changes };
      await act(() => queryClient.refetchQueries({ queryKey: ['destination', initial.id] }));
    },
  };
}

it('sends only the edited workflow name when a refresh changes triggers', async () => {
  const { title, refresh, save, writes } = await editAutomation();
  fireEvent.change(title, { target: { value: 'Follow up' } });
  await refresh({
    topics: ['member.created', 'activity.created'],
    filters: { 'member.created': { source: 'slack' } },
  });
  await save();
  await waitFor(() =>
    expect(writes).toEqual([
      { config: { workflow: 'Follow up' }, expected: { config: { workflow: 'Welcome' } } },
    ]),
  );
});

it('sends an explicit empty topic list when the last trigger is removed', async () => {
  const { user, save, writes } = await editAutomation();
  await user.click(screen.getByRole('checkbox', { name: /member.created/ }));
  await save();
  await waitFor(() =>
    expect(writes).toEqual([{ config: {}, topics: [], expected: { topics: ['member.created'] } }]),
  );
});

it('keeps a refreshed workflow name when clearing a trigger filter', async () => {
  const { source, refresh, save, writes } = await editAutomation();
  fireEvent.change(source, { target: { value: '' } });
  await refresh({ config: { workflow: 'Follow up' } });
  await save();
  await waitFor(() =>
    expect(writes).toEqual([
      {
        config: {},
        filters: { 'member.created': {} },
        expected: { filters: { 'member.created': { source: 'github' } } },
      },
    ]),
  );
});

it('does not overwrite a concurrent edit to the same destination field', async () => {
  const { title, refresh, save, writes } = await editAutomation();
  fireEvent.change(title, { target: { value: 'Local name' } });
  await refresh({ config: { workflow: 'Other name' } });
  await save();
  expect(await screen.findByText(/This destination changed/)).toBeVisible();
  expect(title).toHaveValue('Local name');
  expect(writes).toEqual([]);
});

it('closes without prompting after restoring the workflow, source and selected topics', async () => {
  const { user, title, source } = await editAutomation();
  for (const [input, original] of [
    [title, 'Welcome'],
    [source, 'github'],
  ] as const) {
    fireEvent.change(input, { target: { value: 'other' } });
    fireEvent.change(input, { target: { value: original } });
  }
  const topic = screen.getByRole('checkbox', { name: /activity.created/ });
  await user.click(topic);
  await user.click(topic);
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByText('Discard changes?')).toBeNull();
  expect(title).not.toBeInTheDocument();
});

it('guards local routine instructions and keeps the stored token when a typed token is cleared', async () => {
  let received: unknown;
  server.use(
    http.get('/v1/destinations/types', () =>
      HttpResponse.json({
        webhooksOnly: true,
        types: [
          {
            type: 'claude_routine',
            label: 'Claude routine',
            configFields: [
              { key: 'url', label: 'Fire URL', required: true, sensitive: false, type: 'text' },
              {
                key: 'instructions',
                label: 'Instructions',
                required: false,
                sensitive: false,
                type: 'text',
              },
            ],
            credentialFields: [
              { key: 'token', label: 'Token', required: true, sensitive: true, type: 'text' },
            ],
          },
        ],
      }),
    ),
    http.get('/v1/events/subscriptions/triggers', () =>
      HttpResponse.json({
        events: [
          { name: 'member.created', inputSchema: { properties: { source: { type: 'string' } } } },
        ],
      }),
    ),
    http.post('/v1/destinations/volume', () =>
      HttpResponse.json({ eventsLast7Days: 1200, highVolume: true }),
    ),
    http.patch('/v1/destinations/cr_edit', async ({ request }) => {
      received = await request.json();
      return HttpResponse.json({ destination: { ...destination, type: 'claude_routine' } });
    }),
  );
  server.use(
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
    http.get('/v1/destinations/cr_edit', () =>
      HttpResponse.json({
        ...destination,
        id: 'cr_edit',
        type: 'claude_routine',
        config: {
          url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire',
          instructions: 'Old instructions',
        },
      }),
    ),
  );
  const { user } = mountAt('/settings?section=destinations&destination=cr_edit');
  await user.click(await screen.findByRole('button', { name: 'Edit' }));
  const tokenInput = await screen.findByLabelText('Token · write-only');
  await user.type(tokenInput, 'temporary-token');
  await user.clear(tokenInput);
  await user.clear(screen.getByLabelText('Instructions'));
  await user.type(screen.getByLabelText('Instructions'), 'Prepare a briefing');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(received).toBeDefined());
  expect(received).toEqual({
    config: { instructions: 'Prepare a briefing' },
    expected: {
      config: {
        url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire',
        instructions: 'Old instructions',
      },
    },
  });
  expect(received).not.toHaveProperty('credentials');
  await waitFor(() => expect(screen.queryByLabelText('Token · write-only')).toBeNull());
});

function routineReceipt(destinationId: string, eventId: string, status: string) {
  const at = new Date().toISOString();
  return {
    id: `rd_${eventId}`,
    channel: 'routine',
    destinationId,
    eventId,
    transportId: eventId,
    topic: null,
    status,
    attempts: 1,
    createdAt: at,
    updatedAt: at,
  };
}

it('sends a routine test and opens the Claude session from its filtered receipt', async () => {
  const routine = { ...destination, id: 'cr_test', type: 'claude_routine' };
  const send = vi.fn(() => HttpResponse.json({ eventId: 'test-id' }));
  const read = vi.fn(() =>
    HttpResponse.json({
      deliveries: [
        {
          ...routineReceipt(routine.id, 'test-id', 'received'),
          sessionUrl: 'https://claude.ai/code/session_TEST',
        },
      ],
    }),
  );
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, destinations: [routine] }),
    ),
    http.get('/v1/destinations/cr_test', () => HttpResponse.json(routine)),
    http.post('/v1/destinations/cr_test/test', send),
    http.get('/v1/events/outbox', read),
  );
  const { user } = mountAt('/settings?section=destinations&destination=cr_test');
  await user.click(await screen.findByRole('button', { name: 'Send test' }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('button', { name: 'Rotate signing secret' })).toBeNull();
  expect(screen.queryByRole('table', { name: 'Delivery attempts' })).toBeNull();
  expect(read).not.toHaveBeenCalled();
  const link = screen.getByRole('link', { name: /View in Outbox/ });
  expect(link).toHaveAttribute('href', '/outbox?destination=cr_test');
  await user.click(link);
  await user.click(await screen.findByRole('row', { name: /Direct send/ }));
  expect(screen.queryByText(/Attempt log/)).toBeNull();
  expect(screen.getByRole('link', { name: /Open this session in Claude/ })).toHaveAttribute(
    'href',
    'https://claude.ai/code/session_TEST',
  );
  expect(screen.getByLabelText('Destination')).toHaveValue('cr_test');
});

it.each([
  ['member', { memberId: 'mem-1' }, 'View member', '/members/mem-1'],
  ['organisation', { organisationId: 'org-1' }, 'View organization', '/organisations/org-1'],
] as const)(
  'links a hand-sent %s from the receipt, without retry',
  async (kind, subject, label, href) => {
    const routine = { ...destination, id: 'cr_hand', type: 'claude_routine' };
    const receipt = routineReceipt(routine.id, `${kind}_event`, 'failed');
    server.use(
      http.get('/v1/destinations', () =>
        HttpResponse.json({ configured: false, destinations: [routine] }),
      ),
      http.get('/v1/events/outbox', () => HttpResponse.json({ deliveries: [receipt] })),
      http.get('/v1/events/attempts', () =>
        HttpResponse.json({
          attempts: [
            { ...receipt, ...subject, manual: true, deliveryStatus: 'failed', code: 'http_401' },
          ],
        }),
      ),
    );
    const { user } = mountAt('/outbox?view=attempts&destination=cr_hand');
    await user.click(await screen.findByRole('row', { name: /Direct send.*Claude/ }));
    await user.click(screen.getByText(/Delivery attempts/));
    expect(await screen.findByRole('link', { name: label })).toHaveAttribute('href', href);
    expect(screen.getByText(/Sent by hand/)).toBeVisible();
    expect(screen.queryByText('Retry delivery')).toBeNull();
  },
);

it.each(['About sending a test', 'About Token', 'About member.created', 'About routine volume'])(
  'opens and dismisses %s by touch without activating a destination action',
  async (label) => {
    server.use(
      http.get('/v1/destinations/cr_help', () =>
        HttpResponse.json({ ...destination, id: 'cr_help', type: 'claude_routine' }),
      ),
      http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
      http.get('/v1/destinations/types', () =>
        HttpResponse.json({
          webhooksOnly: true,
          types: [
            {
              type: 'claude_routine',
              label: 'Claude routine',
              configFields: [],
              credentialFields: [
                { key: 'token', label: 'Token', required: true, sensitive: true, type: 'text' },
              ],
            },
          ],
        }),
      ),
      http.get('/v1/events/subscriptions/triggers', () => HttpResponse.json({ events: [] })),
      http.post('/v1/destinations/volume', () =>
        HttpResponse.json({ eventsLast7Days: 0, highVolume: false }),
      ),
    );
    const { user } = mountAt('/settings?section=destinations&destination=cr_help');
    if (label !== 'About sending a test') {
      await user.click(await screen.findByRole('button', { name: 'Edit' }));
    }
    const trigger = await screen.findByText(label);
    const explanation = { name: label };
    const tap = (node: HTMLElement) => {
      const event = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'pointerType', { value: 'touch' });
      fireEvent(node, event);
      if (!event.defaultPrevented) {
        act(() => node.focus());
        fireEvent.click(node);
      }
    };

    expect(screen.queryByRole('dialog', explanation)).toBeNull();
    tap(trigger);
    const tip = screen.getByRole('dialog', explanation);
    expect(tip).toBeVisible();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveAttribute('tabindex', '0');
    expect(trigger).toHaveClass('tip-trigger');
    expect(trigger).toHaveTextContent(label);
    const guide = within(tip).getByRole('link', { name: /Setup guide/ });
    expect(guide).toHaveAttribute('href', 'https://ocmgr.com/docs/events/claude-routine');
    expect(guide).toHaveAttribute('target', '_blank');
    // Touching the link is inside the explanation, not an outside dismissal.
    tap(guide);
    expect(tip).toBeVisible();
    tap(trigger);
    expect(screen.queryByRole('dialog', explanation)).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    tap(trigger);
    expect(screen.getByRole('dialog', explanation)).toBeVisible();
    tap(document.body);
    expect(screen.queryByRole('dialog', explanation)).toBeNull();
    expect(recorded.some((r) => r.method === 'POST' && r.path.endsWith('/test'))).toBe(false);
    if (label !== 'About sending a test') {
      expect(screen.getByRole('checkbox', { name: /member.created/ })).toBeChecked();
    }
  },
);

it.each(['hover', 'focus'])(
  'explains routine tests on %s with the shared docs tooltip',
  async (method) => {
    server.use(
      http.get('/v1/destinations/cr_help', () =>
        HttpResponse.json({ ...destination, id: 'cr_help', type: 'claude_routine' }),
      ),
      http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
    );
    const { user } = mountAt('/settings?section=destinations&destination=cr_help');
    const trigger = await screen.findByText('About sending a test');
    const explanation = { name: 'About sending a test' };
    expect(screen.queryByRole('dialog', explanation)).toBeNull();
    // Model keyboard focus explicitly, as in tooltip.test.tsx: jsdom retains
    // pointer modality across programmatic focus.
    const matches = trigger.matches.bind(trigger);
    const focusVisible = vi
      .spyOn(trigger, 'matches')
      .mockImplementation((selector) => selector === ':focus-visible' || matches(selector));
    try {
      if (method === 'hover') await user.hover(trigger);
      else act(() => trigger.focus());
      const tip = await screen.findByRole('dialog', explanation);
      expect(tip).toHaveClass('bg-solid', 'text-solid-ink');
      expect(tip.parentElement).toBe(document.body);
      expect(tip).toHaveTextContent(
        'Starts one labelled test run against your Claude plan. A successful delivery means the run started; open it to check the result.',
      );
      expect(trigger).toHaveAttribute('aria-describedby', tip.id);
      const guide = within(tip).getByRole('link', { name: /Setup guide/ });
      expect(guide).toHaveAttribute('href', 'https://ocmgr.com/docs/events/claude-routine');
      expect(guide).toHaveAttribute('target', '_blank');
      await user.hover(tip);
      expect(tip).toBeVisible();
      act(() => trigger.focus());
      await user.tab();
      expect(guide).toHaveFocus();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', explanation)).toBeNull();
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
    } finally {
      focusVisible.mockRestore();
    }
  },
);

it('prevents tests on a disabled routine destination', async () => {
  server.use(
    http.get('/v1/destinations/cr_disabled', () =>
      HttpResponse.json({
        ...destination,
        id: 'cr_disabled',
        type: 'claude_routine',
        disabledAt: '2026-10-20T00:00:00Z',
      }),
    ),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
  );
  mountAt('/settings?section=destinations&destination=cr_disabled');
  expect(await screen.findByRole('button', { name: 'Send test' })).toBeDisabled();
});

it('shows routine history without Outpost, safe failure advice and retries only failed rows', async () => {
  const routine = { ...destination, id: 'cr_direct', type: 'claude_routine' };
  const failed = {
    ...routineReceipt(routine.id, 'failed-event', 'failed'),
    subject: 'Failed send',
  };
  const pending = {
    ...routineReceipt(routine.id, 'pending-event', 'waiting'),
    subject: 'Pending send',
    nextAttemptAt: '2026-10-20T12:00:00Z',
  };
  const read = vi.fn(() =>
    HttpResponse.json({
      attempts: [
        {
          ...failed,
          code: 'http_401',
          reason: 'Token rejected or revoked. Replace the token, then retry this failed delivery.',
        },
      ],
    }),
  );
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: false, destinations: [routine] }),
    ),
    http.get('/v1/events/outbox', () => HttpResponse.json({ deliveries: [failed, pending] })),
    http.get('/v1/events/attempts', read),
  );
  const { user } = mountAt('/outbox?view=attempts&destination=cr_direct');
  await user.click(await screen.findByRole('row', { name: /Failed send.*Claude/ }));
  expect(read).not.toHaveBeenCalled();
  await user.click(screen.getByText(/Delivery attempts/));
  expect(await screen.findByText(/Token rejected or revoked/)).toBeVisible();
  expect(screen.getByText('Retry delivery')).toBeVisible();
  await user.click(screen.getByRole('row', { name: /Pending send/ }));
  expect(screen.getByText('Next attempt')).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});

it('offers no retry from a disabled routine’s receipt', async () => {
  const routine = {
    ...destination,
    id: 'cr_off',
    type: 'claude_routine',
    disabledAt: '2026-10-19T12:00:00Z',
  };
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: false, destinations: [routine] }),
    ),
    http.get('/v1/events/outbox', () =>
      HttpResponse.json({ deliveries: [routineReceipt(routine.id, 'off-event', 'failed')] }),
    ),
  );
  const { user } = mountAt('/outbox?view=attempts&destination=cr_off');
  await user.click(await screen.findByRole('row', { name: /Direct send.*Claude/ }));
  expect(screen.getByText('Delivery receipt')).toBeVisible();
  expect(screen.queryByText('Retry delivery')).toBeNull();
});

// A failed history read must not turn a previously failing destination into an unused one.
it.each([false, true])('shows attempt-history read failures (detail=%s)', async (detail) => {
  const failure = () =>
    HttpResponse.json(
      { error: { code: 'CONNECTOR', message: 'Event delivery service unavailable' } },
      { status: 503 },
    );
  server.use(
    http.get(
      '/v1/destinations',
      detail
        ? () =>
            HttpResponse.json({
              configured: true,
              hosted: false,
              destinations: [{ ...destination, lastAttemptStatus: 'failed', recentFailures: 1 }],
            })
        : failure,
    ),
    http.get('/v1/destinations/webhook-1', failure),
    http.get('/v1/events/outbox', failure),
  );
  mountAt(
    detail ? '/outbox?view=attempts&destination=webhook-1' : '/settings?section=destinations',
  );
  for (const error of await screen.findAllByText(
    detail ? /Couldn’t load deliveries/ : 'Event delivery service unavailable',
  ))
    expect(error).toBeVisible();
  expect(screen.queryByText('Awaiting events')).toBeNull();
  expect(screen.queryByText(/No deliveries in this view/)).toBeNull();
});

it.each(['deliver', 'skip'] as const)(
  'asks about held events and submits the %s choice',
  async (held) => {
    const off = {
      ...destination,
      disabledAt: new Date().toISOString(),
      held: { count: 12, oldestAt: new Date(Date.now() - 600_000).toISOString(), keepHours: 72 },
    };
    let body: unknown;
    server.use(
      http.get('/v1/destinations', () =>
        HttpResponse.json({ configured: true, hosted: false, destinations: [off] }),
      ),
      http.get('/v1/destinations/webhook-1', () => HttpResponse.json(off)),
      http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
      http.post('/v1/destinations/webhook-1/enable', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(destination);
      }),
    );
    const { user } = mountAt('/settings?section=destinations&destination=webhook-1');
    await user.click(await screen.findByRole('button', { name: 'Enable' }));
    expect(body).toBeUndefined();
    const dialog = await screen.findByRole('dialog', { name: 'Deliver held events?' });
    expect(within(dialog).getByText(/Up to 12 events were held/)).toBeVisible();
    expect(within(dialog).getByText(/Events older than 72 hours won't be kept/)).toBeVisible();
    await user.click(
      within(dialog).getByRole('button', {
        name: held === 'deliver' ? 'Deliver held events' : 'Skip held events',
      }),
    );
    await waitFor(() => expect(body).toEqual({ held }));
  },
);

it('counts agent subscriptions as destinations on the standalone page', async () => {
  server.use(
    http.get('/v1/sinks', () => HttpResponse.json({ sinks: [] })),
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [
          {
            id: `sub_${'a'.repeat(64)}`,
            workspaceId: 'ws-1',
            principal: 'user:u-1',
            grantId: 'workspace-grant',
            clientId: 'oauth:https://claude.ai/mcp-client.json',
            mine: true,
            active: true,
            eventName: 'member.created',
            triggerLabel: 'A person appeared in the community for the first time.',
            arguments: {},
            purpose: 'Draft a welcome note',
            expiresAt: '2026-11-27T10:00:00Z',
            createdAt: '2026-10-27T10:00:00Z',
            lastDeliveryAt: null,
            eventsLast7Days: 0,
            highVolume: false,
            recommended: true,
          },
        ],
        failedDeliveries: [],
      }),
    ),
  );
  mountAt('/destinations');
  expect(await screen.findByRole('heading', { name: 'Connected · 1' })).toBeVisible();
  expect(screen.queryByText('No destinations yet.')).toBeNull();
  expect(screen.getByRole('link', { name: /Includes 1 agent subscription/ })).toHaveAttribute(
    'href',
    '/destinations#agent-subscriptions',
  );
  expect(screen.getByRole('region', { name: 'Agent subscriptions' })).toHaveAttribute(
    'id',
    'agent-subscriptions',
  );
});

it('says in words why the Destinations navigation needs a check', async () => {
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: true,
        hosted: false,
        destinations: [{ ...destination, recentFailures: 2, lastAttemptStatus: 'failed' }],
      }),
    ),
  );
  mountAt('/destinations');
  const nav = await screen.findByRole('link', { name: 'Destinations' });
  await waitFor(() => expect(nav).toHaveTextContent('Check'));
  keyboardFocus(nav);
  expect(await screen.findByRole('tooltip')).toHaveTextContent(
    'A destination has failed deliveries.',
  );
});

it.each(['row', 'detail'])(
  'asks before delivering events held since the last count on the %s',
  async (view) => {
    const pending = deferredResponse();
    let body: unknown;
    const atTime = new Date().toISOString();
    const off = () => ({
      ...destination,
      disabledAt: atTime,
      held: { count: body ? 3 : 0, oldestAt: body ? atTime : null, keepHours: 72 },
    });
    server.use(
      http.get('/v1/destinations', () =>
        HttpResponse.json({ configured: true, hosted: false, destinations: [off()] }),
      ),
      http.get('/v1/destinations/webhook-1', () => HttpResponse.json(off())),
      http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
      http.post('/v1/destinations/webhook-1/enable', async ({ request }) => {
        body = await request.json();
        if ((body as { held?: string }).held) {
          await pending.promise;
          return HttpResponse.json({ success: true });
        }
        return HttpResponse.json(
          {
            error: {
              code: 'USAGE',
              message:
                'Up to 3 events were held while this destination was off (oldest 1 minutes ago).',
            },
          },
          { status: 400 },
        );
      }),
    );
    const { user } = mountAt(
      view === 'row' ? '/destinations' : '/settings?section=destinations&destination=webhook-1',
    );
    const enable = () =>
      view === 'row'
        ? screen.findByRole('switch', { name: 'Enabled example.com' })
        : screen.findByRole('button', { name: 'Enable' });
    await user.click(await enable());
    await waitFor(() => expect(body).toBeDefined());
    expect(body).toEqual({});
    const dialog = await screen.findByRole('dialog', { name: 'Deliver held events?' });
    expect(dialog).toHaveTextContent('Up to 3 events were held');
    try {
      await user.click(within(dialog).getByRole('button', { name: 'Skip held events' }));
      await waitFor(() => expect(body).toEqual({ held: 'skip' }));
      expect(await enable()).toBeDisabled();
      expect(within(dialog).getByRole('button', { name: 'Deliver held events' })).toBeDisabled();
      await user.keyboard('{Escape}');
      expect(dialog).toBeVisible();
    } finally {
      pending.resolve();
    }
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    await waitFor(async () => expect(await enable()).toBeEnabled());
  },
);

it('omits expected when editing an Outpost webhook', async () => {
  let received: unknown;
  server.use(
    http.get('/v1/destinations', () =>
      HttpResponse.json({ configured: true, hosted: false, destinations: [destination] }),
    ),
    http.get('/v1/events/attempts', () => HttpResponse.json({ attempts: [] })),
    http.get('/v1/destinations/webhook-1', () => HttpResponse.json(destination)),
    http.patch('/v1/destinations/webhook-1', async ({ request }) => {
      received = await request.json();
      return HttpResponse.json({ destination });
    }),
  );
  const { user } = mountAt('/settings?section=destinations&destination=webhook-1');
  await user.click(await screen.findByRole('button', { name: 'Edit' }));
  const url = 'https://example.com/updated';
  fireEvent.change(await screen.findByDisplayValue(destination.target), { target: { value: url } });
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(received).toEqual({ config: { url } }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull());
});
