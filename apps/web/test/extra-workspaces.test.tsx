import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferredResponse, mountAt } from './render.js';
import { recorded, reset, SETTINGS, server, setAuth, setBilling, WORKSPACES } from './server.js';
import { EXTRA_WORKSPACES, familyUsage } from './workspace-fixtures.js';

beforeEach(reset);

async function openMenu() {
  const view = mountAt('/');
  await view.user.click(await screen.findByRole('button', { name: /Lattice Community/ }));
  return view;
}

async function openDialog() {
  const view = await openMenu();
  const newRow = screen.getByRole('menuitem', { name: /New workspace/ });
  await waitFor(() => expect(newRow).not.toHaveAttribute('aria-disabled', 'true'));
  await view.user.click(newRow);
  await screen.findByRole('dialog', { name: 'New workspace' });
  return view;
}

describe('extra workspace switcher and creation', () => {
  it('offers an owner with one workspace a menu and creation, without an invented cap', async () => {
    await openMenu();
    const menu = screen.getByRole('menu');
    expect(within(menu).getAllByRole('menuitemradio')).toHaveLength(1);
    expect(within(menu).getByRole('menuitem', { name: 'New workspace' })).toBeVisible();
    expect(menu).not.toHaveTextContent(/\d+ of \d+/);
  });

  it.each(['member', 'viewer'] as const)(
    'hides creation for a %s, including with several workspaces',
    async (role) => {
      setAuth({ role, workspaces: WORKSPACES });
      await openMenu();
      expect(screen.queryByRole('menuitem', { name: /New workspace/ })).toBeNull();
      expect(screen.queryByRole('separator')).toBeNull();
    },
  );

  it('shows the instance count in the new row', async () => {
    SETTINGS.workspaceLimit = { used: 2, max: 3 };
    await openMenu();
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: /New workspace/ })).toHaveTextContent('2 of 3'),
    );
  });

  it.each(['polar', 'off'])(
    'keeps the capped row focusable with the %s explanation',
    async (mode) => {
      SETTINGS.workspaceLimit = { used: 3, max: 3 };
      setBilling({ mode });
      const { user } = await openMenu();
      const row = await screen.findByRole('menuitem', { name: /New workspace/ });
      await waitFor(() => expect(row).toHaveAttribute('aria-disabled', 'true'));
      expect(row).toHaveTextContent('3 of 3');
      expect(row).not.toBeDisabled();
      await user.hover(row);
      const tooltip = await screen.findByRole('tooltip');
      expect(tooltip).toHaveTextContent(
        mode === 'polar' ? 'Your plan includes 3 workspaces' : 'This instance allows 3 workspaces',
      );
      expect(tooltip).toHaveTextContent(
        mode === 'polar'
          ? 'Ask OCMGR support for more.'
          : 'Raise OCMGR_MAX_WORKSPACES to add more.',
      );
      await user.unhover(row);
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
      // As in tooltip.test.tsx, model keyboard focus: jsdom retains pointer modality.
      const matches = row.matches.bind(row);
      vi.spyOn(row, 'matches').mockImplementation(
        (selector) => selector === ':focus-visible' || matches(selector),
      );
      act(() => row.focus());
      expect(row).toHaveFocus();
      expect(await screen.findByRole('tooltip')).toHaveTextContent(
        mode === 'polar' ? 'Your plan includes 3 workspaces' : 'This instance allows 3 workspaces',
      );
      expect(row).toHaveAttribute('aria-describedby', tooltip.id);
      await user.keyboard('{Enter}');
      await user.click(row);
      expect(screen.queryByRole('dialog')).toBeNull();
    },
  );

  it('autofocuses Name, trims and submits on Enter, refreshes membership and switches', async () => {
    const { user, reload } = await openDialog();
    const name = screen.getByRole('textbox', { name: 'Name' });
    expect(name).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Create workspace' })).toBeDisabled();
    expect(screen.queryByRole('definition', { name: 'Shared plan' })).toBeNull();
    expect(screen.queryByText('Plan', { exact: true })).toBeNull();
    await user.type(name, '  New community  {Enter}');
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(
      recorded.find((request) => request.path === '/v1/workspaces' && request.method === 'POST')
        ?.body,
    ).toEqual({ name: 'New community' });
    expect(
      recorded.find((request) => request.path === '/auth/organization/set-active')?.body,
    ).toEqual({ organizationId: 'ws-new' });
    const createdAt = recorded.findIndex((request) => request.path === '/v1/workspaces');
    const switchedAt = recorded.findIndex(
      (request) => request.path === '/auth/organization/set-active',
    );
    expect(
      recorded.slice(createdAt + 1, switchedAt).some((request) => request.path === '/auth/context'),
    ).toBe(true);
    expect(
      recorded.slice(createdAt + 1, switchedAt).some((request) => request.path === '/v1/settings'),
    ).toBe(true);
  });

  it('retries only the switch when creation succeeded', async () => {
    server.use(
      http.post(
        '/auth/organization/set-active',
        () => HttpResponse.json({ message: 'Try again' }, { status: 503 }),
        { once: true },
      ),
    );
    const { user, reload } = await openDialog();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'New community{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Created New community.');
    await user.click(screen.getByRole('button', { name: 'Open workspace' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(recorded.filter((r) => r.method === 'POST' && r.path === '/v1/workspaces')).toHaveLength(
      1,
    );
  });

  it('closes with Escape and restores the switcher focus', async () => {
    const { user } = await openDialog();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: /Lattice Community/ })).toHaveFocus();
  });

  it('shows the actual billing parent and tier, and the count after creation', async () => {
    setBilling({
      mode: 'polar',
      tier: 'pro',
      billingWorkspace: { id: 'parent', name: 'Parent Community' },
    });
    SETTINGS.workspaceLimit = { used: 2, max: 3 };
    await openDialog();
    expect(screen.getByText("Shares Parent Community's Pro plan")).toBeVisible();
    expect(screen.getByText('3 of 3 after this one')).toBeVisible();
  });

  it('omits the plan band count without a cap', async () => {
    setBilling({ mode: 'polar', tier: 'starter' });
    await openDialog();
    expect(screen.getByText("Shares Lattice Community's Starter plan")).toBeVisible();
    expect(screen.queryByText(/after this one/)).toBeNull();
  });

  it('keeps a CONFLICT message and hint inline, and does not switch', async () => {
    server.use(
      http.post('/v1/workspaces', () =>
        HttpResponse.json(
          {
            error: {
              code: 'CONFLICT',
              message: 'Workspace limit reached.',
              hint: 'OCMGR_MAX_WORKSPACES is 3.',
            },
          },
          { status: 409 },
        ),
      ),
    );
    const { user } = await openDialog();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Another{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Workspace limit reached. OCMGR_MAX_WORKSPACES is 3.',
    );
    expect(screen.getByRole('dialog')).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Another');
    expect(recorded.some((request) => request.path === '/auth/organization/set-active')).toBe(
      false,
    );
  });

  it('does not switch after a pending creation is dismissed', async () => {
    const pending = deferredResponse();
    server.use(
      http.post('/v1/workspaces', async () => {
        await pending.promise;
        return HttpResponse.json({
          id: 'ws-new',
          name: 'Another',
          slug: 'another',
          billingWorkspaceId: 'ws-1',
        });
      }),
    );
    const { user, queryClient } = await openDialog();
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Another{Enter}');
    await screen.findByRole('button', { name: 'Creating…' });
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(recorded.some((request) => request.path === '/auth/organization/set-active')).toBe(
      false,
    );
  });
});

