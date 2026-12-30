import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it } from 'vitest';
import { plainFailure } from '../src/screens/settings/routing.js';
import { deferredResponse, mountAt, pickSlackTarget } from './render.js';
import { ROUTING_RULES, recorded, reset, server } from './server.js';

beforeEach(reset);

function rule(overrides: Record<string, unknown> = {}) {
  return {
    ...ROUTING_RULES[0],
    destination: {
      kind: 'channel',
      connectionId: 'c1',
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

it('only offers named Slack colleagues and identifies the workspace', async () => {
  const { user } = mountAt('/settings?section=routing&rule=new');
  await user.click(await screen.findByRole('button', { name: 'To a colleague' }));
  await screen.findByRole('option', { name: 'Grace Hopper' });
  expect(screen.queryByText(/Enter a Slack id/i)).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Slack user id' })).toBeNull();
});

it('keeps empty lists name-based and explains staff eligibility', async () => {
  server.use(
    http.get('/v1/connections/:id/discover', () =>
      HttpResponse.json({ targets: [], details: { team: { name: 'Lattice' } } }),
    ),
  );
  const { user } = mountAt('/settings?section=routing&rule=new');
  expect(await screen.findByText('Slack · Lattice')).toBeVisible();
  expect(screen.getByLabelText('Channel')).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'To a colleague' }));
  expect(screen.getByLabelText('Person')).toBeDisabled();
  expect(screen.getByText(/Sync the Slack roster/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Create rule' })).toBeDisabled();
});

it('shows names in saved conditions and keeps their IDs when saving', async () => {
  const tag = '11111111-1111-4111-8111-111111111111';
  const member = '22222222-2222-4222-8222-222222222222';
  serveRule({
    filter: { tags: [tag], member },
    member: { id: member, name: 'Bea Example' },
    referenceLabels: { [tag]: 'Champions' },
  });
  const { user } = await edit();
  expect(screen.getByLabelText('Person tag')).toHaveValue('Champions');
  expect(screen.getByLabelText('Member')).toHaveDisplayValue('Bea Example');
  fireEvent.change(screen.getByLabelText('No reply after hours'), { target: { value: '24' } });
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'PATCH' && r.path.startsWith('/v1/routing-rules/'))?.body,
    ).toEqual({
      expected: { filter: { member, tags: [tag] } },
      filter: { member, tags: [tag], needs_reply: { after_hours: 24 } },
    }),
  );
});

it.each(['channel', 'teammate', 'connection'])(
  'requires saving a changed %s before sending an edited rule test',
  async (change) => {
    serveRule();
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: ['c1', 'conn-other'].map((id) => ({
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
    await waitFor(() => expect(test).toBeEnabled());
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
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
      expected: { name: 'New issues → #support' },
      name: 'Renamed',
    }),
  );
});

it.each(['rename', 'delay', 'conflict'])('preserves concurrent rule edits on %s', async (mode) => {
  const initial = {
    filter: { repo_names: ['acme/old'], tone: ['positive'], needs_reply: { after_hours: 2 } },
    eventTypes: ['issue'],
  };
  serveRule(initial);
  const { user, queryClient } = await edit();
  if (mode === 'rename')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New name' } });
  else fireEvent.change(screen.getByLabelText('No reply after hours'), { target: { value: '12' } });
  const filter = {
    repo_names: ['acme/new'],
    tone: ['negative'],
    needs_reply: { after_hours: mode === 'conflict' ? 6 : 2 },
  };
  serveRule({ filter, eventTypes: ['pull_request'] });
  await act(() => queryClient.refetchQueries({ queryKey: ['routing-rules'] }));
  await waitFor(() =>
    expect(queryClient.getQueryData(['routing-rules'])).toMatchObject({ rules: [{ filter }] }),
  );
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  const patch = () => recorded.find((r) => r.method === 'PATCH');
  if (mode === 'conflict') {
    expect(await screen.findByText(/rule changed while you were editing/)).toBeVisible();
    expect(screen.getByLabelText('No reply after hours')).toHaveValue(12);
    expect(patch()).toBeUndefined();
  } else {
    await waitFor(() =>
      expect(patch()?.body).toEqual(
        mode === 'rename'
          ? { name: 'New name', expected: { name: 'New issues → #support' } }
          : { expected: { filter }, filter: { ...filter, needs_reply: { after_hours: 12 } } },
      ),
    );
  }
});

