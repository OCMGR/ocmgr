/**
 * The frame: the nav that is also the site map, the live counts on it, and the
 * one piece of state this app keeps on the device.
 */

import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memberPresets } from '../src/lib/member-presets.js';
import { daysAgo } from '../src/lib/since.js';
import { mountAt, watchMutations } from './render.js';
import { bodyOf, recorded, reset, setAuth, WORKSPACES } from './server.js';

beforeEach(() => {
  reset();
});

describe('the sidebar', () => {
  it('carries the counts from the workspace rather than from the page', async () => {
    mountAt('/review');
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    expect(await within(nav).findByText('18,402')).toBeVisible();
    expect(await within(nav).findByText('143')).toBeVisible();
    expect(await within(nav).findByText('12')).toBeVisible();
  });

  it('marks where you are, including on a member page under Members', async () => {
    mountAt('/members/mem-1');
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    expect(within(nav).getByText('Members').closest('a')).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByText('Home').closest('a')).not.toHaveAttribute('aria-current');
  });

  it.each([
    ['/members?seen=90', 'Members'],
    ...memberPresets().map((p) => [
      `/members?filter=${p.search.filter}&sort=${p.search.sort}`,
      'Members',
    ]),
    ['/review', 'Review & merge'],
    ['/merges', 'Review & merge'],
    ['/network', 'Network'],
    ['/outcomes', 'Outcomes'],
    ['/import', 'Members'],
    ['/activity?view=presence', 'Activity'],
  ])('highlights the owning section on %s', async (path, label) => {
    mountAt(path);
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    const selected = within(nav)
      .getAllByRole('link')
      .filter((a) => a.hasAttribute('aria-current'));
    expect(selected).toHaveLength(1);
    expect(selected[0]).toHaveTextContent(label as string);
  });

  it('orders the sections, with Review & merge and Network under Members', async () => {
    mountAt('/review');
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href'))
        .filter((href) => !href?.includes('?')),
    ).toEqual([
      '/',
      '/members',
      '/review',
      '/network',
      '/organisations',
      '/activity',
      '/reports',
      '/outbox',
      '/segments',
      '/tags',
    ]);
    expect(within(nav).queryByText('Import CSV')).toBeNull();
    expect(within(nav).getByText('Review & merge')).toHaveClass('text-nav');
    expect(within(nav).getByTestId('members-subnav')).toBeVisible();
  });

  it.each(['/', '/organisations', '/activity', '/segments', '/tags', '/reports'])(
    'hides Members sub-links on %s',
    async (path) => {
      mountAt(path);
      const nav = await screen.findByRole('navigation', { name: 'Sections' });
      await within(nav).findByText('Members');
      expect(within(nav).queryByText('Review & merge')).toBeNull();
      expect(within(nav).queryByText('Network')).toBeNull();
    },
  );

  it.each(['/members', '/members/mem-1', '/import', '/review', '/merges', '/network'])(
    'shows Members sub-links on %s',
    async (path) => {
      mountAt(path);
      const nav = await screen.findByRole('navigation', { name: 'Sections' });
      expect(await within(nav).findByRole('link', { name: /Review & merge/ })).toHaveAttribute(
        'href',
        '/review',
      );
      expect(within(nav).getByRole('link', { name: 'Network' })).toHaveAttribute(
        'href',
        '/network',
      );
    },
  );

  it.each(['/', '/members', '/activity', '/outbox', '/segments'])(
    'hides the Reports sub-link on %s',
    async (path) => {
      mountAt(path);
      const nav = await screen.findByRole('navigation', { name: 'Sections' });
      await within(nav).findByText('Reports');
      expect(within(nav).queryByText('Outcomes')).toBeNull();
    },
  );

  it.each([
    ['/reports', 'Reports'],
    ['/reports/?open=a1000000-0000-4000-8000-000000000001', 'Reports'],
    ['/outcomes', 'Outcomes'],
    ['/outcomes/?member=a1000000-0000-4000-8000-000000000001', 'Outcomes'],
  ])('shows the Reports sub-link on %s', async (path, current) => {
    mountAt(path);
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    const outcomes = await within(nav).findByRole('link', { name: 'Outcomes' });
    expect(outcomes).toBeVisible();
    expect(outcomes).toHaveAttribute('href', '/outcomes');
    expect(within(nav).getByRole('link', { current: 'page' })).toHaveTextContent(current);
  });

  it('returns focus to Reports when Back removes the focused Outcomes link', async () => {
    const { user, router } = mountAt('/segments');
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    const reports = within(nav).getByRole('link', { name: /^Reports/ });
    reports.focus();
    await user.keyboard('{Enter}');
    const outcomes = await within(nav).findByRole('link', { name: 'Outcomes' });
    expect(reports).toHaveFocus();
    await user.tab();
    expect(outcomes).toHaveFocus();

    router.history.back();
    await waitFor(() => expect(outcomes).not.toBeInTheDocument());
    expect(reports).toHaveFocus();
  });

  it('does not claim failed source reads need attention', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({ error: { code: 'DATABASE', message: 'unavailable' } }, { status: 503 }),
      ),
    );
    const { user } = mountAt('/review');
    const sources = await screen.findByRole('link', { name: 'Sources' });
    await waitFor(() => expect(sources.querySelector('.bg-faint')).not.toBeNull());
    await user.hover(sources);
    expect(await screen.findByRole('tooltip')).toHaveTextContent("Couldn't check sources.");
    expect(sources.querySelector('.bg-danger')).toBeNull();
  });

  it('reports the sources as healthy only when every one of them is', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'c1',
              name: 'Slack',
              kind: 'slack',
              status: 'active',
              direction: 'source',
              hasCredentials: true,
              createdAt: daysAgo(30),
              lastSuccessAt: daysAgo(1),
              identityCount: 20,
            },
          ],
        }),
      ),
    );
    const healthy = mountAt('/');
    const sources = await screen.findByRole('link', { name: 'Sources' });
    await waitFor(() => expect(sources.querySelector('.bg-healthy')).not.toBeNull());
    expect(sources).toHaveTextContent('1 healthy');
    await healthy.user.click(sources);
    expect(await screen.findByRole('heading', { name: 'Sources', level: 1 })).toBeVisible();
    expect(healthy.router.state.location.pathname).toBe('/sources');
    healthy.unmount();

    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'c1',
              kind: 'slack',
              name: 'Slack',
              status: 'error',
              hasCredentials: true,
              createdAt: daysAgo(30),
              identityCount: 20,
            },
          ],
        }),
      ),
    );
    const { unmount } = mountAt('/');
    const unhealthy = await screen.findByRole('link', { name: 'Sources' });
    await waitFor(() => expect(unhealthy.querySelector('.bg-danger')).not.toBeNull());
    unmount();
  });

  it('reads only the rows Sources shows: a provenance row cannot turn the dot red', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'c1',
              kind: 'slack',
              name: 'Slack',
              status: 'active',
              direction: 'source',
              internal: false,
              hasCredentials: true,
              createdAt: daysAgo(30),
              lastSuccessAt: daysAgo(1),
              identityCount: 20,
            },
            {
              id: 'p1',
              kind: 'self',
              name: 'manual',
              status: 'error',
              direction: 'source',
              internal: true,
              hasCredentials: false,
              createdAt: daysAgo(30),
              identityCount: 1,
            },
          ],
        }),
      ),
    );
    mountAt('/');
    const sources = await screen.findByRole('link', { name: 'Sources' });
    await waitFor(() => expect(sources.querySelector('.bg-healthy')).not.toBeNull());
    expect(sources.querySelector('.bg-danger')).toBeNull();
  });
});

