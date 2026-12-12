/**
 * The "send to" family beyond the member page: an organisation
 * to Slack or an agent from its page, and an activity to an agent from the
 * feed. Agent is owner-only, as it is on the server.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, server, setAuth } from './server.js';

beforeEach(reset);

const routine = (id: string, instructions: string) => ({
  id,
  type: 'claude_routine',
  topics: ['member.created'],
  filters: {},
  disabledAt: null,
  createdAt: '2026-10-01T00:00:00Z',
  target: `https://api.anthropic.com/v1/claude_code/routines/trig_${id}/fire`,
  config: {
    url: `https://api.anthropic.com/v1/claude_code/routines/trig_${id}/fire`,
    instructions,
  },
  recentFailures: 0,
  lastAttemptStatus: null,
  lastDeliveredAt: null,
  failureReason: null,
  deliveryStats: null,
});

const subscription = (id: string, eventName: string) => ({
  id,
  workspaceId: '018f0000-0000-7000-8000-000000000001',
  principal: 'user:me',
  mine: true,
  active: true,
  eventName,
  arguments: {},
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  lastDeliveryAt: null,
  createdAt: '2026-10-20T00:00:00Z',
  recommended: false,
  eventsLast7Days: 0,
  highVolume: false,
});

const slack = () =>
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [{ id: 'slack-1', name: 'Team Slack', kind: 'slack', connector: 'slack' }],
      }),
    ),
    http.get('/v1/connections/slack-1/discover', () =>
      HttpResponse.json({
        targets: [{ id: 'C1', name: 'accounts', kind: 'channel', selectable: true }],
      }),
    ),
  );

it('posts an organisation’s card from its page and names Slack in the toast', async () => {
  const bodies: unknown[] = [];
  const paths: string[] = [];
  slack();
  server.use(
    http.post('/v1/organisations/:id/send-card', async ({ request, params }) => {
      paths.push(String(params.id));
      bodies.push(await request.json());
      return HttpResponse.json({
        organisationId: 'org-1',
        channelId: 'C1',
        sent: true,
        slackTs: '1.2',
      });
    }),
  );
  const { user } = mountAt('/organisations/domain:lattice.com');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  const dialog = await screen.findByRole('dialog');
  const channel = await within(dialog).findByRole('combobox', { name: 'Channel' });
  await within(channel).findByRole('option', { name: '#accounts' });
  await user.selectOptions(channel, 'C1');
  await user.type(within(dialog).getByRole('textbox'), 'renewal soon');
  await user.click(within(dialog).getByRole('button', { name: 'Send the card' }));
  expect(await screen.findByText('Lattice’s card is in Slack.')).toBeVisible();
  expect(paths).toEqual(['org-1']);
  expect(bodies).toEqual([{ connection_id: 'slack-1', channel_id: 'C1', note: 'renewal soon' }]);
});

it('sends an organisation to your own organisation.sent subscription only', async () => {
  const bodies: unknown[] = [];
  server.use(
    http.get('/v1/events/subscriptions', () =>
      HttpResponse.json({
        subscriptions: [
          subscription('sub_org', 'organisation.sent'),
          subscription('sub_member', 'member.sent'),
        ],
        failedDeliveries: [],
      }),
    ),
    http.post('/v1/organisations/:id/send-agent', async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({
        organisationId: 'org-1',
        destinationId: 'sub_org',
        eventId: '018f0000-0000-7000-8000-0000000000aa',
        sent: true,
      });
    }),
  );
  const { user } = mountAt('/organisations/domain:lattice.com');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  await user.click(screen.getByRole('button', { name: 'Agent' }));
  const picker = await screen.findByRole('combobox', { name: 'Agent' });
  await within(picker).findByRole('option', { name: /Agent subscription/ });
  // A member.sent subscription takes members, not organisations.
  expect(within(picker).getAllByRole('option')).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: 'Send it' }));
  expect(await screen.findByText('Lattice is on its way to your agent.')).toBeVisible();
  expect(bodies).toEqual([{ destination_id: 'sub_org' }]);
});

it('points an empty organisation agent picker at organisation.sent', async () => {
  const { user } = mountAt('/organisations/domain:lattice.com');
  await user.click(await screen.findByRole('button', { name: 'Send to…' }));
  await user.click(screen.getByRole('button', { name: 'Agent' }));
  expect(await screen.findByRole('link', { name: 'Add a Claude routine' })).toBeVisible();
  expect(screen.getByText('organisation.sent')).toBeVisible();
});

it('offers neither Slack nor Agent sends to members on the organisation page', async () => {
  setAuth({ role: 'member' });
  slack();
  mountAt('/organisations/domain:lattice.com');
  await screen.findByRole('heading', { name: 'Lattice', level: 2 });
  expect(screen.queryByRole('button', { name: 'Send to…' })).toBeNull();
});

it('sends an activity run’s opening message and its member to a routine from the feed', async () => {
  // One member's two messages in one thread on one day: one run in the feed.
  const day = new Date(Date.now() - 2 * 86_400_000);
  day.setHours(12, 0, 0, 0);
  const newer = day.toISOString();
  day.setHours(9);
  const older = day.toISOString();
  const event = (id: string, occurredAt: string) => ({
    id,
    memberId: 'mem-1',
    identityId: 'i1',
    actor: 'github:ada',
    actorName: 'Ada',
    source: 'github',
    type: 'issue',
    ref: 'org/sdk',
    title: `Question ${id}`,
    url: `https://github.com/org/sdk/issues/${id}`,
    occurredAt,
    needsReply: true,
    tags: [],
    tone: null,
    toneCalibrated: false,
  });
  const bodies: unknown[] = [];
  const members: string[] = [];
  server.use(
    http.get('/v1/activity', ({ request }) => {
      const url = new URL(request.url);
      return HttpResponse.json({
        events: url.searchParams.get('include')?.includes('actor')
          ? [event('act-new', newer), event('act-old', older)]
          : [],
        total: 2,
        limit: 25,
        daily: [],
      });
    }),
    http.get('/v1/destinations', () =>
      HttpResponse.json({
        configured: false,
        destinations: [routine('cr_reply', 'Draft a reply')],
      }),
    ),
    http.post('/v1/members/:id/send-agent', async ({ request, params }) => {
      members.push(String(params.id));
      bodies.push(await request.json());
      return HttpResponse.json({
        memberId: 'mem-1',
        activityId: 'act-old',
        destinationId: 'cr_reply',
        attemptId: 'rd_1',
        sent: true,
      });
    }),
  );
  const { user } = mountAt('/activity?view=all');
  await user.click((await screen.findAllByRole('button', { name: 'Route…' }))[0] as HTMLElement);
  const dialog = await screen.findByRole('dialog');
  await user.click(within(dialog).getByRole('button', { name: 'Agent' }));
  const picker = await within(dialog).findByRole('combobox', { name: 'Agent' });
  await within(picker).findByRole('option', { name: 'Draft a reply' });
  await user.click(within(dialog).getByRole('button', { name: 'Start the run' }));
  expect(await screen.findByText('Ada’s activity went to the routine.')).toBeVisible();
  await waitFor(() => expect(members).toEqual(['mem-1']));
  // The run's opening message (the question), not its latest reply.
  expect(bodies).toEqual([{ destination_id: 'cr_reply', activity_id: 'act-old' }]);
});

it('offers Agent on the feed to owners only', async () => {
  setAuth({ role: 'member' });
  mountAt('/activity?view=all');
  // Members cannot route at all; the button says why rather than opening.
  const route = await screen.findAllByRole('button', { name: 'Route…' });
  expect(route[0]).toBeDisabled();
});