it('freezes delay and condition removals while saving', async () => {
  const gate = deferredResponse();
  serveRule({
    filter: { tone: ['positive'], tags: ['Customers'], needs_reply: { after_hours: 2 } },
  });
  server.use(
    http.patch('/v1/routing-rules/:id', async () => {
      await gate.promise;
      return HttpResponse.json(rule());
    }),
  );
  const { user } = await edit();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New name' } });
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  try {
    await screen.findByRole('button', { name: 'Saving…' });
    expect(screen.getByLabelText('No reply after hours')).toBeDisabled();
    for (const label of ['Tone', 'Person tag'])
      expect(screen.getByRole('button', { name: `Remove condition: ${label}` })).toBeDisabled();
  } finally {
    gate.resolve();
  }
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit rule' })).toBeNull());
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
  expect(screen.getByRole('menuitem', { name: 'Activity tag' })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('menu')).toBeNull();
  expect(dialog).toBeVisible();
  expect(add).toHaveFocus();
  await user.tab();
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
});

it('allows editing but blocks a test on a saved rule when discovery fails', async () => {
  server.use(http.get('/v1/connections/:id/discover', () => HttpResponse.error()));
  await edit();
  expect(await screen.findByText(/Could not read the Slack channels/)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Send a test' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
});

it('blocks a sample if the workspace cannot be verified', async () => {
  server.use(http.get('/v1/connections/:id/discover', () => HttpResponse.error()));
  const { user } = mountAt('/settings?section=routing');
  await user.click(
    await screen.findByRole('button', { name: 'Actions for New issues → #support' }),
  );
  await user.click(screen.getByRole('menuitem', { name: 'Send a test message' }));
  expect(await screen.findByText(/Could not verify the destination/)).toBeVisible();
  expect(screen.getByRole('button', { name: /Send sample/ })).toBeDisabled();
  expect(recorded.some((r) => r.path.endsWith('/test'))).toBe(false);
});

it('distinguishes a saved colleague from a confirmed match on a partial roster', async () => {
  serveRule({
    destination: { kind: 'user', connectionId: 'c1', userId: 'U0MISSING', userName: 'Pat Example' },
  });
  const { user } = mountAt('/settings?section=routing');
  await user.click(
    await screen.findByRole('button', { name: 'Actions for New issues → #support' }),
  );
  await user.click(screen.getByRole('menuitem', { name: 'Send a test message' }));
  const dialog = await screen.findByRole('dialog', { name: 'Send a sample card?' });
  expect(await within(dialog).findByText(/could not verify this colleague/)).toBeVisible();
  expect(dialog).toHaveTextContent('DM · Pat Example');
  expect(dialog).not.toHaveTextContent(/U0MISSING|will be skipped/);
});

it.each([true, false])(
  'confirms a sample against the current channel list (listed=%s)',
  async (listed) => {
    if (!listed)
      server.use(
        http.get('/v1/connections/:id/discover', () =>
          HttpResponse.json({
            connectionId: 'c1',
            targets: [{ kind: 'channel', id: 'C0WINS', name: 'wins', selectable: true }],
            details: { team: { name: 'Lattice' } },
          }),
        ),
      );
    const { user } = mountAt('/settings?section=routing');
    await user.click(
      await screen.findByRole('button', { name: 'Actions for New issues → #support' }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Send a test message' }));
    const dialog = await screen.findByRole('dialog', { name: 'Send a sample card?' });
    await within(dialog).findByText('Slack · Lattice');
    expect(dialog).toHaveTextContent('#support');
    if (listed) expect(dialog).not.toHaveTextContent(/not in the current Slack list/);
    else expect(dialog).toHaveTextContent(/This channel is not in the current Slack list/);
  },
);

it.each(['escape', 'selection'])('restores row menu focus on %s', async (dismiss) => {
  const { user } = mountAt('/settings?section=routing');
  const more = await screen.findByRole('button', {
    name: 'Actions for New issues → #support',
  });
  await user.click(more);
  const item = screen.getByRole('menuitem', { name: 'Send a test message' });
  item.focus();
  await user.keyboard(dismiss === 'escape' ? '{Escape}' : '{Enter}');
  expect(screen.queryByRole('menu')).toBeNull();
  if (dismiss === 'escape') expect(more).toHaveFocus();
  else {
    expect(await screen.findByRole('dialog', { name: 'Send a sample card?' })).toHaveTextContent(
      '#support',
    );
    expect(recorded.some((r) => r.path.endsWith('/test'))).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(more).toHaveFocus());
  }
});

it.each([false, true])('recovers outside focus on Tab (shift=%s)', async (shift) => {
  const { user } = mountAt('/settings?section=routing');
  const opener = await screen.findByRole('button', { name: 'New rule' });
  await user.click(opener);
  const dialog = await screen.findByRole('dialog', { name: 'New rule' });
  await pickSlackTarget(user, 'C0WINS');
  opener.focus();
  await user.tab({ shift });
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
  expect(
    shift
      ? within(dialog).getByRole('button', { name: 'Create rule' })
      : within(dialog).getByRole('button', { name: 'Close dialog' }),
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
  await user.clear(screen.getByLabelText('Name'));
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
      expected: { name: 'New issues → #support' },
      name: expect.stringContaining(` ${present} →`),
    }),
  );
});