describe('settings', () => {
  it('shows the workspace and the role, not a field to paste a credential into', async () => {
    mountAt('/settings');
    // A credential kept in browser storage outlives sign-out, so API-key
    // entry does not belong in the shell.
    expect(await screen.findByTestId('page-summary')).toHaveTextContent('Lattice Community');
    expect(await screen.findByText('Workspace owner')).toBeVisible();
    expect(screen.queryByLabelText('API key')).toBeNull();
    expect(document.body.textContent).not.toContain('held in this browser only');
  });

  it('lists the people in the workspace, and who invited nobody yet', async () => {
    mountAt('/settings?section=members');
    const colleague = await screen.findByText('grace@lattice.com');
    expect(colleague).toBeVisible();
    const row = within(colleague.closest('tr') as HTMLElement);
    expect(row.getByRole('button', { name: 'Actions for grace@lattice.com' })).toBeVisible();
    // You cannot remove yourself from the list you are reading.
    const you = (await screen.findByText('· you')).closest('tr') as HTMLElement;
    expect(within(you).queryByRole('button', { name: /^Actions/ })).toBeNull();
    expect(await screen.findByText('newcomer@lattice.com')).toBeVisible();
  });

  it('invites somebody, with the role the form was set to', async () => {
    const { user } = mountAt('/settings?section=members');
    await user.type(await screen.findByLabelText('Invite by email'), 'new@lattice.com');
    await user.selectOptions(screen.getByLabelText('Role'), 'owner');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    await waitFor(() =>
      expect(recorded.some((r) => r.path === '/auth/organization/invite-member')).toBe(true),
    );
    const invite = recorded.find((r) => r.path === '/auth/organization/invite-member');
    expect(bodyOf(invite)).toMatchObject({
      email: 'new@lattice.com',
      role: 'owner',
      organizationId: 'ws-1',
    });
  });

  it('says an invitation was emailed when it was', async () => {
    const { user } = mountAt('/settings?section=members');
    await user.type(await screen.findByLabelText('Invite by email'), 'new@lattice.com');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    expect(
      await screen.findByText(/Invited new@lattice\.com\. They'll get an email/),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Copy invitation link' })).toBeNull();
  });

  it('hands the owner a link to share when no email could be sent (F-admin-1)', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.post('/auth/organization/invite-member', () =>
        HttpResponse.json({
          id: 'inv-unsent',
          email: 'new@lattice.com',
          role: 'member',
          status: 'pending',
          expiresAt: '2026-11-09T12:00:00.000Z',
          inviteUrl: 'https://ocmgr.test/invitations/inv-unsent',
        }),
      ),
    );
    const { user, queryClient, router } = mountAt('/settings?section=members');
    const seen = watchMutations(queryClient);
    await user.type(await screen.findByLabelText('Invite by email'), 'new@lattice.com');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    expect(await screen.findByText('No email was sent to new@lattice.com')).toBeVisible();
    expect(seen()).not.toContain('inv-unsent');
    // A second invitation would replace this link before it is copied.
    await user.type(screen.getByLabelText('Invite by email'), 'next@lattice.com');
    expect(screen.getByRole('button', { name: 'Send invitation' })).toBeDisabled();
    await user.clear(screen.getByLabelText('Invite by email'));
    void router.navigate({ to: '/settings', search: { section: 'security' } });
    await user.click(await screen.findByRole('button', { name: 'Stay here' }));
    expect(screen.getByText('https://ocmgr.test/invitations/inv-unsent')).toBeVisible();
    expect(screen.getByText(/It expires 9 Nov 2026/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Copy invitation link' }));
    expect(await navigator.clipboard.readText()).toBe('https://ocmgr.test/invitations/inv-unsent');
    vi.spyOn(navigator, 'clipboard', 'get').mockReturnValue(undefined as unknown as Clipboard);
    await user.click(screen.getByRole('button', { name: 'Copy invitation link' }));
    expect(await screen.findByText('Could not copy. Select the text and copy it.')).toBeVisible();
    expect(screen.getByText('https://ocmgr.test/invitations/inv-unsent')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('https://ocmgr.test/invitations/inv-unsent')).toBeNull();
  });

  it('shows a new API key once, and only its prefix afterwards', async () => {
    const { user } = mountAt('/settings?section=access');
    expect(await screen.findByText(/zapier push/)).toBeVisible();
    // A key made at a terminal has no person behind it, and says so.
    expect(await screen.findByText(/created at a terminal/)).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Create API key' }));
    await user.type(await screen.findByLabelText('What is it for'), 'ci');
    await user.click(screen.getByRole('button', { name: 'Create key' }));

    const secret = await screen.findByText('ocmgr_live_beefbeef_thisisthesecretpart');
    expect(secret).toBeVisible();
    expect(bodyOf(recorded.find((r) => r.method === 'POST' && r.path === '/v1/api-keys'))).toEqual({
      name: 'ci',
      scopes: ['read', 'write'],
      purpose: 'integration',
    });

    // Dismissing it is the last time it exists anywhere in this document.
    await user.click(screen.getByRole('button', { name: 'I’ve saved it' }));
    await waitFor(() =>
      expect(document.body.textContent).not.toContain('ocmgr_live_beefbeef_thisisthesecretpart'),
    );
  });

  it('revokes a key without removing the record of it, and only after a confirmation', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    let reads = 0;
    server.use(
      http.get('/v1/events/subscriptions', () => {
        reads++;
        return HttpResponse.json({ subscriptions: [], failedDeliveries: [] });
      }),
    );
    const { user } = mountAt('/settings?section=access');
    const row = (await screen.findByText(/zapier push/)).closest('tr') as HTMLElement;
    const revoked = () =>
      recorded.some((r) => r.method === 'DELETE' && r.path === '/v1/api-keys/key-1');

    // Cancelling is not a slower yes. A revoked key cannot be un-revoked.
    await user.click(within(row).getByRole('button', { name: 'Revoke' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Revoke zapier push?' })).getByRole(
        'button',
        { name: 'Cancel' },
      ),
    );
    expect(revoked()).toBe(false);

    await user.click(within(row).getByRole('button', { name: 'Revoke' }));
    const confirm = await screen.findByRole('dialog', { name: 'Revoke zapier push?' });
    expect(confirm).toHaveTextContent('cannot be un-revoked');
    expect(revoked()).toBe(false);
    const before = reads;
    await user.click(within(confirm).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(revoked()).toBe(true));
    // The key's subscriptions ended with it, so they are read again.
    await waitFor(() => expect(reads).toBe(before + 1));
  });

  it('asks before removing somebody else from the workspace', async () => {
    const { user } = mountAt('/settings?section=members');
    const colleague = await screen.findByText('grace@lattice.com');
    const removals = () =>
      recorded.filter((r) => r.path === '/auth/organization/remove-member').length;
    await user.click(
      within(colleague.closest('tr') as HTMLElement).getByRole('button', {
        name: 'Actions for grace@lattice.com',
      }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Remove' }));
    const confirm = await screen.findByRole('dialog', { name: 'Remove grace@lattice.com?' });
    expect(removals()).toBe(0);
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(removals()).toBe(0);
    const invitationReads = () =>
      recorded.filter((r) => r.path === '/auth/organization/list-invitations').length;
    const before = invitationReads();

    await user.click(
      within(colleague.closest('tr') as HTMLElement).getByRole('button', {
        name: 'Actions for grace@lattice.com',
      }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Remove' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Remove grace@lattice.com?' })).getByRole(
        'button',
        { name: 'Remove' },
      ),
    );
    await waitFor(() => expect(removals()).toBe(1));
    // Their open invitation went with them, so the list is read again.
    await waitFor(() => expect(invitationReads()).toBe(before + 1));
  });

  it('does not keep an invitation read from before its person was removed', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { INVITATIONS } = await import('./server.js');
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    server.use(
      http.get('/auth/organization/list-invitations', async () => {
        reads++;
        if (reads > 1)
          return HttpResponse.json([{ ...INVITATIONS[0], id: 'inv-2', email: 'kept@lattice.com' }]);
        await held;
        return HttpResponse.json(INVITATIONS);
      }),
    );
    const { user } = mountAt('/settings?section=members');
    const colleague = await screen.findByText('grace@lattice.com');
    await user.click(
      within(colleague.closest('tr') as HTMLElement).getByRole('button', {
        name: 'Actions for grace@lattice.com',
      }),
    );
    await user.click(screen.getByRole('menuitem', { name: 'Remove' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Remove grace@lattice.com?' })).getByRole(
        'button',
        { name: 'Remove' },
      ),
    );
    await screen.findByText('kept@lattice.com');
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText('kept@lattice.com')).toBeTruthy();
    expect(screen.queryByText('newcomer@lattice.com')).toBeNull();
  });

  it('tells a member that the credential sections are an owner’s, rather than showing nothing', async () => {
    setAuth({ role: 'member' });
    const { user } = mountAt('/settings?section=members');
    expect(
      await screen.findByText(
        /Only workspace owners can invite people, change roles or remove members/,
      ),
    ).toBeVisible();
    await user.click(
      within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('link', {
        name: 'Access',
      }),
    );
    expect(await screen.findByText(/Only an owner can see or issue/)).toBeVisible();
    // …and it does not ask for the list it knows it will be refused.
    await waitFor(() => expect(recorded.some((r) => r.path === '/v1/stats')).toBe(true));
    expect(recorded.some((r) => r.path === '/v1/api-keys')).toBe(false);
    expect(recorded.some((r) => r.path === '/auth/organization/list-members')).toBe(false);
  });
});

