/** Faults found walking every section of the docs in the browser on 28 December 2026. */
import { SEGMENT_FIELDS } from '@ocmgr/core';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoutingRule } from '../src/api/client.js';
import { eventVerb, SOURCE_TYPES, typeOptions } from '../src/lib/activity-types.js';
import { activityRoutingDraft } from '../src/lib/routing-draft.js';
import { FieldPicker } from '../src/screens/FilterBuilder.js';
import { presentVerb, ruleSentence } from '../src/screens/settings/routing.js';
import { mountAt } from './render.js';
import { MEMBER, recorded, reset, server, setAuth } from './server.js';
import { SOURCE_FIXTURES } from './source-fixtures.js';

beforeEach(reset);

const EVENT = {
  id: 'one',
  ref: 'one',
  memberId: 'm1',
  identityId: 'i1',
  actor: 'github:ada',
  source: 'github',
  type: 'issue',
  occurredAt: '2026-09-24T00:00:00Z',
  tags: [] as string[],
};
const serveActivity = (events: (typeof EVENT)[]) =>
  server.use(
    http.get('/v1/activity', () => HttpResponse.json({ events, limit: 25, total: events.length })),
  );

describe('a viewer is offered only what a viewer can do', () => {
  beforeEach(() => setAuth({ role: 'viewer' }));

  it('leaves the export and row selection off Members', async () => {
    mountAt('/members');
    await screen.findByRole('link', { name: /Priya Raghunathan/ });
    expect(screen.queryByText('Export')).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /^Select / })).toBeNull();
  });

  it('shows activity tags without a way to remove them', async () => {
    serveActivity([{ ...EVENT, tags: ['feedback'] }]);
    mountAt('/activity?view=all');
    expect(await screen.findByText('feedback')).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Remove activity tag/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /^Select / })).toBeNull();
  });
});

