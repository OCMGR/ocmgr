/**
 * The screens, tested on their promises rather than their markup.
 *
 * The promises:
 *
 * 1. **Titles, never summaries.** The feed shows the name of the thing and no
 *    paraphrase of anything said in it, because there is nothing to paraphrase
 *    — ocmgr does not store message text (ADR 0007).
 * 2. **Employee counts only from enrichment.** An organisation with no
 *    `employees` shows no headcount at all, never one worked back from its
 *    member count.
 * 3. **"Team member" is a setting.** The default on Members and Activity is the
 *    community *without* the workspace's own staff, and the request says so —
 *    `team=false` on the wire, not a filter applied after the fact.
 *
 * Plus the two things a table gets wrong quietly: the filters have to be in the
 * URL (so a filtered list is a link), and the columns picker has to survive a
 * remount (so it is a preference rather than a decoration).
 */
import { createBrowserHistory } from '@tanstack/react-router';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { decodeFilter } from '../src/lib/filter-url.js';
import { accountsShown } from '../src/screens/Members.js';
import { deferredResponse, mountAt, pickSlackTarget } from './render.js';
import { MEMBER, MEMBER_REVIEW, ROUTING_RULES, recorded, reset, server } from './server.js';

const requestsTo = (path: string) => recorded.filter((r) => r.path === path);

/**
 * The table's own request, not the ⌘K palette's.
 *
 * Both read `/v1/members`; only the table asks for the extra columns, so
 * `include` tells them apart. Otherwise assertions could read whichever
 * request happens to land last.
 */
const tableRequests = () => requestsTo('/v1/members').filter((r) => r.search.has('include'));

beforeEach(() => {
  reset();
  try {
    globalThis.localStorage?.clear();
  } catch {
    // Some environments refuse; the tests that need it will say so.
  }
});