/**
 * The session gate runs before screens mount. Its answers determine
 * whether to show sign-in, a workspace choice or the app, preventing an
 * unauthenticated queue from claiming "nothing waiting".
 */
describe('signing in', () => {
  it('shows the sign-in form, and no app, to a browser with no session', async () => {
    setAuth({ signedIn: false });
    mountAt('/review');
    expect(await screen.findByRole('heading', { name: 'Sign in to Datum' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'Sections' })).toBeNull();
    // No queue was asked for: there was nobody to ask on behalf of.
    expect(recorded.some((r) => r.path === '/v1/review')).toBe(false);
  });

  it('asks for a link and says the same thing whoever the address belongs to', async () => {
    setAuth({ signedIn: false });
    const { user } = mountAt('/');
    await user.type(await screen.findByLabelText('Work email'), 'ada@example.com');
    await user.click(await screen.findByRole('button', { name: 'Email me a link' }));

    expect(await screen.findByRole('heading', { name: 'Check your inbox' })).toBeVisible();
    expect(bodyOf(recorded.find((r) => r.path === '/auth/sign-in/magic-link'))).toMatchObject({
      email: 'ada@example.com',
    });
    // "If … can sign in here" — never "no such user", which would tell a
    // stranger who is in somebody's community.
    expect(screen.getByText(/can sign in here, a link is on its way/)).toBeVisible();
  });

  it('draws only the social buttons the instance has configured', async () => {
    setAuth({ signedIn: false, methods: { magicLink: true, github: false, slack: false } });
    const { unmount } = mountAt('/');
    expect(await screen.findByRole('button', { name: 'Continue' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /GitHub/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Slack/ })).toBeNull();
    // A cell always offers its own passkeys, so the provider list and its
    // divider stay even with no social provider configured.
    expect(screen.getByRole('button', { name: 'Sign in with a passkey' })).toBeVisible();
    expect(screen.getByText('or with email')).toBeVisible();
    unmount();

    setAuth({ signedIn: false, methods: { magicLink: true, github: true, slack: false } });
    mountAt('/');
    expect(await screen.findByRole('button', { name: /Continue with GitHub/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Continue with Slack/ })).toBeNull();
  });

  it('hides providers after sending, resends to the same address, and resets the form', async () => {
    setAuth({ signedIn: false, methods: { magicLink: true, github: true, slack: true } });
    const { user } = mountAt('/');
    expect(await screen.findByRole('button', { name: /Continue with Slack/ })).toBeVisible();
    await user.type(screen.getByLabelText('Work email'), 'ada@example.com');
    await user.click(await screen.findByRole('button', { name: 'Email me a link' }));
    expect(await screen.findByRole('heading', { name: 'Check your inbox' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Sent to ada@example.com');
    expect(screen.queryByRole('button', { name: /Continue with/ })).toBeNull();
    expect(screen.queryByText('or with email')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'send another link' }));
    await waitFor(() => {
      const requests = recorded.filter((r) => r.path === '/auth/sign-in/magic-link');
      expect(requests).toHaveLength(2);
      expect(bodyOf(requests[1])).toMatchObject({ email: 'ada@example.com', callbackURL: '/' });
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Use a different address' })).toBeEnabled(),
    );
    await user.click(screen.getByRole('button', { name: 'Use a different address' }));
    expect(screen.getByRole('heading', { name: 'Sign in to Datum' })).toBeVisible();
    expect(screen.getByLabelText('Work email')).toHaveValue('');
    expect(screen.getByRole('button', { name: /Continue with GitHub/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /Continue with Slack/ })).toBeVisible();
  });

  it('says what to run when the instance has no sign-in at all', async () => {
    setAuth({ signedIn: false, methods: { magicLink: false, github: false, slack: false } });
    mountAt('/');
    expect(await screen.findByText(/This instance has no sign-in configured/)).toBeVisible();
    expect(screen.queryByLabelText('Work email')).toBeNull();
    expect(screen.getByText(/OCMGR_AUTH_SECRET/)).toBeVisible();
  });

  it('tells a signed-in stranger they are in no workspace, and how to be in one', async () => {
    setAuth({ activeWorkspaceId: null, workspaces: [] });
    mountAt('/');
    expect(await screen.findByText(/You are signed in as ada@lattice\.com/)).toBeVisible();
    expect(screen.getByText(/ocmgr admin user create --email ada@lattice\.com/)).toBeVisible();
    // Not the sign-in page: telling a browser that just signed in to sign in
    // sends it round a loop it cannot leave.
    expect(screen.queryByRole('heading', { name: 'Sign in to Datum' })).toBeNull();
  });

  /**
   * An invitation email links to `<public url>/invitations/<id>`. The route
   * must distinguish an available invitation, an expired one and one meant
   * for another signed-in person.
   */
  it('accepts an invitation and lands the newcomer in the workspace', async () => {
    setAuth({ activeWorkspaceId: null, workspaces: [] });
    const { user, reload } = mountAt('/invitations/inv-1');
    expect(await screen.findByRole('heading', { name: /Join Lattice Community/ })).toBeVisible();
    // Who invited them, as what, and what that means — before they are in it.
    expect(
      screen.getByText(/grace@lattice\.com invited ada@lattice\.com as a member/),
    ).toBeVisible();
    // Accepting is a click, never something arrival does: a mail client that
    // prefetches links must not be able to join somebody to a workspace.
    expect(recorded.some((r) => r.path === '/auth/organization/accept-invitation')).toBe(false);

    setAuth({ workspaces: [WORKSPACES[0] as (typeof WORKSPACES)[number]] });
    await user.click(screen.getByRole('button', { name: /Join Lattice Community/ }));
    await waitFor(() =>
      expect(
        bodyOf(recorded.find((r) => r.path === '/auth/organization/accept-invitation')),
      ).toEqual({ invitationId: 'inv-1' }),
    );
    // Navigation to the app home starts a document bound to the new workspace.
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(screen.getByRole('status')).toHaveTextContent('Your session changed');
  });

  it('sends an unauthenticated visitor to sign in, and back to the invitation', async () => {
    setAuth({ signedIn: false });
    const { user } = mountAt('/invitations/inv-1');
    expect(await screen.findByRole('heading', { name: 'Sign in to Datum' })).toBeVisible();
    expect(screen.getByText(/address the invitation was sent to/)).toBeVisible();
    await user.type(screen.getByLabelText('Work email'), 'ada@lattice.com');
    await user.click(await screen.findByRole('button', { name: 'Email me a link' }));
    // The link comes back here rather than to `/`, or the person arrives signed
    // in and is told again that they belong to nothing.
    await waitFor(() =>
      expect(bodyOf(recorded.find((r) => r.path === '/auth/sign-in/magic-link'))).toMatchObject({
        callbackURL: '/invitations/inv-1',
      }),
    );
    // Nothing about the invitation was asked for, or answered, without a
    // session: an id is not a credential for somebody else's workspace name.
    expect(recorded.some((r) => r.path === '/auth/organization/get-invitation')).toBe(false);
  });

  it.each([
    ['inv-theirs', /This invitation is for somebody else/, /signed in as ada@lattice\.com/],
    ['inv-gone', /no longer open/, /accepted already, cancelled, or it may have expired/],
  ])('says honestly why %s cannot be accepted', async (id, heading, detail) => {
    setAuth({ activeWorkspaceId: null, workspaces: [] });
    const { unmount } = mountAt(`/invitations/${id}`);
    expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
    expect(screen.getByText(detail)).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Join/ })).toBeNull();
    unmount();
  });

  it('signs out, and the app is gone rather than merely emptied', async () => {
    const { user, reload } = mountAt('/');
    await user.click(await screen.findByRole('button', { name: 'Your account' }));
    await user.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(screen.getByRole('status')).toHaveTextContent('Your session changed');
    expect(recorded.some((r) => r.path === '/auth/sign-out')).toBe(true);
  });

  it('switches workspace and reloads before rendering the new community', async () => {
    setAuth({ workspaces: WORKSPACES });
    const { user, reload } = mountAt('/');
    await user.click(await screen.findByRole('button', { name: /Lattice Community/ }));
    // Workspaces only: who is signed in and the way out live on the avatar.
    expect(screen.queryByRole('menuitem', { name: 'Sign out' })).toBeNull();
    expect(screen.queryByText('ada@lattice.com')).toBeNull();
    await user.click(screen.getByRole('menuitemradio', { name: /Second Community/ }));
    await waitFor(() =>
      expect(bodyOf(recorded.find((r) => r.path === '/auth/organization/set-active'))).toEqual({
        organizationId: 'ws-2',
      }),
    );
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(screen.getByRole('status')).toHaveTextContent('Your session changed');
  });

  it('does not offer a menu to a non-owner with one workspace', async () => {
    setAuth({ role: 'member' });
    mountAt('/');
    // The name, and no list of one thing to switch to.
    expect(await screen.findByText('Lattice Community')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Lattice Community/ })).toBeNull();
  });

  it('opens who is signed in, Account and Sign out from the avatar', async () => {
    const { user } = mountAt('/');
    const avatar = await screen.findByRole('button', { name: 'Your account' });
    expect(avatar).toHaveAttribute('aria-expanded', 'false');
    await user.click(avatar);
    expect(avatar).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('ada@lattice.com')).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Account' })).toHaveAttribute('href', '/account');
    expect(screen.getByRole('menuitem', { name: 'Sign out' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menuitem', { name: 'Sign out' })).toBeNull();
  });

  it('draws the photo from this origin when there is one, and the initial when it fails', async () => {
    setAuth({ image: '/auth/avatar/u-ada?v=abc', imageSource: 'github' });
    mountAt('/');
    const avatar = await screen.findByRole('button', { name: 'Your account' });
    const photo = avatar.querySelector('img');
    expect(photo).toHaveAttribute('src', '/auth/avatar/u-ada?v=abc');
    fireEvent.error(photo as HTMLImageElement);
    expect(avatar.querySelector('img')).toBeNull();
    expect(avatar).toHaveTextContent('A');
  });
});

