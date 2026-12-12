import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { mountAt, pickSlackTarget } from './render.js';
import { ROUTING_RULES, recorded, reset, server } from './server.js';

beforeEach(reset);

it('saves a stable name for a DM-me template', async () => {
  const { user } = mountAt('/settings?section=routing');
  await user.click(await screen.findByRole('button', { name: /Browse templates/ }));
  await user.click(await screen.findByRole('button', { name: 'Enters Champions → DM me' }));
  await user.click(await screen.findByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/routing-rules')).toBe(true),
  );
  const body = recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')
    ?.body as Record<string, unknown>;
  expect(body.destination_user_email).toBeTruthy();
  expect(body.destination_user_name).not.toBe('me');
});

it.each(['Unanswered question → #community-team', 'Customer org issue → #support'])(
  'clears hidden activity filters when switching %s to a segment',
  async (name) => {
    const { user } = mountAt('/settings?section=routing');
    await user.click(await screen.findByRole('button', { name: /Browse templates/ }));
    await user.click(await screen.findByRole('button', { name }));
    await user.selectOptions(screen.getByLabelText('Event type'), 'joins or leaves a segment');
    await user.selectOptions(await screen.findByLabelText('Segment'), 'seg-1');
    await pickSlackTarget(user, 'C0WINS');
    await user.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() =>
      expect(recorded.some((r) => r.method === 'POST' && r.path === '/v1/routing-rules')).toBe(
        true,
      ),
    );
    const body = recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')
      ?.body as Record<string, unknown>;
    expect(body.filter).toEqual({ not_team: true, segment: 'seg-1' });
  },
);

it('keeps all predicates visible and describes the compact rule accessibly', async () => {
  server.use(
    http.get('/v1/routing-rules', () =>
      HttpResponse.json({
        rules: [
          {
            ...ROUTING_RULES[0],
            member: { id: 'member-1', name: 'Ada' },
            filter: {
              not_team: true,
              member: 'member-1',
              needs_reply: { after_hours: 24 },
              organisation_tags: ['customer'],
              repo_names: ['ocmgr/core'],
              category_ids: ['cat-1'],
              tags: ['tag-1'],
            },
            referenceLabels: { 'cat-1': 'Support', 'tag-1': 'Champion' },
          },
        ],
      }),
    ),
  );
  mountAt('/settings?section=routing');
  const edit = await screen.findByRole('button', { name: /Edit New issues/ });
  for (const text of [
    'Ada',
    'GitHub',
    'ocmgr/core',
    'Support',
    'Members tagged Champion',
    'Orgs tagged customer',
  ]) {
    expect(screen.getByText(text)).toBeVisible();
  }
  expect(screen.getByText(/No reply after 24 h/)).toBeVisible();
  expect(edit).toHaveAccessibleDescription(
    'When Ada has an issue opened event on GitHub in ocmgr/core or Support, if they are tagged Champion at organizations tagged customer, and the question has no reply past 24 h',
  );
  expect(document.getElementById(edit.getAttribute('aria-describedby') ?? '')).toHaveClass(
    'sr-only',
  );
});

it('does not promise replay for missing DM permission', async () => {
  server.use(
    http.get('/v1/routing-rules', () =>
      HttpResponse.json({
        rules: [
          {
            ...ROUTING_RULES[0],
            state: 'paused',
            destination: { kind: 'user', connectionId: 'conn-2', userId: 'UADA', userName: 'Ada' },
          },
        ],
        readiness: [
          {
            connectionId: 'conn-2',
            name: 'Community',
            canPost: true,
            canDm: false,
            canReadMembers: true,
            checkedAt: new Date().toISOString(),
            ruleCount: 1,
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/settings?section=routing');
  await user.hover(await screen.findByText('Paused: needs Slack permission'));
  expect(await screen.findByText(/Skipped DM cards are not replayed/)).toBeVisible();
  expect(screen.queryByText(/those from the last 24 h post/)).toBeNull();
});

it('puts routing guidance in a keyboard-accessible heading tooltip', async () => {
  const { user } = mountAt('/settings?section=routing');
  const heading = await screen.findByRole('heading', { name: 'Routing' });
  expect(screen.queryByText('Post community activity to Slack as it happens.')).toBeNull();
  const trigger = within(heading).getByText('Routing');
  const matches = trigger.matches.bind(trigger);
  vi.spyOn(trigger, 'matches').mockImplementation((s) => s === ':focus-visible' || matches(s));
  act(() => trigger.focus());
  expect(await screen.findByText('Post community activity to Slack as it happens.')).toBeVisible();
  await user.tab();
  expect(screen.getByRole('link', { name: /Learn more/ })).toHaveFocus();
});

it('uses compact template chip dimensions', async () => {
  const { user } = mountAt('/settings?section=routing');
  await user.click(await screen.findByRole('button', { name: /Browse templates/ }));
  const chip = await screen.findByRole('button', { name: 'Customer org issue → #support' });
  expect(chip).toHaveClass('min-h-0!', 'text-fine!', 'px-2!', 'py-[5px]!');
});

it('keeps templates visible without a redundant toggle when there are no Slack rules', async () => {
  server.use(http.get('/v1/routing-rules', () => HttpResponse.json({ rules: [], readiness: [] })));
  mountAt('/settings?section=routing');
  expect(
    await screen.findByRole('button', { name: 'Customer org issue → #support' }),
  ).toBeVisible();
  expect(screen.queryByRole('button', { name: /Browse templates/ })).toBeNull();
});

it('shows an organisation filter on an otherwise ordinary Slack rule', async () => {
  server.use(
    http.get('/v1/routing-rules', () =>
      HttpResponse.json({
        rules: [
          { ...ROUTING_RULES[0], filter: { not_team: true, organisation_tags: ['customer'] } },
        ],
      }),
    ),
  );
  mountAt('/settings?section=routing');
  expect(await screen.findByText('Orgs tagged customer')).toBeVisible();
});
