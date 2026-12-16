import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { mountAt, pickSlackTarget } from './render.js';
import { ROUTING_RULES, recorded, reset, server } from './server.js';

beforeEach(reset);

function rule(overrides: Record<string, unknown> = {}) {
  return {
    ...ROUTING_RULES[0],
    destination: {
      kind: 'channel',
      connectionId: 'conn-2',
      channelId: 'C0SUPPORT',
      channelName: 'support',
    },
    ...overrides,
  };
}

function serveRule(overrides: Record<string, unknown> = {}) {
  server.use(
    http.get('/v1/routing-rules', () =>
      HttpResponse.json({ rules: [rule(overrides)], total: 1, limit: 100 }),
    ),
  );
}

async function edit() {
  const view = mountAt('/settings?section=routing');
  await view.user.click(await screen.findByRole('button', { name: 'Edit New issues → #support' }));
  await screen.findByRole('dialog', { name: 'Edit rule' });
  return view;
}

it('creates a rule for a typed Slack user id missing from discovery', async () => {
  const { user } = mountAt('/settings?section=routing&rule=new');
  await user.click(await screen.findByRole('button', { name: 'To a colleague' }));
  await screen.findByRole('option', { name: 'Grace Hopper' });
  await user.selectOptions(screen.getByRole('combobox', { name: 'Person' }), 'Enter a Slack id…');
  const input = screen.getByRole('textbox', { name: 'Slack user id' });
  expect(input).toHaveValue('');
  await user.type(input, 'U0UNLISTED');
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({ destination_user_id: 'U0UNLISTED' }),
  );
});

it('shows a channel id input when discovery succeeds without targets', async () => {
  server.use(
    http.get('/v1/connections/:id/discover', () =>
      HttpResponse.json({
        targets: [],
        details: { team: { id: 'T1', name: 'Lattice', domain: 'lattice' } },
      }),
    ),
  );
  mountAt('/settings?section=routing&rule=new');
  expect(await screen.findByRole('textbox', { name: 'Channel id' })).toBeVisible();
  expect(screen.queryByRole('combobox', { name: 'Channel' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Choose from the list' })).toBeNull();
});

it.each(['channel', 'teammate', 'connection'])(
  'requires saving a changed %s before sending an edited rule test',
  async (change) => {
    serveRule();
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: ['conn-2', 'conn-other'].map((id) => ({
            id,
            name: id,
            kind: 'slack',
            connector: 'slack',
            config: {},
          })),
        }),
      ),
    );
    const { user } = await edit();
    let test = screen.getByRole('button', { name: 'Send a test' });
    expect(test).toBeEnabled();
    if (change === 'connection') {
      await user.selectOptions(screen.getByLabelText('Slack connection'), 'conn-other');
      await pickSlackTarget(user, 'C0SUPPORT');
    } else if (change === 'teammate') {
      await pickSlackTarget(user, 'U0TEAM', 'user');
    } else {
      await pickSlackTarget(user, 'C0WINS');
    }
    test = screen.getByRole('button', { name: 'Send a test' });
    expect(test).toBeDisabled();
    await user.hover(test.parentElement as HTMLElement);
    expect(
      within(await screen.findByRole('dialog', { name: 'Send a test' })).getByText(
        'Save destination changes before sending a test.',
      ),
    ).toBeVisible();
    expect(test).toHaveAccessibleDescription('Save destination changes before sending a test.');
    await user.keyboard('{Escape}');
    await user.unhover(test.parentElement as HTMLElement);
    await user.click(test);
    expect(recorded.filter((r) => r.path.endsWith('/test'))).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject(
        change === 'connection'
          ? { destination_connection_id: 'conn-other', destination_channel_id: 'C0SUPPORT' }
          : change === 'teammate'
            ? { destination_user_id: 'U0TEAM' }
            : { destination_channel_id: 'C0WINS' },
      ),
    );
  },
);

it('allows testing the saved destination again after reverting a draft change', async () => {
  serveRule();
  const { user } = await edit();
  await pickSlackTarget(user, 'C0WINS');
  expect(screen.getByRole('button', { name: 'Send a test' })).toBeDisabled();
  await pickSlackTarget(user, 'C0SUPPORT');
  await user.click(screen.getByRole('button', { name: 'Send a test' }));
  await waitFor(() =>
    expect(recorded.filter((r) => r.path === '/v1/routing-rules/rule-1/test')).toHaveLength(1),
  );
  expect(recorded.filter((r) => r.method === 'PATCH')).toHaveLength(0);
});

it('preserves comma-containing activity and person tags handed over by the feed', async () => {
  const { user } = mountAt(
    '/settings?section=routing&rule=new&tag=Sales%2C%20EMEA&actor_tag=Partners%2C%20APAC',
  );
  expect(await screen.findByLabelText('Activity tag')).toHaveValue('Sales, EMEA');
  expect(screen.getByLabelText('Person tag')).toHaveValue('Partners, APAC');
  await pickSlackTarget(user, 'C0WINS');
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({
      filter: { activity_tags: ['Sales, EMEA'], tags: ['Partners, APAC'] },
    }),
  );
});