/**
 * A session can expire after the shell gate lets a screen render. That
 * refusal must not become "nothing waiting", a claim about the community
 * made from a request that read nothing.
 */
describe('a refused request', () => {
  it('the queue says the session ended rather than claiming the matcher is confident', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/review', () =>
        HttpResponse.json(
          { error: { code: 'UNAUTHENTICATED', message: 'this endpoint needs a session' } },
          { status: 401 },
        ),
      ),
    );
    mountAt('/review');

    expect(
      await screen.findByText('This session has ended, so nothing here has been read.'),
    ).toBeVisible();
    expect(screen.queryByText(/the matcher only holds a pair back/i)).toBeNull();
    expect(screen.queryByText(/Nothing waiting/)).toBeNull();
  });

  it('a 403 names the role, which is a different fix from signing in again', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/review', () =>
        HttpResponse.json(
          { error: { code: 'FORBIDDEN', message: 'unmask=emails needs the write scope' } },
          { status: 403 },
        ),
      ),
    );
    mountAt('/review');
    expect(
      await screen.findByText('You are not allowed to do that in this workspace.'),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Go to Settings' })).toBeVisible();
  });

  it('the member page does the same, rather than reading as "no such person"', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/members/:id', () =>
        HttpResponse.json(
          { error: { code: 'UNAUTHENTICATED', message: 'this endpoint needs a session' } },
          { status: 401 },
        ),
      ),
    );
    mountAt('/members/mem-1');
    expect(
      await screen.findByText('This session has ended, so nothing here has been read.'),
    ).toBeVisible();
  });
});

