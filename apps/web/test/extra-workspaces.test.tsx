import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferredResponse, mountAt } from './render.js';
import { recorded, reset, SETTINGS, server, setAuth, setHosting, WORKSPACES } from './server.js';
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

  it.each(['hosted', 'self-hosted'])(
    'keeps the capped row focusable with the %s explanation',
    async (mode) => {
      SETTINGS.workspaceLimit = { used: 3, max: 3 };
      if (mode === 'hosted') setHosting();
      const { user } = await openMenu();
      const row = await screen.findByRole('menuitem', { name: /New workspace/ });
      await waitFor(() => expect(row).toHaveAttribute('aria-disabled', 'true'));
      expect(row).toHaveTextContent('3 of 3');
      expect(row).not.toBeDisabled();
      await user.hover(row);
      const tooltip = await screen.findByRole('tooltip');
      expect(tooltip).toHaveTextContent(
        mode === 'hosted' ? 'Your plan includes 3 workspaces' : 'This instance allows 3 workspaces',
      );
      expect(tooltip).toHaveTextContent(
        mode === 'hosted'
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
        mode === 'hosted' ? 'Your plan includes 3 workspaces' : 'This instance allows 3 workspaces',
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
    expect(screen.queryByText('Workspaces', { exact: true })).toBeNull();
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

  it('shows the count after creation when the instance has a limit', async () => {
    SETTINGS.workspaceLimit = { used: 2, max: 3 };
    await openDialog();
    expect(screen.getByText('3 of 3 after this one')).toBeVisible();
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

function sharedInstance(activeWorkspaceId = 'ws-2') {
  setAuth({ workspaces: EXTRA_WORKSPACES, activeWorkspaceId });
  setHosting();
  server.use(
    http.get('/v1/usage', () =>
      HttpResponse.json({
        family: familyUsage(activeWorkspaceId),
        months: [
          {
            month: '2026-12',
            totals: { events_in: 1, events_out: 2, events_in_backfill: 0, events_out_backfill: 0 },
            tone: { calls: 0, cap: 100, refunded: 0 },
            judgment: { calls: 0, cap: 100, refunded: 0 },
          },
        ],
        days: [],
        refreshed_at: null,
      }),
    ),
  );
}

describe('usage across the workspaces of one instance', () => {
  it('lists each workspace’s month in order and marks the current one', async () => {
    sharedInstance();
    mountAt('/settings?section=usage');
    const table = await screen.findByRole('table', { name: 'Usage by workspace' });
    expect(screen.getByText('December')).toBeVisible();
    const rows = within(table).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Lattice Community');
    expect(rows[1]).toHaveTextContent('120,000');
    expect(rows[2]).toHaveTextContent('Developer Community');
    expect(rows[3]).toHaveTextContent('Orbit RefugeesThis workspace');
    expect(within(table).getAllByText('This workspace')).toHaveLength(1);
  });

  it('has no table for a workspace on its own', async () => {
    setHosting();
    mountAt('/settings?section=usage');
    await screen.findByRole('region', { name: 'Daily data movement' });
    expect(screen.queryByRole('table', { name: 'Usage by workspace' })).toBeNull();
  });
});