it('offers no notification settings a viewer could not save', async () => {
  setAuth({ role: 'viewer', workflows: true, attentionAlerts: true });
  mountAt('/attention?preferences=true');
  expect(await screen.findByText(/not set up notifications/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Save preferences' })).toBeNull();
});

describe('the reserved team tag', () => {
  it.each([
    ['member', 0],
    ['owner', 1],
  ] as const)('comes off a profile for an owner only (%s)', async (role, buttons) => {
    setAuth({ role });
    server.use(
      http.get('/v1/members/:id', () =>
        HttpResponse.json({ ...MEMBER, tags: ['team', 'speaker'] }),
      ),
    );
    mountAt(`/members/${MEMBER.memberId}`);
    expect(await screen.findByRole('button', { name: 'Remove tag speaker' })).toBeVisible();
    expect(screen.queryAllByRole('button', { name: 'Remove tag team' })).toHaveLength(buttons);
  });

  it('is not offered to a member in the bulk Tag menu', async () => {
    setAuth({ role: 'member' });
    const { user } = mountAt('/segments?open=seg-1');
    await user.click(await screen.findByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    const bar = screen.getByRole('region', { name: 'Bulk actions' });
    await user.click(within(bar).getByRole('button', { name: 'Tag' }));
    expect(await screen.findByRole('menuitem', { name: 'speaker' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'team' })).toBeNull();
  });
});

it.each(['/segments?open=seg-1', '/members'])(
  'takes off only a tag that exists when Enter is pressed (%s)',
  async (path) => {
    const { user } = mountAt(path);
    await user.click(await screen.findByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    await user.click(await screen.findByRole('button', { name: 'Tag' }));
    await user.click(screen.getByRole('checkbox', { name: 'Take the tag off instead' }));
    const name = screen.getByRole('textbox', { name: 'Tag to take off' });
    await user.type(name, 'nothing like it{Enter}');
    expect(await screen.findByText('No tag has that name.')).toBeVisible();
    await user.keyboard('{Enter}');
    expect(recorded.some((r) => r.path.endsWith('/members') && r.method === 'POST')).toBe(false);
    await user.clear(name);
    await user.type(name, 'Speaker');
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(recorded.find((r) => r.path === '/v1/tags/speaker/members')?.body).toMatchObject({
        remove: true,
      }),
    );
  },
);

describe('taking off a tag that the first page of matches leaves out', () => {
  const names = Array.from({ length: 200 }, (_, n) => `a${String(n).padStart(3, '0')}-vip`);
  const openMenu = async (path: string) => {
    const { user } = mountAt(path);
    await user.click(await screen.findByRole('checkbox', { name: 'Select Priya Raghunathan' }));
    await user.click(await screen.findByRole('button', { name: 'Tag' }));
    await user.click(screen.getByRole('checkbox', { name: 'Take the tag off instead' }));
    return { user, name: screen.getByRole('textbox', { name: 'Tag to take off' }) };
  };

  it.each(['/segments?open=seg-1', '/members'])('sends the name as typed (%s)', async (path) => {
    server.use(
      http.get('/v1/tags', () =>
        HttpResponse.json({
          tags: names.map((name) => ({ id: name, name, entityTypes: ['contact'], memberCount: 1 })),
          total: 201,
          limit: 200,
        }),
      ),
    );
    const { user, name } = await openMenu(path);
    await user.type(name, 'vip{Enter}');
    await waitFor(() =>
      expect(recorded.find((r) => r.path === '/v1/tags/vip/members')?.body).toMatchObject({
        remove: true,
      }),
    );
  });

  it.each(['/segments?open=seg-1', '/members'])(
    'tells a member that team is an owner’s (%s)',
    async (path) => {
      setAuth({ role: 'member' });
      const { user, name } = await openMenu(path);
      await user.type(name, 'Team{Enter}');
      expect(
        await screen.findByText('Only an owner can add or remove the team tag.'),
      ).toBeVisible();
      await user.click(screen.getByRole('checkbox', { name: 'Take the tag off instead' }));
      await user.type(screen.getByRole('textbox', { name: 'New tag' }), '{Enter}');
      expect(recorded.some((r) => /^\/v1\/tags\/.+\/members$/.test(r.path))).toBe(false);
    },
  );
});

describe('Enter in the Tag menu while the search still runs', () => {
  const servePeople = (ids: string[]) =>
    server.use(
      http.get('/v1/members', () =>
        HttpResponse.json({
          members: ids.map((id) => ({
            ...MEMBER,
            memberId: id,
            name: `Person ${id}`,
            activityCount: 1,
            customFields: undefined,
          })),
          total: ids.length,
          limit: 25,
          sort: 'last_seen',
        }),
      ),
    );
  const start = async (path: string) => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    servePeople(['one', 'two']);
    server.use(
      http.get('/v1/tags', async ({ request }) => {
        const query = new URL(request.url).searchParams.get('query');
        if (query !== 'vip') return HttpResponse.json({ tags: [], total: 0, limit: 200 });
        await held;
        const tags = [{ id: 'vip', name: 'vip', entityTypes: ['contact'], memberCount: 2 }];
        return HttpResponse.json({ tags, total: 1, limit: 200 });
      }),
    );
    const { user, queryClient } = mountAt(path);
    await user.click(await screen.findByRole('checkbox', { name: 'Select Person one' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Person two' }));
    await user.click(screen.getByRole('button', { name: 'Tag' }));
    await user.click(screen.getByRole('checkbox', { name: 'Take the tag off instead' }));
    await user.type(screen.getByRole('textbox', { name: 'Tag to take off' }), 'vip{Enter}');
    return { user, queryClient, answer };
  };
  const sent = () => recorded.filter((r) => r.path === '/v1/tags/vip/members');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const paths = ['/segments?open=seg-1', '/members'];

  it.each(paths)('sends one request for two presses (%s)', async (path) => {
    const { user, answer } = await start(path);
    await user.keyboard('{Enter}');
    expect(sent()).toHaveLength(0);
    answer();
    await waitFor(() => expect(sent()).toHaveLength(1));
    await settle();
    expect(sent()).toHaveLength(1);
  });

  it.each(paths)('drops it when the menu goes back to adding (%s)', async (path) => {
    const { user, answer } = await start(path);
    await user.click(screen.getByRole('checkbox', { name: 'Take the tag off instead' }));
    answer();
    expect(await screen.findByRole('menuitem', { name: 'vip' })).toBeVisible();
    await settle();
    expect(sent()).toHaveLength(0);
  });

  it('drops it when it becomes a preview', async () => {
    const { answer } = await start('/segments?open=seg-1');
    // Not a click, which would close the menu first.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Preview changes' }));
    answer();
    expect(await screen.findByRole('menuitem', { name: 'vip' })).toBeVisible();
    await settle();
    expect(sent()).toHaveLength(0);
  });

  it.each(paths)('asks anew in a menu closed and opened again (%s)', async (path) => {
    const { user, answer } = await start(path);
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Tag' }));
    await user.type(screen.getByRole('textbox', { name: 'Tag to take off' }), '{Enter}');
    answer();
    await waitFor(() => expect(sent()).toHaveLength(1));
    await settle();
    expect(sent()).toHaveLength(1);
  });

  it.each(paths)('drops it when somebody ticked leaves the list (%s)', async (path) => {
    const { queryClient, answer } = await start(path);
    servePeople(['one']);
    void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] !== 'tags' });
    await waitFor(() =>
      expect(screen.getByTestId('selection-count')).toHaveTextContent('1 selected'),
    );
    // Clearing these would turn the rest of the name into a tag to add.
    expect(screen.getByRole('textbox', { name: 'Tag to take off' })).toHaveValue('vip');
    answer();
    expect(await screen.findByRole('menuitem', { name: 'vip' })).toBeVisible();
    await settle();
    expect(sent()).toHaveLength(0);
  });
});

it.each(['/members', '/segments?open=seg-1', '/organisations/domain:acme.io?tab=people'])(
  'forgets a ticked person once they have left the list (%s)',
  async (path) => {
    const serve = (ids: string[]) =>
      server.use(
        http.get('/v1/members', () =>
          HttpResponse.json({
            members: ids.map((id) => ({
              ...MEMBER,
              memberId: id,
              name: `Person ${id}`,
              activityCount: 1,
              customFields: undefined,
            })),
            total: ids.length,
            limit: 25,
            sort: 'last_seen',
          }),
        ),
      );
    serve(['one', 'two']);
    const { user, queryClient } = mountAt(path);
    await user.click(await screen.findByRole('checkbox', { name: 'Select Person one' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Person two' }));
    expect(screen.getByTestId('selection-count')).toHaveTextContent('2 selected');
    serve(['one']);
    await queryClient.invalidateQueries();
    await waitFor(() =>
      expect(screen.getByTestId('selection-count')).toHaveTextContent('1 selected'),
    );
  },
);

it('forgets a ticked activity once it has left the list', async () => {
  serveActivity([EVENT, { ...EVENT, id: 'two', occurredAt: '2026-09-20T00:00:00Z' }]);
  const { user, queryClient } = mountAt('/activity?view=all');
  await user.click(await screen.findByRole('checkbox', { name: 'Select activity one' }));
  await user.click(screen.getByRole('checkbox', { name: 'Select activity two' }));
  expect(screen.getByText('2 selected')).toBeVisible();
  serveActivity([EVENT]);
  await queryClient.invalidateQueries();
  expect(await screen.findByText('1 selected')).toBeVisible();
});

it('keeps the export and row selection on Members for somebody who can write', async () => {
  setAuth({ role: 'member' });
  mountAt('/members');
  await screen.findByRole('link', { name: /Priya Raghunathan/ });
  expect(screen.getByText('Export')).toBeVisible();
  expect(screen.getByRole('checkbox', { name: 'Select everyone on this page' })).toBeVisible();
});

it('names Tightknit in a saved rule for one of its events', () => {
  const sentence = (type: string) =>
    ruleSentence({ filter: {}, eventTypes: [type], source: 'generic' } as unknown as RoutingRule);
  expect(sentence('tightknit.event_registered')).toContain('(Tightknit)');
  expect(sentence('event_registered')).not.toContain('Tightknit');
});

describe('the source that holds activity added by hand', () => {
  const generic = SOURCE_FIXTURES.find((c) => c.id === 'c-generic');
  const serve = (config: Record<string, unknown>) =>
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({ connections: [{ ...generic, name: 'Manual' }] }),
      ),
      http.get('/v1/connections/:id', () =>
        HttpResponse.json({
          id: 'c-generic',
          kind: 'generic',
          name: 'Manual',
          credentials: [],
          config,
          status: 'active',
          auth: { kind: 'none' },
          inbound: { last24h: 0, failed: 0, lastReceivedAt: null, lastProcessedAt: null },
        }),
      ),
    );

  it('has no webhook address to set up', async () => {
    serve({ manual: true });
    mountAt('/sources/c-generic');
    await screen.findByRole('link', { name: /setup guide/ });
    expect(screen.queryByRole('button', { name: 'Get URL' })).toBeNull();
  });

  it.each([
    [{ manual: true }, false],
    [{ mapping: 'generic-users-activities' }, true],
  ])(
    'offers Webhook URL on Sources by its settings, not its name (%j)',
    async (config, offered) => {
      serve(config);
      const { user } = mountAt('/sources');
      await user.click(await screen.findByRole('button', { name: /Manual/ }));
      expect(await screen.findByRole('menuitem', { name: 'Verify' })).toBeVisible();
      if (offered)
        expect(await screen.findByRole('menuitem', { name: 'Webhook URL' })).toBeVisible();
      else expect(screen.queryByRole('menuitem', { name: 'Webhook URL' })).toBeNull();
    },
  );

  it('keeps the address of a push source somebody named Manual', async () => {
    serve({ mapping: 'generic-users-activities' });
    mountAt('/sources/c-generic');
    expect(await screen.findByRole('button', { name: 'Get URL' })).toBeVisible();
  });
});

describe('the condition picker', () => {
  const open = async () => {
    const onPick = vi.fn();
    const submit = vi.fn((event: Event) => event.preventDefault());
    const user = userEvent.setup();
    render(
      <form onSubmit={(event) => submit(event.nativeEvent)}>
        <FieldPicker fields={SEGMENT_FIELDS} onPick={onPick} />
      </form>,
    );
    await user.click(screen.getByRole('button', { name: '+ Condition' }));
    return { onPick, submit, user };
  };

  it('takes the first match on Enter without submitting the form around it', async () => {
    const { onPick, submit, user } = await open();
    await user.type(screen.getByLabelText('Search filters'), 'last seen{Enter}');
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: 'contact.last_seen' }));
    expect(submit).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves Enter to an input method that is still composing', async () => {
    const { onPick, user } = await open();
    const input = screen.getByLabelText('Search filters');
    await user.type(input, 'last seen');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeVisible();
  });

  it('picks nothing on Enter in an empty search', async () => {
    const { onPick, submit, user } = await open();
    await user.type(screen.getByLabelText('Search filters'), '{Enter}');
    expect(onPick).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('counts what the search leaves, and forgets the search when closed', async () => {
    const { user } = await open();
    await user.type(screen.getByLabelText('Search filters'), 'zzz');
    expect(within(screen.getByRole('dialog')).getByText('Contacts · 0')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: '+ Condition' }));
    expect(screen.getByLabelText('Search filters')).toHaveValue('');
  });
});