describe('daysAgo', () => {
  // The helper exists because an unstable value here is an infinite refetch;
  // that it is stable across the day is the whole property.
  it('is the same string for any two moments in the same day', () => {
    const noon = Date.parse('2026-09-08T12:00:00.000Z');
    const later = Date.parse('2026-09-08T23:59:59.000Z');
    expect(daysAgo(90, noon)).toBe(daysAgo(90, later));
    expect(daysAgo(90, noon)).toBe('2026-06-10T00:00:00.000Z');
  });

  it('moves when the day does', () => {
    const a = Date.parse('2026-09-08T12:00:00.000Z');
    const b = Date.parse('2026-09-09T12:00:00.000Z');
    expect(daysAgo(7, a)).not.toBe(daysAgo(7, b));
  });
});

describe('⌘K search', () => {
  // A refused search has no evidence for a claim that "Nobody matches".
  it('says a failed search failed, not that nobody matches', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    server.use(
      http.get('*/v1/members', ({ request }) =>
        new URL(request.url).searchParams.get('query')
          ? HttpResponse.json(
              { error: { code: 'DATABASE', message: 'database down' } },
              { status: 500 },
            )
          : HttpResponse.json({ members: [], total: 0, limit: 25 }),
      ),
    );
    await user.keyboard('{Meta>}k{/Meta}');
    await user.type(await screen.findByRole('textbox', { name: 'Search members' }), 'zzz');
    expect(await screen.findByText(/Could not search/, {}, { timeout: 4000 })).toBeVisible();
    expect(screen.queryByText(/Nobody matches/)).toBeNull();
  });

  it('asks the API once for a word, not once per keystroke', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    const before = recorded.filter((r) => r.path === '/v1/members').length;

    await user.keyboard('{Meta>}k{/Meta}');
    const box = await screen.findByRole('textbox', { name: 'Search members' });
    // Debouncing five typed characters avoids four cache entries and trigram
    // searches for prefixes nobody asked about.
    await user.type(box, 'priya');

    await waitFor(
      () => {
        const searches = recorded.filter(
          (r) => r.path === '/v1/members' && (r.search.get('query') ?? '') !== '',
        );
        expect(searches.at(-1)?.search.get('query')).toBe('priya');
      },
      { timeout: 2000 },
    );

    const after = recorded.filter((r) => r.path === '/v1/members').length;
    // One for the settled term, and the empty-term read the palette opens with.
    expect(after - before).toBeLessThanOrEqual(2);
    expect(
      recorded.filter((r) => r.path === '/v1/members' && r.search.get('query') === 'pri'),
    ).toHaveLength(0);
  });
});