it('names a new one-way segment rule after its actual direction', async () => {
  const { user } = mountAt('/settings?section=routing&rule=new&segment=seg-1&type=segment.left');
  await pickSlackTarget(user, 'C0WINS');
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({
      name: 'Champions leaves → #wins',
      event_types: ['segment.left'],
    }),
  );
});

it('switches from Slack to Microsoft Teams and posts the discovered Teams channel ID', async () => {
  const channel = '19:engineering@thread.tacv2';
  server.use(
    http.get('/v1/connections', () =>
      HttpResponse.json({
        connections: [
          { id: 'c1', name: 'Company', kind: 'slack', connector: 'slack' },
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
  expect(screen.getByText('Teams · via Engineering')).toBeVisible();
  expect(screen.getByText(/Team name unavailable/)).toBeVisible();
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

it.each(['member', 'segment'])(
  'creates Teams notifications for a signed-in teammate on a %s',
  async (kind) => {
    serveTeams();
    const { user } = mountAt(kind === 'member' ? '/members/mem-1' : '/segments?open=seg-1');
    if (kind === 'member') {
      await user.click(await screen.findByRole('button', { name: 'Notify me' }));
      await user.click(await screen.findByRole('button', { name: 'Follow' }));
    } else {
      await user.click(await screen.findByRole('button', { name: 'Use this segment' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Notify me' }));
      await user.click(await screen.findByRole('button', { name: 'Notify me' }));
    }
    await waitFor(() =>
      expect(
        recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
      ).toMatchObject({
        destination_connection_id: 'ms-team',
        destination_user_email: 'ada@lattice.com',
        ...(kind === 'segment'
          ? { event_types: ['segment.entered', 'segment.left'], filter: { segment: 'seg-1' } }
          : { filter: { member: 'mem-1' } }),
      }),
    );
  },
);

it('explains an identity mismatch without asking for extra permissions', async () => {
  serveTeams();
  server.use(
    http.post('/v1/routing-rules', () =>
      HttpResponse.json(
        {
          error: {
            code: 'USAGE',
            message: 'No matching staff account on this connection. Sync the roster.',
          },
        },
        { status: 400 },
      ),
    ),
  );
  const { user } = mountAt('/members/mem-1');
  await user.click(await screen.findByRole('button', { name: 'Notify me' }));
  await user.click(await screen.findByRole('button', { name: 'Follow' }));
  expect(await screen.findByText(/No matching staff account/)).toBeVisible();
  expect(screen.queryByText('Grant scope')).toBeNull();
});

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

it('offers an edit for a DM skipped because the colleague is no longer in the roster', () => {
  expect(
    plainFailure(
      'This account is missing from the synced roster. Sync the connection and choose a staff member.',
    ),
  ).toEqual({ text: expect.stringMatching(/not in the synced roster/), fix: 'edit' });
  expect(
    plainFailure('Slack user U0ABC is not anybody this workspace has ingested, so ocmgr cannot'),
  ).toMatchObject({ fix: 'edit' });
});

it.each(['order,paid', `order.${'a'.repeat(251)}`])(
  'keeps a custom activity type intact when creating a rule (case %#)',
  async (type) => {
    const { user } = mountAt(`/activity?source=generic&type=${encodeURIComponent(type)}`);
    await user.click(await screen.findByRole('button', { name: 'Send these to Slack…' }));
    await user.type(await screen.findByLabelText('Name'), 'Payments');
    await pickSlackTarget(user, 'C0WINS');
    await user.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() =>
      expect(
        recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
      ).toMatchObject({ event_types: [type] }),
    );
  },
);

it('preserves custom event names when editing an existing activity rule', async () => {
  const eventTypes = ['order,paid', 'segment.synced', ' custom '];
  serveRule({ source: 'generic', eventTypes });
  const { user } = await edit();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Orders' } });
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toEqual({
      expected: { name: 'New issues → #support' },
      name: 'Orders',
    }),
  );
});

it('still accepts a comma-separated list when typing types for CSV activity', async () => {
  serveRule({ source: 'csv', eventTypes: ['old'] });
  const { user } = await edit();
  const types = screen.getByLabelText('Event type');
  await user.clear(types);
  await user.type(types, 'one, two');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() =>
    expect(recorded.find((r) => r.method === 'PATCH')?.body).toMatchObject({
      event_types: ['one', 'two'],
    }),
  );
});

it('keeps a saved condition in place while retyping until explicitly removed', async () => {
  serveRule({ filter: { tags: ['Champions'] } });
  const { user } = await edit();
  const input = screen.getByLabelText('Person tag');
  await user.clear(input);
  expect(input).toHaveFocus();
  await user.type(input, 'Partners');
  expect(input).toHaveValue('Partners');
  await user.click(screen.getByRole('button', { name: 'Remove condition: Person tag' }));
  expect(screen.queryByLabelText('Person tag')).toBeNull();
});