it('preserves every existing tag name and ID when renaming a rule', async () => {
  const activityTags = ['Sales, EMEA', 'tag-activity-id'];
  const personTags = ['Partners, APAC', '  literal name  ', 'tag-person-id'];
  serveRule({ filter: { activity_tags: activityTags, tags: personTags } });
  const { user } = await edit();
  await user.clear(screen.getByLabelText('Name'));
  await user.type(screen.getByLabelText('Name'), 'Renamed');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({
      name: 'Renamed',
      filter: { activity_tags: activityTags, tags: personTags },
    }),
  );
});

it('edits, adds and removes tags as separate values', async () => {
  serveRule({ filter: { activity_tags: ['Sales, EMEA', 'old'], tags: ['keep, exactly'] } });
  const { user } = await edit();
  const tags = screen.getAllByLabelText('Activity tag');
  expect(tags).toHaveLength(2);
  await user.clear(tags[0] as HTMLElement);
  await user.type(tags[0] as HTMLElement, 'Sales, APAC');
  await user.click(
    screen.getAllByRole('button', { name: 'Remove condition: Activity tag' })[1] as HTMLElement,
  );
  await user.click(screen.getByRole('button', { name: 'Add activity tag' }));
  await user.type(screen.getAllByLabelText('Activity tag')[1] as HTMLElement, 'Support, EMEA');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({
      filter: { activity_tags: ['Sales, APAC', 'Support, EMEA'], tags: ['keep, exactly'] },
    }),
  );
});

it('returns focus to Add condition on Escape and keeps the sheet open', async () => {
  const { user } = mountAt('/settings?section=routing');
  await user.click(await screen.findByRole('button', { name: 'New rule' }));
  const dialog = await screen.findByRole('dialog', { name: 'New rule' });
  const add = within(dialog).getByRole('button', { name: '+ Add condition' });
  await user.click(add);
  await user.tab();
  expect(screen.getByRole('menuitem', { name: 'Activity tag' })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('menu')).toBeNull();
  expect(dialog).toBeVisible();
  expect(add).toHaveFocus();
  await user.tab();
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
});

it.each(['escape', 'selection'])('restores row menu focus on %s', async (dismiss) => {
  const { user } = mountAt('/settings?section=routing');
  const more = await screen.findByRole('button', {
    name: 'More actions for New issues → #support',
  });
  await user.click(more);
  const item = screen.getByRole('menuitem', { name: 'Send a test message' });
  item.focus();
  await user.keyboard(dismiss === 'escape' ? '{Escape}' : '{Enter}');
  expect(screen.queryByRole('menu')).toBeNull();
  expect(more).toHaveFocus();
});

it.each([false, true])('recovers outside focus on Tab (shift=%s)', async (shift) => {
  const { user } = mountAt('/settings?section=routing');
  const opener = await screen.findByRole('button', { name: 'New rule' });
  await user.click(opener);
  const dialog = await screen.findByRole('dialog', { name: 'New rule' });
  opener.focus();
  await user.tab({ shift });
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
  expect(
    shift
      ? within(dialog).getByRole('button', { name: 'Create rule' })
      : within(dialog).getByRole('button', { name: 'Close' }),
  ).toHaveFocus();
});

it('announces both the saved paused rule and a rejected test after the sheet closes', async () => {
  server.use(
    http.post('/v1/routing-rules/:id/test', () =>
      HttpResponse.json(
        { error: { code: 'CONNECTOR', message: 'Slack is unavailable' } },
        { status: 502 },
      ),
    ),
  );
  const { user } = mountAt('/settings?section=routing&rule=new');
  await pickSlackTarget(user, 'C0WINS');
  await user.click(screen.getByRole('button', { name: 'Send a test' }));
  expect(
    await screen.findByText('Rule saved, switched off. The test did not go through.'),
  ).toBeVisible();
  expect(screen.getByText('Slack is unavailable')).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(
    recorded.filter((r) => r.method === 'POST' && r.path === '/v1/routing-rules'),
  ).toHaveLength(1);
  expect(
    recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
  ).toMatchObject({ enabled: false });
});

it.each([
  { events: ['segment.entered'], present: 'joins', past: 'joined' },
  { events: ['segment.left'], present: 'leaves', past: 'left' },
  {
    events: ['segment.entered', 'segment.left'],
    present: 'joins or leaves',
    past: 'joined or left',
  },
])('describes and preserves segment events $events', async ({ events, present, past }) => {
  serveRule({ source: undefined, eventTypes: events, filter: { segment: 'seg-1' } });
  const { user } = await edit();
  const trigger = screen.getByLabelText('Event type');
  expect(trigger).toBeDisabled();
  expect(within(trigger).getByRole('option', { selected: true })).toHaveTextContent(
    new RegExp(`^${present}$`),
  );
  expect(screen.getByText('Member name').closest('p')).toHaveTextContent(`Member name ${past} `);
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({ event_types: events }),
  );
});

