import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { scopeSentence } from '../src/screens/settings/connectors.js';
import { subscriptionFilters } from '../src/screens/settings/event-subscriptions.js';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

const subscription = {
  id: `sub_${'a'.repeat(64)}`,
  workspaceId: 'ws-1',
  principal: 'user:u-1',
  grantId: 'workspace-grant',
  clientId: 'oauth:https://claude.ai/mcp-client.json',
  mine: true,
  active: true,
  eventName: 'member.created',
  triggerLabel: 'A person appeared in the community for the first time.',
  arguments: { source: 'github', skip_self: true },
  purpose: 'Draft a welcome note in #community',
  expiresAt: '2026-11-27T10:00:00Z',
  createdAt: '2026-10-27T10:00:00Z',
  lastDeliveryAt: '2026-10-28T10:00:00Z',
  eventsLast7Days: 12,
  highVolume: false,
  recommended: true,
};
beforeEach(() => {
  reset();
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({ subscriptions: [subscription], failedDeliveries: [] }),
    ),
  );
});

const agentPath = '/settings?section=routing&routing_view=agents';
async function expand(user: ReturnType<typeof mountAt>['user'], title = subscription.purpose) {
  const titles = await screen.findAllByText(title);
  const summary = titles.map((node) => node.closest('summary')).find(Boolean);
  expect(summary).toBeTruthy();
  if (!summary) throw new Error('Missing rule summary');
  await user.click(summary);
}

it('keeps the list compact and reveals identity, purpose, filters and delivery history on expansion', async () => {
  const { user } = mountAt(agentPath);
  expect(await screen.findByText('Agent-managed subscription')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Cancel subscription' })).not.toBeVisible();
  await expand(user);
  expect(screen.getByText('ada@lattice.com')).toBeVisible();
  expect(screen.getByText(/claude.ai · Verified domain/)).toBeVisible();
  expect(screen.getByText('Created')).toBeVisible();
  expect(screen.getByText('Expires')).toBeVisible();
  expect(screen.getByText('27 Oct 2026')).toBeVisible();
  expect(screen.getByText('27 Nov 2026')).toBeVisible();
  expect(screen.getByText('28 Oct 2026')).toBeVisible();
  await user.click(screen.getByText('Trigger details'));
  expect(screen.getByText(subscription.triggerLabel)).toBeVisible();
  expect(screen.getByText('Source: GitHub · Skip the agent’s own changes')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  expect(screen.queryByRole('switch')).toBeNull();
  expect(screen.getByRole('link', { name: 'Delivery history →' })).toHaveAttribute(
    'href',
    `/outbox?destination=${subscription.id}`,
  );
});

it('uses a trigger fallback for missing purpose and hides member cancellation', async () => {
  setAuth({ role: 'member' });
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [{ ...subscription, principal: undefined, purpose: null }],
        failedDeliveries: [],
      }),
    ),
  );
  const { user } = mountAt(agentPath);
  await expand(user, 'New member');
  expect(screen.getByText('No description provided.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
});

it.each(['routing', 'destinations'])(
  'confirms cancellation on %s and keeps it when dismissed',
  async (section) => {
    let cancelled = false;
    server.use(
      http.get('/v1/events/subscriptions', () =>
        HttpResponse.json({
          subscriptions: cancelled ? [] : [subscription],
          failedDeliveries: [
            {
              eventId: 'event',
              principal: subscription.principal,
              subscriptionIds: [subscription.id],
              attempts: 9,
              failedAt: subscription.createdAt,
            },
          ],
        }),
      ),
      http.delete('/v1/events/subscriptions/:id', ({ params }) => {
        expect(params.id).toBe(subscription.id);
        cancelled = true;
        return HttpResponse.json({ canceled: true });
      }),
    );
    const { user } = mountAt(section === 'routing' ? agentPath : '/settings?section=destinations');
    await expand(user);
    expect(screen.getByText('Needs attention')).toBeVisible();
    expect(screen.getByText(/1 publishing failure · 9 attempts/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Delivery history →' })).toHaveAttribute(
      'href',
      `/outbox?destination=${subscription.id}`,
    );
    await user.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    expect(cancelled).toBe(false);
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Cancel subscription?' })).getByRole(
        'button',
        { name: 'Cancel' },
      ),
    );
    expect(cancelled).toBe(false);
    expect(screen.getAllByText(subscription.purpose)[0]).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Cancel subscription?' })).getByRole(
        'button',
        { name: 'Cancel subscription' },
      ),
    );
    await waitFor(() => expect(screen.queryAllByText(subscription.purpose)).toHaveLength(0));
    expect(cancelled).toBe(true);
  },
);