describe('⌘K search, typed fast', () => {
  it('opens the person typed, not the top of the list from before the typing settled', async () => {
    const { user, router } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.keyboard('{Meta>}k{/Meta}');
    const box = await screen.findByRole('textbox', { name: 'Search members' });
    // The palette opens on the empty-term list, Priya first.
    expect(await screen.findByRole('button', { name: /Priya Raghunathan/ })).toBeVisible();

    // Faster than the 180ms debounce: Enter lands while the list on screen is
    // still the empty term's answer.
    await user.type(box, 'grace{Enter}');

    await waitFor(() => expect(router.state.location.pathname).toBe('/members/mem-2'));
  });

  it('opens the person typed when Enter lands after the typing settled but before its answer', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { OTHER_MEMBER } = await import('./server.js');
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = false;
    server.use(
      http.get('*/v1/members', async ({ request }) => {
        if (new URL(request.url).searchParams.get('query') !== 'grace') return undefined;
        asked = true;
        await held;
        return HttpResponse.json({ members: [OTHER_MEMBER], total: 1, limit: 25 });
      }),
    );
    const { user, router } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.keyboard('{Meta>}k{/Meta}');
    const box = await screen.findByRole('textbox', { name: 'Search members' });
    await user.type(box, 'grace');
    // The term has settled and its request is out; Enter must wait for the
    // answer rather than losing the navigation.
    await waitFor(() => expect(asked).toBe(true));
    await user.keyboard('{Enter}');
    release();
    await waitFor(() => expect(router.state.location.pathname).toBe('/members/mem-2'));
  });

  it('keeps an arrow pressed while the answer was out on the rows that arrive', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { OTHER_MEMBER } = await import('./server.js');
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = false;
    server.use(
      http.get('*/v1/members', async ({ request }) => {
        if (new URL(request.url).searchParams.get('query') !== 'grace') return undefined;
        asked = true;
        await held;
        return HttpResponse.json({ members: [OTHER_MEMBER], total: 1, limit: 25 });
      }),
      // No company called Grace: the rows that arrive are the people's.
      http.get('*/v1/organisations', () =>
        HttpResponse.json({ organisations: [], total: 0, limit: 25, sort: 'members' }),
      ),
    );
    const { user, router } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    await user.keyboard('{Meta>}k{/Meta}');
    const box = await screen.findByRole('textbox', { name: 'Search members' });
    await user.type(box, 'grace');
    await waitFor(() => expect(asked).toBe(true));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Priya/ })).toBeNull());
    // An arrow pressed before rows arrive must still allow Enter to open
    // the highlighted result once the answer arrives.
    await user.keyboard('{ArrowDown}');
    release();
    expect(await screen.findByRole('button', { name: /Grace/ })).toBeVisible();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/members/mem-2'));
  });
});