function sharedBilling(child = true, capped = true) {
  const parent = { id: 'ws-1', name: 'Lattice Community' };
  setAuth({ workspaces: EXTRA_WORKSPACES, activeWorkspaceId: child ? 'ws-2' : 'ws-1' });
  setBilling({
    mode: 'polar',
    status: 'active',
    tier: 'pro',
    billingWorkspace: child ? parent : null,
  });
  SETTINGS.billingWorkspace = child ? parent : null;
  SETTINGS.workspaceLimit = capped ? { used: 3, max: 3 } : null;
  server.use(
    http.get('/v1/usage', () =>
      HttpResponse.json({
        billing: 'polar',
        family: familyUsage(child ? 'ws-2' : 'ws-1'),
        included_events: 250_000,
        months: [{ month: '2026-12', totals: { events_in: 1, events_out: 2 } }],
        days: [],
      }),
    ),
  );
}

describe('billing family', () => {
  it('shows child plan facts and ordered family usage with no checkout or portal', async () => {
    sharedBilling();
    mountAt('/settings?section=billing');
    expect(
      await screen.findByText('Orbit Refugees is billed with Lattice Community.'),
    ).toBeVisible();
    const table = await screen.findByRole('table', { name: 'Usage by workspace' });
    expect(screen.getByText('December')).toBeVisible();
    expect(screen.getByText('183,514')).toBeVisible();
    expect(await screen.findByRole('region', { name: 'Daily data movement' })).toBeVisible();
    expect(screen.queryByRole('spinbutton', { name: 'Monthly overage event cap' })).toBeNull();
    expect(screen.getByText('of 250,000')).toBeVisible();
    expect(screen.getByText('of 3')).toBeVisible();
    expect(screen.getByText('Pro')).toBeVisible();
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Lattice CommunityHolds the plan');
    expect(rows[2]).toHaveTextContent('Developer Community');
    expect(rows[3]).toHaveTextContent('Orbit RefugeesThis workspace');
    expect(rows[1]).toHaveTextContent('120,000');
    for (const label of [/Manage subscription/, /Invoices/, /trial/, /Subscribe again/])
      expect(screen.queryByRole('button', { name: label })).toBeNull();
  });

  it('opens the parent Billing page on a fresh tenant document', async () => {
    sharedBilling();
    const { user, reload } = mountAt('/settings?section=billing');
    await user.click(await screen.findByRole('button', { name: 'Open Lattice Community billing' }));
    await waitFor(() => expect(reload).toHaveBeenCalledWith('billing'));
    expect(
      recorded.find((request) => request.path === '/auth/organization/set-active')?.body,
    ).toEqual({ organizationId: 'ws-1' });
    expect(screen.getByRole('status')).toHaveTextContent('Your session changed');
  });

  it('explains an inaccessible parent and omits the cap note when uncapped', async () => {
    sharedBilling(true, false);
    setAuth({ workspaces: EXTRA_WORKSPACES.filter((workspace) => workspace.id !== 'ws-1') });
    const { user } = mountAt('/settings?section=billing');
    const open = await screen.findByRole('button', { name: 'Open Lattice Community billing' });
    expect(open).toBeDisabled();
    await user.hover(open.parentElement as HTMLElement);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'You are not a member of Lattice Community',
    );
    expect(screen.queryByText('of 3')).toBeNull();
  });

  it('keeps parent billing controls and adds the family table', async () => {
    sharedBilling(false);
    mountAt('/settings?section=billing');
    expect(await screen.findByRole('button', { name: 'Manage subscription' })).toBeVisible();
    const table = await screen.findByRole('table', { name: 'Usage by workspace' });
    expect(table).toHaveTextContent('Holds the plan');
    expect(table).not.toHaveTextContent('This workspace');
  });

  it('has no family table on a standalone parent', async () => {
    setBilling({ mode: 'polar', status: 'active' });
    mountAt('/settings?section=billing');
    await screen.findByRole('region', { name: 'Daily data movement' });
    expect(screen.queryByRole('table', { name: 'Usage by workspace' })).toBeNull();
  });
});