it('switches from Slack to Microsoft Teams and posts the discovered Teams channel ID', async () => {
  const channel = '19:engineering@thread.tacv2';
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          { id: 'conn-2', name: 'Company', kind: 'slack', connector: 'slack' },
          { id: 'ms-team', name: 'Engineering', kind: 'generic', connector: 'teams' },
        ],
      }),
    ),
    http.get('/v1/connections/ms-team/discover', () =>
      HttpResponse.json({
        targets: [{ kind: 'channel', name: 'feedback', id: channel, selectable: true }],
        details: {},
      }),
    ),
  );
  const { user } = mountAt('/settings?section=routing&rule=new');
  await user.selectOptions(await screen.findByLabelText('Slack or Teams connection'), 'ms-team');
  const feedback = await screen.findByRole('option', { name: '#feedback' });
  expect(screen.queryByText(/enter a teams id/i)).toBeNull();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Channel' }), feedback);
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({
      destination_connection_id: 'ms-team',
      destination_channel_id: channel,
      destination_channel_name: 'feedback',
    }),
  );
});

const colleague = '01234567-89ab-cdef-0123-456789abcdef';
function serveTeams() {
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [{ id: 'ms-team', kind: 'generic', connector: 'teams', name: 'Engineering' }],
      }),
    ),
  );
}

it('creates a segment rule from the named Teams channel dropdown', async () => {
  serveTeams();
  const channel = '19:engineering@thread.tacv2';
  server.use(
    http.get('/v1/connections/ms-team/discover', () =>
      HttpResponse.json({
        targets: [{ kind: 'channel', name: 'feedback', id: channel, selectable: true }],
        details: {},
      }),
    ),
  );
  const { user } = mountAt('/segments?open=seg-1');
  await user.click(await screen.findByRole('button', { name: 'Use this segment' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Post entries to Teams' }));
  const list = await screen.findByRole('combobox', { name: 'Channel' });
  const feedback = await within(list).findByRole('option', { name: '#feedback' });
  expect(list).not.toHaveTextContent(channel);
  await user.selectOptions(list, feedback);
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({
      event_types: ['segment.entered'],
      filter: { segment: 'seg-1' },
      destination_connection_id: 'ms-team',
      destination_channel_id: channel,
      destination_channel_name: 'feedback',
    }),
  );
});

it('selects a Teams colleague by name, saving the display name and underlying ID', async () => {
  serveTeams();
  server.use(
    http.get('/v1/connections/ms-team/discover', () =>
      HttpResponse.json({
        targets: [
          { id: colleague, name: 'Grace Hopper', kind: 'user', selectable: true },
          { id: 'inactive', name: 'Unavailable', kind: 'user', selectable: false },
        ],
        details: {},
      }),
    ),
  );
  const { user } = mountAt('/settings?section=routing&rule=new');
  await user.click(await screen.findByRole('button', { name: 'To a colleague' }));
  const list = screen.getByRole('combobox', { name: 'Person' });
  const grace = await within(list).findByRole('option', { name: 'Grace Hopper' });
  expect(list).not.toHaveTextContent(colleague);
  expect(list).not.toHaveTextContent('Unavailable');
  expect(list).not.toHaveTextContent('Enter a Teams id');
  await user.selectOptions(list, grace);
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({
      destination_connection_id: 'ms-team',
      destination_user_id: colleague,
      destination_user_name: 'Grace Hopper',
    }),
  );
});

it('keeps Teams pickers name-only on errors and empty rosters, with retry and sync guidance', async () => {
  serveTeams();
  server.use(
    http.get('/v1/connections/ms-team/discover', () =>
      HttpResponse.json({ error: { code: 'CONNECTOR', message: 'Try later' } }, { status: 503 }),
    ),
  );
  const { user } = mountAt('/settings?section=routing&rule=new');
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(screen.getByRole('combobox', { name: 'Channel' })).toBeDisabled();
  expect(screen.queryByRole('textbox', { name: 'Channel id' })).toBeNull();
  server.use(
    http.get('/v1/connections/ms-team/discover', () =>
      HttpResponse.json({ targets: [], details: {} }),
    ),
  );
  await user.click(retry);
  await screen.findByText(/No available channels/);
  await user.click(screen.getByRole('button', { name: 'To a colleague' }));
  expect(await screen.findByText(/Sync the Teams roster/)).toBeVisible();
  expect(screen.getByRole('combobox', { name: 'Person' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Create rule' })).toBeDisabled();
});