describe('overlays and focus', () => {
  it('hands focus back to what opened them', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');

    const opener = screen.getByRole('button', { name: 'How this score was calculated' });
    opener.focus();
    await user.click(opener);
    await screen.findByRole('dialog', { name: 'How this score was calculated' });

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'How this score was calculated' })).toBeNull(),
    );
    // Not `document.body`: a keyboard reviewer who pressed E twice would
    // otherwise start each Tab again from the top of the sidebar.
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});

describe('the queue as a screen reader meets it', () => {
  it('announces the selected pair and keeps its link keyboard accessible beside batch checkboxes', async () => {
    const { user } = mountAt('/review');
    await screen.findByText('Priya Raghunathan ↔ priyar');
    const list = screen.getByRole('region', { name: 'Pairs to review' });
    const options = within(list).getAllByRole('link');
    expect(options).toHaveLength(3);
    expect(options[0]).toHaveAttribute('aria-current', 'true');
    expect(options[0]).toHaveAttribute('tabindex', '0');
    await user.keyboard('j');
    await waitFor(() => expect(options[1]).toHaveAttribute('aria-current', 'true'));
    expect(list.querySelector('[aria-live]')).toHaveTextContent('Tomasz Wiśniewski');
    expect(options[0]).toHaveAttribute('tabindex', '-1');
  });
});