it('links the workspace grant to its subscriptions alongside a gateway from the same client', async () => {
  const client = {
    clientId: 'https://claude.ai/mcp-client.json',
    userId: 'u-1',
    email: 'ada@lattice.com',
    name: 'Claude',
    kind: 'cimd',
    uri: null,
    scopes: ['read', 'write'],
    authorisedAt: subscription.createdAt,
    lastRenewedAt: null,
    mine: true,
  };
  server.use(
    http.get('/auth/oauth/connectors', () =>
      HttpResponse.json({
        mcpUrl: 'https://ocmgr.test/mcp/ws-1',
        oauth: true,
        connectors: [
          { ...client, grantId: 'gateway-grant', workspace: false, gateways: ['notion'] },
          { ...client, grantId: 'workspace-grant', workspace: true, gateways: [] },
        ],
      }),
    ),
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [
          subscription,
          {
            ...subscription,
            id: 'sub_other',
            grantId: 'other-person-grant',
            principal: 'user:u-2',
            purpose: 'Someone else’s workflow',
            mine: false,
          },
        ],
        failedDeliveries: [],
      }),
    ),
  );
  const { user } = mountAt('/settings?section=access');
  const link = await screen.findByRole('link', { name: '1 subscription →' });
  expect(screen.queryByRole('heading', { name: 'Agent subscriptions' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Agent subscriptions' })).toBeNull();
  const row = await screen.findByText('Datum MCP');
  expect(row.closest('tr')).toContainElement(link);
  expect(screen.getByText('Gateway: notion').closest('tr')).not.toContainElement(link);
  await user.click(link);
  expect((await screen.findAllByText(subscription.purpose))[0]).toBeVisible();
  expect(screen.queryByText('Someone else’s workflow')).toBeNull();
  expect(screen.getByRole('link', { name: /Agent rules/ })).toHaveAttribute('aria-current', 'page');
});

it('opens a specific subscription deep link automatically', async () => {
  mountAt(`/settings?section=routing&subscription=${subscription.id}`);
  expect(await screen.findByRole('button', { name: 'Cancel subscription' })).toBeVisible();
});

it('describes saved filters by name without treating purpose as a condition', () => {
  expect(
    subscriptionFilters(
      {
        segment_id: 'segment',
        tag_id: 'tag',
        organisation_set_id: 'set',
        purpose: 'Internal description',
        once_per_member: true,
      },
      new Map([
        ['segment', 'Champions'],
        ['tag', 'Helpful'],
        ['set', 'Growing companies'],
      ]),
    ),
  ).toBe(
    'Segment: Champions · Tag: Helpful · Organization set: Growing companies · Once per member',
  );
});

it('keeps Destinations cancellation owner-only', async () => {
  setAuth({ role: 'member' });
  const { user } = mountAt('/settings?section=destinations');
  await expand(user);
  expect(screen.getByRole('link', { name: 'Delivery history →' })).toHaveAttribute(
    'href',
    `/outbox?destination=${subscription.id}`,
  );
  expect(screen.queryByRole('button', { name: 'Cancel subscription' })).toBeNull();
});

it.each(['routing', 'destinations'])('names the API key behind an agent on %s', async (section) => {
  const byKey = (id: string, key: string) => ({
    ...subscription,
    id: `sub_${id.repeat(64)}`,
    principal: `api:${key}`,
    clientId: `api:${key}`,
    purpose: `Task for ${key}`,
  });
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [byKey('a', 'key-1'), byKey('b', 'key-2'), byKey('c', 'key-gone')],
        failedDeliveries: [],
      }),
    ),
  );
  mountAt(section === 'routing' ? agentPath : '/settings?section=destinations');
  const rule = async (key: string) => {
    const titles = await screen.findAllByText(`Task for ${key}`);
    return titles.map((node) => node.closest('summary')).find(Boolean) as HTMLElement;
  };
  await waitFor(async () => expect(await rule('key-1')).toHaveTextContent('zapier push'));
  expect(await rule('key-2')).toHaveTextContent('first');
  expect(await rule('key-gone')).toHaveTextContent('API key');
  expect(screen.queryByText(/api:key-/)).toBeNull();
});

it('explains how to add an agent rule when none exist', async () => {
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({ subscriptions: [], failedDeliveries: [] }),
    ),
  );
  mountAt(agentPath);
  expect(
    await screen.findByText(
      'No agent rules yet. Add a Claude routine, or ask ChatGPT to watch for something, such as when someone joins Champions.',
    ),
  ).toBeVisible();
});

it('uses Unknown client for a client URL without a hostname', async () => {
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [{ ...subscription, clientId: 'urn:x' }],
        failedDeliveries: [],
      }),
    ),
  );
  const { user } = mountAt(agentPath);
  expect(await screen.findByText('Unknown client')).toBeVisible();
  await expand(user);
  expect(
    screen.getByText('Managed by Unknown client. Ask it to change this subscription.'),
  ).toBeVisible();
});

it('describes admin access as a complete sentence with its actual scope', () => {
  const sentence = `Can ${scopeSentence(['read', 'write', 'admin'])}`;
  expect(sentence).toContain('read and change your community');
  for (const capability of [
    'connections',
    'routing',
    'destinations',
    'sinks',
    'workspace settings',
    'undo pinned merges',
    'erase people',
  ])
    expect(sentence).toContain(capability);
  expect(sentence).not.toContain('pinned merge your community');
});
