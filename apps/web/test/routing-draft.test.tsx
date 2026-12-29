import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, it, vi } from 'vitest';
import { activityRoutingDraft, routingDraftSearch } from '../src/lib/routing-draft.js';
import { deferredResponse, mountAt, pickSlackTarget } from './render.js';
import { recorded, reset, server } from './server.js';

beforeEach(reset);
const member = '11111111-1111-4111-8111-111111111111';

it('keeps a typed numeric tag as the text it was typed as', () => {
  expect(routingDraftSearch({ tag: 2024, actor_tag: 7, type: 'issue' })).toMatchObject({
    tag: '2024',
    actor_tag: '7',
    type: 'issue',
  });
  expect(routingDraftSearch({ tag: Number.NaN })).not.toHaveProperty('tag');
});
it('keeps literal null filters when saving a shared routing draft', async () => {
  const { user } = mountAt(
    '/settings?section=routing&rule=new&source=github&type=null&tag=null&actor_tag=null',
  );
  expect(await screen.findByLabelText('Activity tag')).toHaveValue('null');
  expect(screen.getByLabelText('Person tag')).toHaveValue('null');
  await pickSlackTarget(user, 'C0WINS');
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.method === 'POST' && r.path === '/v1/routing-rules')?.body,
    ).toMatchObject({
      event_types: ['null'],
      filter: { activity_tags: ['null'], tags: ['null'] },
    }),
  );
});
it('carries each supported field and names every unsupported filter', () => {
  const draft = activityRoutingDraft({
    source: 'github',
    type: 'issue',
    tone: 'negative',
    tag: 'bug',
    actor_tag: 'champion',
    segment: 'seg-1',
    member,
    team: true,
    title: 'help',
    since: '2026-09-01',
    organisation: 'acme',
    reply: true,
  });
  expect(draft.search).toMatchObject({
    source: 'github',
    type: 'issue',
    tone: 'negative',
    tag: 'bug',
    actor_tag: 'champion',
    segment: 'seg-1',
    member,
    team: true,
    uncarried: 'title,date,organisation,needs-a-reply',
  });
  expect(draft.label).toBe('Save as routing rule');
  expect(
    routingDraftSearch({
      source: [],
      segment: null,
      tag: 't'.repeat(257),
      actor_tag: ['tag'],
      type: {},
      tone: 'unknown',
      member: 'invalid',
      team: 'yes',
      uncarried: 'unknown,title',
    }),
  ).toEqual({ uncarried: 'title' });
});
it('names an unclear tone as not carried rather than widening to every tone', () => {
  const draft = activityRoutingDraft({ source: 'github', tone: 'unclear' });
  expect(draft.search).toMatchObject({ source: 'github', uncarried: 'tone' });
  expect(draft.search).not.toHaveProperty('tone');
});
it('calls an empty hand-off New routing rule', async () => {
  mountAt('/activity?title=hello');
  expect(await screen.findByRole('button', { name: 'Send these to Slack…' })).toBeVisible();
});
it('prefills the form and saves supported activity filters in the rule shape', async () => {
  server.use(
    http.get('/v1/activity/tone-summary', () =>
      HttpResponse.json({ threads: 0, by_label: {}, unclear: 0, negative_threads: [] }),
    ),
  );
  const { user } = mountAt(
    `/activity?source=github&type=issue&tone=negative&tag=bug&actor_tag=champion&member=${member}&team=true&title=help&since=2026-09-01&organisation=acme&reply=true`,
  );
  await user.click(await screen.findByRole('button', { name: 'Send these to Slack…' }));
  expect(await screen.findByLabelText('Event type')).toHaveValue('issue');
  expect(screen.getByLabelText('Tone')).toHaveValue('negative');
  expect(screen.getByLabelText('Activity tag')).toHaveValue('bug');
  expect(screen.getByLabelText('Person tag')).toHaveValue('champion');
  expect(await screen.findByDisplayValue('Priya Raghunathan')).toHaveAccessibleName('Member');
  expect(screen.getByLabelText('Leave out my team')).not.toBeChecked();
  expect(screen.getByLabelText('Who')).toHaveValue('everyone');
  expect(screen.getByText(/Not carried into this rule:/)).toHaveTextContent(
    'title, dates, organization, needs a reply',
  );
  await user.type(screen.getByLabelText('Name'), 'Questions');
  await pickSlackTarget(user, 'C0WINS');
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.path === '/v1/routing-rules' && r.method === 'POST')?.body,
    ).toMatchObject({
      source: 'github',
      event_types: ['issue'],
      filter: {
        tone: ['negative'],
        activity_tags: ['bug'],
        tags: ['champion'],
        member,
        not_team: false,
      },
      enabled: false,
    }),
  );
});
// A carried source needs a matching option, or the select would display
// "All sources" over a rule restricted to that source.
it('shows a handed-over source the fixed list does not name', async () => {
  const { user } = mountAt('/settings?section=routing&rule=new&source=discord');
  expect(await screen.findByLabelText('Source')).toHaveValue('discord');
  expect(
    screen.queryByText(/Choose a source, a member, a segment or an organization tag/),
  ).toBeNull();
  await user.type(screen.getByLabelText('Name'), 'Discord');
  await pickSlackTarget(user, 'C0WINS');
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  await waitFor(() =>
    expect(
      recorded.find((r) => r.path === '/v1/routing-rules' && r.method === 'POST')?.body,
    ).toMatchObject({ source: 'discord' }),
  );
});
it('refuses an unknown source carried in a routing draft', async () => {
  const { user } = mountAt('/settings?section=routing&rule=new&source=not-a-source');
  await user.type(await screen.findByLabelText('Name'), 'Unknown source');
  await pickSlackTarget(user, 'C0WINS');
  await user.click(screen.getByRole('button', { name: 'Create rule' }));
  expect(await screen.findByText('Choose a supported activity source.')).toBeVisible();
  // The message sits by the button, so the field it is about has to name it.
  const source = screen.getByLabelText('Source');
  expect(source).toBeInvalid();
  expect(source).toHaveAccessibleDescription('Choose a supported activity source.');
  expect(
    recorded.filter((r) => r.path === '/v1/routing-rules' && r.method === 'POST'),
  ).toHaveLength(0);
  await user.selectOptions(source, 'github');
  expect(source).toBeValid();
  expect(screen.queryByText('Choose a supported activity source.')).toBeNull();
});
it('keeps conflicting segment draft fields visible until the author resolves them', async () => {
  const { user } = mountAt('/activity?segment=seg-1&source=github&tone=negative');
  await user.click(await screen.findByRole('button', { name: 'Send these to Slack…' }));
  expect(await screen.findByLabelText('Segment')).toHaveValue('seg-1');
  expect(screen.getByText(/Rules cannot filter activity by segment/)).toBeVisible();
  const help = screen.getByText('Incompatible conditions');
  const matches = help.matches.bind(help);
  vi.spyOn(help, 'matches').mockImplementation((s) => s === ':focus-visible' || matches(s));
  act(() => help.focus());
  expect(await screen.findByText(/Segment rules watch arrivals and departures/)).toBeVisible();
  await user.keyboard('{Escape}');
  // The source and tone the feed carried stay on screen as conditions.
  expect(screen.getByRole('button', { name: 'Remove condition: On GitHub' })).toBeVisible();
  expect(screen.getByLabelText('Tone')).toHaveValue('negative');
  await user.type(screen.getByLabelText('Name'), 'Draft');
  await pickSlackTarget(user, 'C0WINS');
  expect(screen.getByRole('button', { name: 'Create rule' })).toBeDisabled();
  // Choosing an activity trigger instead leaves the segment behind.
  await user.selectOptions(screen.getByLabelText('Event type'), 'does something on a source');
  expect(screen.queryByLabelText('Segment')).toBeNull();
  expect(screen.getByLabelText('Source')).toHaveValue('github');
  expect(screen.getByRole('button', { name: 'Create rule' })).toBeEnabled();
});
it('does not offer Create for an all-sources rule with neither a member nor a segment', async () => {
  const { user } = mountAt('/settings?section=routing');
  await user.click(await screen.findByRole('button', { name: 'New rule' }));
  await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Everything');
  await pickSlackTarget(user, 'C0WINS');
  expect(screen.getByRole('button', { name: 'Create rule' })).toBeEnabled();
  // A delay narrows the rule but cannot supply a trigger on its own.
  await user.type(screen.getByLabelText('No reply after hours'), '24');
  await user.selectOptions(screen.getByLabelText('Source'), '');
  const create = screen.getByRole('button', { name: 'Create rule' });
  expect(create).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Send a test' })).toBeDisabled();
  expect(create).toHaveAccessibleDescription(
    /Choose a source, a member, a segment or an organization tag/,
  );
  await user.click(screen.getByRole('button', { name: '+ Add condition' }));
  await user.click(screen.getByRole('menuitem', { name: 'Member' }));
  // A search box, not a list of every member: nothing is offered until a name is typed.
  expect(screen.queryByRole('listbox')).toBeNull();
  await user.type(screen.getByRole('combobox', { name: 'Member' }), 'Pri');
  await user.click(await screen.findByRole('option', { name: /Priya/ }));
  expect(screen.getByRole('combobox', { name: 'Member' })).toHaveDisplayValue(/Priya/);
  expect(screen.getByRole('button', { name: 'Create rule' })).toBeEnabled();
  expect(
    screen.queryByText(/Choose a source, a member, a segment or an organization tag/),
  ).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Remove condition: Member' }));
  await user.selectOptions(screen.getByLabelText('Event type'), 'joins or leaves a segment');
  expect(screen.getByRole('button', { name: 'Create rule' })).toBeDisabled();
  await user.selectOptions(await screen.findByLabelText('Segment'), 'seg-1');
  expect(screen.getByRole('button', { name: 'Create rule' })).toBeEnabled();
  expect(
    recorded.filter((r) => r.path === '/v1/routing-rules' && r.method === 'POST'),
  ).toHaveLength(0);
});
it('only offers current matches after late results, empty searches and failed refetches', async () => {
  const { user, queryClient } = mountAt('/settings?section=routing&rule=new');
  await user.click(await screen.findByRole('button', { name: '+ Add condition' }));
  // Start recording after the shell's command palette has mounted.
  const first = deferredResponse();
  const searches: (string | null)[] = [];
  let fail = false;
  server.use(
    http.get('/v1/members', async ({ request }) => {
      const query = new URL(request.url).searchParams.get('query');
      searches.push(query);
      if (query === 'Pat') await first.promise;
      if (fail) return new HttpResponse(null, { status: 503 });
      return HttpResponse.json({
        members: query === 'Patsy' ? [{ memberId: member, name: 'Patsy' }] : [],
      });
    }),
  );
  await user.click(screen.getByRole('menuitem', { name: 'Member' }));
  const box = screen.getByRole('combobox', { name: 'Member' });
  expect(box).toHaveAttribute('aria-expanded', 'false');
  await user.type(box, 'Pat');
  await waitFor(() => expect(searches).toEqual(['Pat']));
  expect(screen.getByText('Searching…')).toBeVisible();
  await user.keyboard('sy');
  const option = await screen.findByRole('option', { name: 'Patsy' });
  first.resolve();
  await waitFor(() => expect(queryClient.isFetching({ queryKey: ['members'] })).toBe(0));
  expect(option).toBeVisible();
  expect(box).toHaveAttribute('aria-activedescendant', option.id);
  fail = true;
  await act(() => queryClient.invalidateQueries({ queryKey: ['members', 'Patsy'] }));
  expect(await screen.findByText('Search unavailable')).toBeVisible();
  expect(box).not.toHaveAttribute('aria-activedescendant');
  await user.keyboard('{Enter}');
  expect(box).toHaveAttribute('aria-expanded', 'true');
  await user.keyboard('{Escape}');
  expect(box).toHaveValue('');
  expect(box).toHaveFocus();
  fail = false;
  await user.keyboard('Nobody');
  expect(await screen.findByText('No members match')).toBeVisible();
  await user.tab();
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(box).not.toHaveFocus();
});