/**
 * Every sidebar row uses the same selected treatment (DESIGN.md rule 1):
 * a raised pill on grey chrome (`raised bg-raised`), a semibold ink label
 * and an accent icon.
 *
 * The class names are the assertion because they define that treatment
 * across screens.
 */
describe('the one selected nav treatment', () => {
  const painted = (link: HTMLElement) => ({
    raised: link.className.includes('bg-raised'),
    row: link.className.includes('rounded-control'),
    label: link.querySelector('.font-semibold.text-ink') !== null,
  });

  it.each([
    ['/', 'Home', 'a section'],
    ['/segments', 'Segments', 'a section'],
    ['/import', 'Members', 'the importer'],
    ['/review', 'Review & merge', 'the queue, which carries a count'],
    ['/sources', 'Sources', 'the health row'],
    ['/settings', 'Settings', 'the muted row at the foot'],
  ])('paints %s (%s — %s) exactly like the rest', async (path, label) => {
    mountAt(path);
    const link = await screen.findByRole('link', { name: label as string });
    expect(painted(link)).toEqual({ raised: true, row: true, label: true });
  });

  it('leaves every other entry unpainted', async () => {
    mountAt('/segments');
    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    const lit = within(nav)
      .getAllByRole('link')
      .filter((link) => link.className.includes('bg-raised'));
    expect(lit.map((link) => link.textContent)).toEqual(['Segments']);
  });
});

describe('sidebar counts', () => {
  it('nests open work under Home and removes both links when the last item closes', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    let issues = 1;
    server.use(
      http.get('/v1/attention/summary', () =>
        HttpResponse.json({
          issues,
          requests: 0,
          mine: issues,
          items: [],
          asOf: new Date().toISOString(),
        }),
      ),
    );
    const { queryClient } = mountAt('/');
    const item = await screen.findByRole('link', { name: /Needs attention 1 open/ });
    expect(item).toHaveAttribute('href', '/attention');
    expect(screen.getByRole('link', { name: 'Home' })).toBeVisible();
    expect(await screen.findByRole('region', { name: 'Needs attention' })).toHaveTextContent(
      '1 assigned to me',
    );
    issues = 0;
    await queryClient.invalidateQueries({ queryKey: ['attention'] });
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: /^Needs attention/ })).toBeNull(),
    );
    expect(screen.queryByRole('region', { name: 'Needs attention' })).toBeNull();
  });
  it('hides counts on a failed refresh and recovers on the next successful read', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    const { digestFixture } = await import('./digest-fixture.js');
    let fail = false;
    server.use(
      http.get('/v1/digest', () =>
        fail
          ? HttpResponse.json({ error: { code: 'DATABASE', message: 'offline' } }, { status: 503 })
          : HttpResponse.json(digestFixture()),
      ),
    );
    const { queryClient } = mountAt('/review');
    await screen.findByRole('link', {
      name: 'Activity 14 unanswered questions in the last 90 days',
    });
    fail = true;
    await queryClient.invalidateQueries({ queryKey: ['digest'] });
    expect(await screen.findByRole('link', { name: /^Home$/ })).toBeVisible();
    expect(await screen.findByRole('link', { name: /^Activity$/ })).toBeVisible();
    fail = false;
    await queryClient.invalidateQueries({ queryKey: ['digest'] });
    expect(
      await screen.findByRole('link', {
        name: 'Activity 14 unanswered questions in the last 90 days',
      }),
    ).toBeVisible();
  });

  it.each(['paused', 'never', 'no_recent_data', 'sink'])(
    'keeps %s sources neutral',
    async (state) => {
      const { server, http, HttpResponse } = await import('./failing.js');
      server.use(
        http.get('/v1/connections', () =>
          HttpResponse.json({ connections: [{ id: 'c1', internal: false, health: { state } }] }),
        ),
      );
      mountAt('/review');
      const source = await screen.findByRole('link', { name: 'Sources' });
      await waitFor(() => expect(source.querySelector('.bg-faint')).not.toBeNull());
      expect(source.querySelector('.bg-danger')).toBeNull();
      expect(source.querySelector('.bg-healthy')).toBeNull();
    },
  );
});