describe('Members', () => {
  it('counts people, not accounts, and leaves the team out by default', async () => {
    mountAt('/members');
    // The header's number is the community's, and the request that produced it
    // said so rather than the screen filtering afterwards.
    await screen.findByText('Priya Raghunathan');
    expect(tableRequests().at(-1)?.search.get('team')).toBe('false');
    expect(await screen.findByTestId('page-summary')).toHaveTextContent('1 person');
  });

  it('shows the matcher’s open proposal on the row, not only in the queue', async () => {
    mountAt('/members');
    // "+1 to review" is the whole argument for putting review on this screen.
    expect(await screen.findByRole('button', { name: '1 possible duplicate' })).toBeVisible();
  });

  /*
   * The 200px Accounts column fits whole chips until the next would exceed
   * its width, then shows a count. The matcher's proposal reserves its width
   * first because it asks for a decision.
   */
  describe('the Accounts column', () => {
    it('counts what it cannot fit rather than clipping it', async () => {
      const { server, http, HttpResponse } = await import('./failing.js');
      server.use(
        http.get('/v1/members', () =>
          HttpResponse.json({
            members: [
              {
                ...MEMBER,
                accounts: [
                  { identityId: 'id-a', source: 'slack', externalId: 'priya.r' },
                  { identityId: 'id-b', source: 'github', externalId: 'priyar' },
                  { identityId: 'id-c', source: 'discourse', externalId: 'priya' },
                  { identityId: 'id-d', source: 'csv', externalId: 'p***@lattice.com' },
                ],
                pendingReview: 0,
              },
            ],
            total: 1,
            limit: 25,
            sort: 'last_seen',
          }),
        ),
      );
      mountAt('/members');
      const row = (await screen.findByText('Priya Raghunathan')).closest('tr') as HTMLElement;
      const cell = row.querySelector('[data-source-list]') as HTMLElement;
      // The measured lane also reserves the overflow count. Sizing copies
      // are hidden from readers; only the complete visible chips count.
      const visible = [...cell.children].filter(
        (element) => element.getAttribute('aria-hidden') !== 'true',
      );
      expect(visible.map((element) => element.textContent)).toEqual(['Slack', 'GitHub', '+2']);
      for (const element of visible) expect(element).toBeVisible();
      expect(visible.at(-1)).toHaveAttribute('title', 'Slack, GitHub, Discourse, CSV import');
    });

    it('drops an account chip before it drops the proposal', () => {
      // Three sources and an open proposal: the proposal is reserved out of
      // the width first, so what gives way is the sources behind the count.
      const labels = ['Slack', 'GitHub', 'Discourse'];
      expect(accountsShown(labels, 0)).toBe(2);
      expect(accountsShown(labels, 1)).toBe(1);
      // One chip always survives, however little room is left.
      expect(accountsShown(labels, 12)).toBe(1);
      // A row that already fitted is untouched.
      expect(accountsShown(['Slack', 'GitHub'], 0)).toBe(2);
    });

    /*
     * The count is `+` and the number hidden; one chip always survives, so ten
     * accounts need at most `+9`, never `+10`. A third character would
     * drop a chip that fits within this cell's 26-unit budget.
     */
    it('reserves the count it draws, not one for the chip it is showing', () => {
      const ten = [
        'X',
        'Y',
        'DEV',
        'Slack',
        'GitHub',
        'Discourse',
        'Meetup',
        'Reddit',
        'Circle',
        'Flarum',
      ];
      expect(accountsShown(ten, 0)).toBe(3);
      // Which is the same arithmetic from the other end: `+7` is what the row
      // says, and these labels plus their icons use 26 units of a 26-unit
      // budget.
      const drawn = ten.slice(0, 3).reduce((total, label) => total + label.length + 6, 0);
      expect(drawn + `+${ten.length - 3}`.length + 1).toBe(26);
    });
  });

  it('draws twelve bars whatever the data says, so a bar means its own week', async () => {
    mountAt('/members');
    const histogram = await screen.findByRole('img', { name: /events over twelve weeks/ });
    expect(histogram.children).toHaveLength(12);
  });

  it('puts every filter in the URL, so a filtered list is a link', async () => {
    const { user, router } = mountAt('/members');
    await user.click(await screen.findByRole('button', { name: 'Community' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ team: true }));
    await waitFor(() => {
      expect(tableRequests().at(-1)?.search.get('team')).toBe('all');
    });
  });

  it('asks the server to sort, rather than sorting the page it happens to hold', async () => {
    const { user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await user.click(screen.getByRole('button', { name: /Most active first/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Name, A–Z' }));
    await waitFor(() => expect(tableRequests().at(-1)?.search.get('sort')).toBe('name'));
  });

  it('remembers a hidden column across a remount, and only for this browser', async () => {
    const first = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    await first.user.click(screen.getByRole('button', { name: 'Columns' }));
    await first.user.click(await screen.findByRole('menuitemcheckbox', { name: 'Labels' }));
    await waitFor(() => expect(screen.queryByText('champion')).toBeNull());
    first.unmount();

    mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    expect(screen.queryByText('champion')).toBeNull();
    // Nothing about the choice went to the server: it is a preference.
    expect(recorded.some((r) => r.method === 'PATCH')).toBe(false);
  });

  it('stops asking for a column that has been turned off', async () => {
    const { user } = mountAt('/members');
    await screen.findByText('Priya Raghunathan');
    expect(tableRequests().at(-1)?.search.get('include')).toContain('activity');

    await user.click(screen.getByRole('button', { name: 'Columns' }));
    await user.click(await screen.findByRole('menuitemcheckbox', { name: 'Activity · 12 weeks' }));

    // The twelve-week histogram is a grouped scan on the server. Hiding the
    // column has to stop it being computed, not just stop it being drawn.
    await waitFor(() => {
      const include = tableRequests().at(-1)?.search.get('include') ?? '';
      expect(include).not.toContain('activity');
      expect(include).toContain('title');
    });
  });

  it('tells somebody with filters on to take one off, not to connect a source', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/members', () =>
        HttpResponse.json({ members: [], total: 0, limit: 25, sort: 'most_active' }),
      ),
    );
    // Team included with a tag is still a filtered list; an empty answer must
    // not tell somebody to import data that the workspace already holds.
    mountAt('/members?team=true&tag=champion');
    expect(await screen.findByText(/Take one off, or search for a name/)).toBeVisible();
    expect(screen.queryByText(/No members yet/)).toBeNull();
  });

  it('holds the header line back until both of its numbers have arrived', async () => {
    const { server, http } = await import('./failing.js');
    // Stats answers; the table does not. The line must not appear saying "0
    // people", which is a number somebody could read out in a meeting.
    server.use(http.get('/v1/members', () => new Promise(() => {})));
    mountAt('/members');
    await screen.findByRole('button', { name: 'Columns' });
    expect(screen.queryByTestId('page-summary')).toBeNull();
  });

  it('exports what is on screen, through the browser rather than the bundle', async () => {
    mountAt('/members?seen=90');
    const link = await screen.findByRole('link', { name: 'Export' });
    const href = link.getAttribute('href') ?? '';
    expect(href).toContain('/v1/export?');
    expect(href).toContain('team=false');
    const search = new URL(href, location.href).searchParams;
    expect(decodeFilter(search.get('filter') ?? undefined)).toEqual({
      field: 'contact.last_seen',
      op: 'within_last',
      value: { days: 90 },
    });
  });
});

describe('Member detail', () => {
  it('groups profile provenance and derivation under profile sources', async () => {
    const { user } = mountAt('/members/mem-1');
    await user.click(await screen.findByText('Profile sources'));
    for (const sentence of [
      'Slack, agrees with GitHub',
      'GitHub bio, newer than Slack',
      'Email domain — worked out, not stated',
      'Slack, verified',
    ])
      expect(screen.getByText(sentence)).toBeVisible();
  });

  it('puts the matcher’s candidate in the accounts list, with a link to that pair', async () => {
    mountAt('/members/mem-1?tab=accounts');
    const review = await screen.findByRole('link', { name: 'Review' });
    // The exact item, not the top of the queue: landing on the wrong pair with
    // the right buttons is the most dangerous thing this link could do.
    expect(review.getAttribute('href')).toContain('item=rev-1');
    expect(screen.getByText('priya_r')).toBeVisible();
  });

  it('shows the full candidate identifier for a piece and the identity ID for a withheld label', async () => {
    server.use(
      http.get('/v1/members/:id/review', () =>
        HttpResponse.json({
          ...MEMBER_REVIEW,
          items: MEMBER_REVIEW.items.flatMap((item) => [
            {
              ...item,
              candidateSource: 'piece:hubspot',
              candidateLabel: 'piece:hubspot:contact:12',
            },
            { ...item, id: 'rev-2', candidateLabel: undefined, candidateIdentityId: 'id-withheld' },
          ]),
        }),
      ),
    );
    mountAt('/members/mem-1?tab=accounts');
    expect(await screen.findByText('contact:12')).toBeVisible();
    expect(screen.getByText('id-withheld')).toBeVisible();
  });

  // The pending accounts are open *and* skipped items; a skipped one linked
  // under `status=open` is in no page of that queue.
  it('links a skipped candidate into the skipped queue, where it is', async () => {
    server.use(
      http.get('/v1/members/:id/review', () =>
        HttpResponse.json({
          ...MEMBER_REVIEW,
          items: MEMBER_REVIEW.items.map((i) => ({ ...i, status: 'skipped' })),
        }),
      ),
    );
    const { user } = mountAt('/members/mem-1?tab=accounts');
    const review = await screen.findByRole('link', { name: 'Review' });
    expect(review.getAttribute('href')).toContain('status=skipped');
    await user.click(screen.getByRole('button', { name: /Discourse · 87% match/ }));
    await waitFor(() =>
      expect(
        recorded.some((r) => r.path === '/v1/review' && r.search.get('status') === 'skipped'),
      ).toBe(true),
    );
  });

  it('shows what was actually posted about this person, and what was not', async () => {
    const { user } = mountAt('/members/mem-1');
    await user.click(await screen.findByText('Delivery history'));
    // A log, not a promise: the rule that posted, the channel it went to.
    expect(await screen.findByText(/New issues → #support/, { selector: 'li' })).toBeVisible();
    expect(await screen.findByRole('link', { name: 'Set up enrichment' })).toBeVisible();
    // "Send to…" opens a picker: a posted card cannot be taken back, so one
    // click must not send it.
    const send = screen.getByRole('button', { name: 'Send to…' });
    expect(send).toBeEnabled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Organizations', () => {
  it('counts in the header, and says where the rows come from on the rows', async () => {
    mountAt('/organisations');
    const summary = await screen.findByTestId('page-summary');
    await waitFor(() => expect(summary).toHaveTextContent('companies'));
    expect(summary.textContent).not.toContain('email domains');
    expect(screen.getByRole('table')).toHaveAccessibleName(/derived from non-enrichment corporate/);
    expect(await screen.findByText('lattice.com')).toBeVisible();
  });

  it('moves derivation into the empty-state tooltip', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/organisations', () =>
        HttpResponse.json({ organisations: [], total: 0, newThisMonth: 0, limit: 25 }),
      ),
    );
    const { user } = mountAt('/organisations?min=0');
    expect(await screen.findByText('No companies yet.')).toBeVisible();
    await user.hover(screen.getByRole('link', { name: 'Connect a source' }));
    expect(await screen.findByText(/Companies come from non-enrichment work emails/)).toBeVisible();
  });

  it('shows a headcount only when a provider supplied one', async () => {
    mountAt('/organisations');
    await screen.findByText('Lattice');
    // Neither fixture carries `employees`, and neither row invents one from its
    // member count.
    expect(screen.queryByText(/employees/)).toBeNull();
  });

  it('replaces growth percentages with engagement and weekly active trends', async () => {
    mountAt('/organisations');
    await screen.findByText('Lattice');
    expect(screen.getByRole('columnheader', { name: 'Engagement' })).toBeVisible();
    expect(screen.queryByText('(+56%)')).toBeNull();
    expect(screen.getAllByRole('img', { name: /Active members per week/ })).toHaveLength(2);
  });

  it('opens the organization as a page, and hands the list to Members', async () => {
    const { user, router } = mountAt('/organisations');
    // Scoped to the table: "Lattice Community" is the workspace's own name in
    // the sidebar, and an unscoped query opens the workspace switcher instead.
    const table = await screen.findByRole('table');
    await user.click(await within(table).findByRole('link', { name: /Lattice/ }));
    // Organisation details open on their own page (ADR 0036, decision 7).
    await waitFor(() =>
      expect(decodeURIComponent(router.state.location.pathname)).toBe(
        '/organisations/domain:lattice.com',
      ),
    );
    expect((await screen.findAllByText('Priya Raghunathan'))[0]).toBeVisible();
    await user.click(screen.getByRole('link', { name: /People \(/ }));
    // Its people are the Members table, narrowed by the organisation, staff out.
    const people = requestsTo('/v1/members').filter((r) => r.search.has('organisation'));
    expect(people.at(-1)?.search.get('organisation')).toBe('domain:lattice.com');
    expect(people.at(-1)?.search.get('team')).toBe('false');
    expect(screen.getByRole('link', { name: 'View in Members' }).getAttribute('href')).toContain(
      'organisation=domain%3Alattice.com',
    );
  });

  it('sends an old drawer link to the page', async () => {
    const { router } = mountAt('/organisations?open=domain:lattice.com');
    await waitFor(() =>
      expect(decodeURIComponent(router.state.location.pathname)).toBe(
        '/organisations/domain:lattice.com',
      ),
    );
  });
});

describe('Activity', () => {
  it('shows the title of the thing and no summary of what was said', async () => {
    mountAt('/activity?view=all');
    expect(
      await screen.findByText('feat: retry backoff for webhook deliveries (#412)'),
    ).toBeVisible();
    expect(screen.queryByText(/Adds jittered exponential backoff/)).toBeNull();
    expect(screen.queryByText(/showing the extracted summary/)).toBeNull();
  });

  it('groups by the reader’s own day and counts the whole feed in the header', async () => {
    mountAt('/activity?view=all');
    expect(await screen.findByRole('heading', { name: /Today ·/i })).toBeVisible();
    await waitFor(() =>
      expect(screen.getByTestId('page-summary')).toHaveTextContent(
        '58,504 contributions in the last 30 days',
      ),
    );
  });

  it('marks an unanswered question, and a candidate waiting on review', async () => {
    mountAt('/activity?view=all');
    // The row's marker, not the filter toggle of the same name beside it.
    const row = (await screen.findByRole('checkbox', { name: 'Select activity act-2' })).closest(
      'article',
    ) as HTMLElement;
    expect(within(row).getByText('Needs a reply')).toBeVisible();
    expect(await screen.findByRole('button', { name: 'possible duplicate' })).toBeVisible();
  });

  it('leaves the team out by default and asks the server for it', async () => {
    mountAt('/activity?view=all');
    await waitFor(() =>
      expect(
        requestsTo('/v1/activity').some((r) => r.search.get('include')?.includes('status')),
      ).toBe(true),
    );
    expect(requestsTo('/v1/activity')[0]?.search.get('team')).toBe('false');
    expect(
      requestsTo('/v1/activity')
        .find((r) => r.search.get('include')?.includes('status'))
        ?.search.get('include'),
    ).toContain('status');
  });

  it('says what was routed, from the deliveries rather than from the rules', async () => {
    mountAt('/activity?view=all');
    // `act-1` was posted; `act-2` matched a rule that could not post. The
    // second is the one that must not read as "nothing happened".
    expect(await screen.findByText(/Routed → #support/)).toBeVisible();
    const stuck = screen.getByText(/Could not send/);
    expect(stuck).toBeVisible();
    // The shared hover/focus Tooltip explains the reason.
    fireEvent.pointerEnter(stuck, { pointerType: 'mouse' });
    expect(await screen.findByText(/missing_scope/)).toBeVisible();
    // One chip, not one per rule: `act-2` and `act-3` are a reply and a review,
    // which come first in the status column, and nothing invents a chip for an
    // event no delivery names.
    expect(screen.getAllByText(/Routed → /)).toHaveLength(1);
  });

  it('carries the feed’s filters into the routing form rather than creating a rule', async () => {
    const { user, router } = mountAt('/activity?source=github');
    await user.click(await screen.findByRole('button', { name: 'Send these to Slack…' }));
    // A link, not a write: nothing has been created, and the form arrives with
    // the source the feed was showing.
    expect(router.state.location.pathname).toBe('/settings');
    expect(router.state.location.search).toMatchObject({ rule: 'new', source: 'github' });
    expect(requestsTo('/v1/routing-rules').filter((r) => r.method === 'POST')).toHaveLength(0);
  });
});

describe('Settings → Routing', () => {
  it('creates a rule switched off, so nothing posts until somebody says so', async () => {
    const { user } = mountAt('/settings?section=routing');
    await user.click(await screen.findByRole('button', { name: 'New rule' }));
    await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Stars → #wins');
    // The channel is a picker over the connection's own `discover`, not an id
    // somebody has to go and find in Slack's UI.
    await pickSlackTarget(user, 'C0WINS');
    await user.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() =>
      expect(requestsTo('/v1/routing-rules').filter((r) => r.method === 'POST')).toHaveLength(1),
    );
    const body = requestsTo('/v1/routing-rules').find((r) => r.method === 'POST')?.body as {
      name: string;
      enabled: boolean;
      destination_channel_id: string;
      destination_channel_name: string;
    };
    expect(body.name).toBe('Stars → #wins');
    expect(body.destination_channel_id).toBe('C0WINS');
    // The name comes along for the screen; nothing routes on it.
    expect(body.destination_channel_name).toBe('wins');
    // An archived channel is not offered.
    expect(screen.queryByRole('option', { name: /old/ })).toBeNull();
    // The whole argument of the section: a rule posts into a channel a team
    // reads, so creating one does not start it.
    expect(body.enabled).toBe(false);
  });

  it('takes the hand-off out of the address once the rule is saved', async () => {
    const { user, router } = mountAt('/settings?section=routing&rule=new&source=github');
    await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Stars → #wins');
    await pickSlackTarget(user, 'C0WINS');
    await user.click(screen.getByRole('button', { name: 'Create rule' }));
    await waitFor(() => expect(router.state.location.search).toEqual({ section: 'routing' }));
    expect(requestsTo('/v1/routing-rules').filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('returns to the page before when Back was pressed during the save', async () => {
    window.history.replaceState(null, '', '/activity');
    const history = createBrowserHistory();
    onTestFinished(() => {
      history.destroy();
      window.history.replaceState(null, '', '/');
    });
    const { user, router } = mountAt('/activity', history);
    await act(() =>
      router.navigate({ to: '/settings', search: { section: 'routing', rule: 'new' } }),
    );
    await user.type(await screen.findByRole('textbox', { name: 'Name' }), 'Stars → #wins');
    await pickSlackTarget(user, 'C0WINS');
    const save = deferredResponse();
    server.use(
      http.post('/v1/routing-rules', async () => {
        await save.promise;
        return HttpResponse.json({ rule: ROUTING_RULES[0] });
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Create rule' }));
    act(() => history.back());
    expect(await screen.findByText(/Your request is still running/)).toBeVisible();
    save.resolve();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(window.location.pathname).toBe('/settings'));
    act(() => history.back());
    await waitFor(() => expect(router.state.location.pathname).toBe('/activity'));
  });

  it('puts the skip explanation in the shared tooltip with all-time fallback counts', async () => {
    const { user } = mountAt('/settings?section=routing');
    const reason = await screen.findByText('skipped: missing_scope (4)');
    await user.hover(reason);
    expect(await screen.findByText('The Slack app is missing the chat:write scope.')).toBeVisible();
    expect(screen.getByText('0 sent')).toBeVisible();
    expect(screen.getByText('4 skipped')).toBeVisible();
    expect(screen.getByText('12 sent')).toBeVisible();
    expect(screen.getAllByText('all time')).toHaveLength(2);
  });

  it('shows compact triggers and destinations with accessible full descriptions', async () => {
    mountAt('/settings?section=routing');
    const issues = await screen.findByRole('button', { name: 'Edit New issues → #support' });
    expect(issues).toHaveTextContent('New issues → #support');
    const github = within(issues.closest('.routing-slack-grid') as HTMLElement).getByText('GitHub');
    expect(github).toBeVisible();
    expect(github.parentElement).toHaveTextContent('GitHub · Issue opened');
    expect(issues).toHaveAccessibleDescription(
      'When someone in the community has an issue opened event on GitHub',
    );
    const everything = screen.getByRole('button', { name: 'Edit Everything → #firehose' });
    expect(everything).toHaveTextContent('Everything → #firehose');
    const row = everything.closest<HTMLElement>('.routing-slack-grid');
    if (!row) throw new Error('Missing Slack rule row');
    const trigger = within(row).getByText(/Any activity/);
    expect(within(trigger).getByText('Slack')).toBeVisible();
    expect(trigger).toHaveTextContent('Slack · Any activity');
    const destination = within(row).getByText('#firehose').parentElement;
    if (!destination) throw new Error('Missing #firehose destination');
    expect(await within(destination).findByText('Slack')).toBeVisible();
    expect(everything).toHaveAccessibleDescription(
      'When someone in the community does anything on Slack',
    );
    expect(screen.getByText('#support')).toBeVisible();
  });

  it('switches a rule on and off from its row', async () => {
    const { user } = mountAt('/settings?section=routing');
    const toggle = await screen.findByRole('switch', { name: 'Everything → #firehose' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    await user.click(await screen.findByRole('button', { name: 'Switch on' }));
    await waitFor(() =>
      expect(
        requestsTo('/v1/routing-rules/rule-2').find((r) => r.method === 'PATCH')?.body,
      ).toEqual({ enabled: true }),
    );
  });

  it('edits a rule in the sheet, keeping the filter clauses the sheet does not show', async () => {
    const { user } = mountAt('/settings?section=routing');
    await user.click(await screen.findByRole('button', { name: 'Edit New issues → #support' }));
    const sheet = await screen.findByRole('dialog', { name: 'Edit rule' });
    expect(within(sheet).getByLabelText('Name')).toHaveValue('New issues → #support');
    // A saved rule keeps its source: the API cannot move it.
    expect(within(sheet).getByLabelText('Source')).toBeDisabled();
    await user.clear(within(sheet).getByLabelText('Name'));
    await user.type(within(sheet).getByLabelText('Name'), 'Issues');
    await user.type(within(sheet).getByLabelText('No reply after hours'), '24');
    await user.click(within(sheet).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(
        requestsTo('/v1/routing-rules/rule-1').filter((r) => r.method === 'PATCH'),
      ).toHaveLength(1),
    );
    const body = requestsTo('/v1/routing-rules/rule-1').find((r) => r.method === 'PATCH')
      ?.body as Record<string, unknown>;
    // The event types and the destination did not change, so they are not re-sent.
    expect(body).toEqual({
      expected: {
        name: 'New issues → #support',
        filter: { not_team: true, first_time_contributor: false },
      },
      name: 'Issues',
      filter: {
        not_team: true,
        first_time_contributor: false,
        needs_reply: { after_hours: 24 },
      },
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit rule' })).toBeNull());
  });

  it('closes the sheet on Escape without saving', async () => {
    const { user } = mountAt('/settings?section=routing');
    await user.click(await screen.findByRole('button', { name: 'New rule' }));
    expect(await screen.findByRole('dialog', { name: 'New rule' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'New rule' })).toBeNull();
    expect(requestsTo('/v1/routing-rules').filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('asks before archiving a rule, and says what archiving keeps', async () => {
    const { user } = mountAt('/settings?section=routing');
    const more = () => screen.findByRole('button', { name: 'Actions for New issues → #support' });
    await user.click(await more());
    await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));
    const confirm = await screen.findByRole('dialog', { name: 'Archive New issues → #support?' });
    expect(confirm).toHaveTextContent('#support');
    expect(confirm).toHaveTextContent('Archiving is not deleting');
    expect(requestsTo('/v1/routing-rules/rule-1/delete')).toHaveLength(0);
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(requestsTo('/v1/routing-rules/rule-1/delete')).toHaveLength(0);

    await user.click(await more());
    await user.click(await screen.findByRole('menuitem', { name: 'Archive' }));
    await user.click(
      within(
        await screen.findByRole('dialog', { name: 'Archive New issues → #support?' }),
      ).getByRole('button', { name: 'Archive' }),
    );
    await waitFor(() => expect(requestsTo('/v1/routing-rules/rule-1/delete')).toHaveLength(1));
  });

  it('sends a test message without enabling the rule', async () => {
    const { user } = mountAt('/settings?section=routing');
    await user.click(
      await screen.findByRole('button', { name: 'Actions for New issues → #support' }),
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Send a test message' }));
    const confirm = await screen.findByRole('dialog', { name: 'Send a sample card?' });
    expect(await within(confirm).findByText('Slack · Lattice')).toBeVisible();
    expect(confirm).toHaveTextContent('#support');
    expect(requestsTo('/v1/routing-rules/rule-1/test')).toHaveLength(0);
    await user.click(await within(confirm).findByRole('button', { name: 'Send sample' }));
    await waitFor(() => expect(requestsTo('/v1/routing-rules/rule-1/test')).toHaveLength(1));
    expect(requestsTo('/v1/routing-rules/rule-1').filter((r) => r.method === 'PATCH')).toHaveLength(
      0,
    );
  });

  it('lists every rule, walking the cursor past the first page', async () => {
    // Rules beyond the first page must remain visible and available to disable.
    server.use(
      http.get('/v1/routing-rules', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        recorded.push({
          method: 'GET',
          path: '/v1/routing-rules',
          search: new URL(request.url).searchParams,
        });
        const first = ROUTING_RULES[0] as (typeof ROUTING_RULES)[number];
        return cursor === null
          ? HttpResponse.json({ rules: [first], total: 2, limit: 200, nextCursor: 'page-2' })
          : HttpResponse.json({
              rules: [{ ...first, id: 'rule-201', name: 'Past the first page' }],
              total: 2,
              limit: 200,
            });
      }),
    );
    mountAt('/settings?section=routing');
    expect(await screen.findByRole('button', { name: 'Edit Past the first page' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Edit New issues → #support' })).toBeVisible();
    expect(requestsTo('/v1/routing-rules').map((r) => r.search.get('cursor'))).toEqual([
      null,
      'page-2',
    ]);
  });
});

describe('Settings', () => {
  it('explains how staff are identified when no team domains are set', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/settings', () =>
        HttpResponse.json({ teamDomains: [], replySlaHours: 4, teamTag: 'team' }),
      ),
    );
    mountAt('/settings');
    expect(
      await screen.findByText(
        /No team domains set. Members with the team tag still count as staff/,
      ),
    ).toBeVisible();
  });

  it('shows the MCP URL to paste and which connector names are earned', async () => {
    const { user } = mountAt('/settings?section=access');
    await user.click(await screen.findByRole('button', { name: 'Connect an agent' }));
    expect(await screen.findByText('https://ocmgr.test/mcp/ws-1')).toBeVisible();
    /*
     * The domain a CIMD client had to control leads the row, and the name it
     * chose for itself follows as a claim. A self-registered client has only
     * the claim, and the row says so — a list where the two look alike is a
     * list that launders the difference.
     */
    expect(await screen.findByText('claude.ai')).toBeVisible();
    expect(await screen.findByText('verified · calls itself Claude')).toBeVisible();
    expect(await screen.findByText('self-registered name')).toBeVisible();
    // Whose name the agent acts in, which is the reason to use OAuth at all.
    expect(await screen.findByText('ada@lattice.com')).toBeVisible();
    expect(screen.getByTitle('Can read and change your community')).toBeVisible();
    // Visible without hovering: what each grant reaches, and when it was allowed.
    expect(await screen.findByText('Datum MCP')).toBeVisible();
    expect(await screen.findByText('Gateway: notion')).toBeVisible();
    expect(screen.getAllByText(/^Allowed /)).toHaveLength(2);
  });

  it('disconnects one grant by client, person and endpoint, once confirmed', async () => {
    const { user } = mountAt('/settings?section=access');
    await screen.findByText('Some Agent');
    const buttons = await screen.findAllByRole('button', { name: 'Disconnect' });
    // An owner sees both rows, and can disconnect somebody else's.
    await user.click(buttons[1] as HTMLElement);
    const confirm = await screen.findByRole('dialog', { name: 'Disconnect Some Agent?' });
    // Whose agent it is, because an owner is disconnecting somebody else's.
    expect(confirm).toHaveAccessibleDescription(/grace@lattice.com.*Gateway: notion only/);
    expect(confirm).toHaveTextContent('Reconnecting requires approval.');
    // Only this row's endpoints: the same client may hold another grant here.
    expect(confirm).toHaveTextContent('Gateway: notion only');
    expect(requestsTo('/auth/oauth/connectors/revoke')).toHaveLength(0);
    await user.click(within(confirm).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(requestsTo('/auth/oauth/connectors/revoke')).toHaveLength(1));
    expect(requestsTo('/auth/oauth/connectors/revoke')[0]?.body).toEqual({
      clientId: 'Zx8q2',
      userId: 'u-2',
      only: { grantId: 'gateway-grant' },
    });
  });

  it('replaces the domain list rather than adding to it', async () => {
    const { user } = mountAt('/settings');
    const box = await screen.findByRole('textbox', { name: 'Team email domains' });
    // `fireEvent.change` rather than `user.clear()` + `type()`: the textarea's
    // value is recomputed from state on every render, and clearing it puts the
    // saved list straight back before the first keystroke lands.
    fireEvent.change(box, { target: { value: 'acme.io\nacme.dev' } });
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(requestsTo('/v1/settings').filter((r) => r.method === 'PATCH')).toHaveLength(1),
    );
    const body = requestsTo('/v1/settings').find((r) => r.method === 'PATCH')?.body as {
      team_domains: string[];
    };
    expect(body.team_domains).toEqual(['acme.io', 'acme.dev']);
  });
});