it('drops a member that is not a UUID from the activity URL, and never asks the API with it', async () => {
  const { router } = mountAt('/activity?member=not-a-member&source=github');
  await waitFor(() => expect(recorded.some((r) => r.path === '/v1/activity')).toBe(true));
  // What the screen reads is the route's validated search, not the raw URL.
  const validated = router.state.matches.at(-1)?.search as Record<string, unknown> | undefined;
  expect(validated?.member).toBeUndefined();
  expect(validated).toMatchObject({ source: 'github' });
  for (const r of recorded.filter((r) => r.path === '/v1/activity')) {
    expect(r.search.get('member_id')).toBeNull();
  }
  // A real id is kept, and is what the feed asks about.
  const kept = mountAt(`/activity?member=${member}`);
  await waitFor(() => expect(kept.router.state.matches.at(-1)?.search).toMatchObject({ member }));
  await waitFor(() =>
    expect(
      recorded.some((r) => r.path === '/v1/activity' && r.search.get('member_id') === member),
    ).toBe(true),
  );
});

it('reports first-contribution, excluded-tag and end-date filters the rule form cannot carry', () => {
  const draft = activityRoutingDraft({
    first: true,
    exclude_activity_tag: 'handled',
    until: '2026-10-22',
  });
  expect(draft.search.uncarried?.split(',')).toEqual([
    'date',
    'first-contributions',
    'activity-tag-exclusions',
  ]);
});

it('distinguishes a custom __segment activity from the segment trigger', async () => {
  const { user } = mountAt('/activity?source=generic&type=__segment');
  await user.click(await screen.findByRole('button', { name: 'Send these to Slack…' }));
  const select = await screen.findByLabelText('Event type');
  const trigger = screen.getByRole('option', { name: 'joins or leaves a segment' });
  expect(select).not.toHaveValue(trigger.getAttribute('value'));
  await user.selectOptions(select, trigger);
  expect(await screen.findByLabelText('Segment')).toBeVisible();
});