describe('activity types in words', () => {
  const types = [...new Set(Object.values(SOURCE_TYPES).flat())];

  it('never offers two types under one label', () => {
    for (const sources of [['generic'], ['generic', 'luma', 'bevy', 'slack']]) {
      const labels = typeOptions(sources).map((o) => o.label);
      expect(labels.filter((label, i) => labels.indexOf(label) !== i)).toEqual([]);
    }
  });

  it.each(types)('has a phrase for %s in the feed and in a rule', (type) => {
    expect(eventVerb(type)).not.toContain('.');
    expect(presentVerb(type)).not.toMatch(/ event$/.test(eventVerb(type)) ? /^has / : / event$/);
  });
});

it('names Tightknit where the Push API offers two types in the same words', async () => {
  mountAt('/settings?section=routing&rule=new&source=generic');
  const options = await screen.findAllByRole('option', { name: /event/ });
  const labels = options.map((o) => o.textContent);
  expect(labels.filter((label, i) => labels.indexOf(label) !== i)).toEqual([]);
  expect(labels.some((label) => label?.endsWith('(Tightknit)'))).toBe(true);
});

it('tells contributions only from other events only', () => {
  const uncarried = (value: boolean) =>
    activityRoutingDraft({ is_contribution: value }).search.uncarried;
  expect(uncarried(true)).toBe('contribution-filter');
  expect(uncarried(false)).toBe('other-events-filter');
});

it('names the filters a rule cannot hold in words', async () => {
  mountAt('/settings?section=routing&rule=new&uncarried=needs-a-reply,contribution-filter');
  expect(
    await screen.findByText(/Not carried into this rule: needs a reply, contributions only\./),
  ).toBeVisible();
});

it('counts the other tabs from Milestones & events', async () => {
  setAuth({ workflows: true });
  mountAt('/activity?view=milestones');
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /^Needs a reply \d/ })).toBeVisible(),
  );
  expect(screen.getByRole('button', { name: /^First contributions \d/ })).toBeVisible();
});
