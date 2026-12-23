import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionMenu } from '../src/ui/ActionMenu.js';
import { Menu } from '../src/ui/primitives.js';
import { ToastHost, useToast } from '../src/ui/Toast.js';
import { mountAt } from './render.js';
import { bodyOf, recorded, reset, setAuth, WORKSPACES } from './server.js';

beforeEach(reset);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function portal(name?: string) {
  const panel = screen.getByRole('menu', name ? { name } : undefined);
  expect(panel.parentElement).toBe(document.body);
  expect(panel).toHaveClass('fixed', 'z-40');
  return within(panel);
}

describe('phone overlays', () => {
  it('offsets interactive, full-width phone toasts while retaining desktop dimensions', async () => {
    const run = vi.fn();
    function Trigger() {
      const toast = useToast();
      return (
        <button
          type="button"
          onClick={() => toast({ message: 'Saved', action: { label: 'Undo', run } })}
        >
          Save
        </button>
      );
    }
    const { container } = render(
      <ToastHost>
        <Trigger />
      </ToastHost>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const stack = container.querySelector('[aria-live="polite"]');
    expect(stack).toHaveClass(
      'z-50',
      'left-4',
      'right-4',
      'max-md:bottom-[calc(var(--mobile-bottom-bar-h,0px)+12px)]',
      'bottom-5',
      'md:left-5',
      'md:right-auto',
    );
    expect(stack?.firstElementChild).toHaveClass(
      'max-w-none',
      'md:max-w-[440px]',
      'pointer-events-auto',
    );
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([767, 768])(
    'flips above a trigger near the bottom and stays on screen (%ipx)',
    async (width) => {
      vi.stubGlobal('innerWidth', width);
      vi.stubGlobal('innerHeight', 800);
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: Element,
      ) {
        const isPanel = this.getAttribute('role') === 'menu';
        return {
          top: isPanel ? 0 : 700,
          bottom: isPanel ? 120 : 732,
          left: isPanel ? 0 : 10,
          right: isPanel ? 200 : 42,
          width: isPanel ? 200 : 32,
          height: isPanel ? 120 : 32,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });
      render(<ActionMenu name="Example" items={[{ label: 'Edit', onSelect: vi.fn() }]} />);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Actions for Example' }));
      const panel = screen.getByRole('menu');
      expect(panel).toHaveClass('min-w-[220px]', 'rounded-panel', 'bg-ground', 'py-1', 'floating');
      expect(panel.style.top).toBe('576px');
      expect(panel.style.left).toBe('8px');
      expect(panel.style.maxHeight).toBe('480px');
    },
  );

  it('portals sink actions with disabled reasons and retains arrow keys, selection and focus return', async () => {
    const select = vi.fn();
    render(
      <ActionMenu
        name="Snowflake"
        items={[
          { label: 'Verify', onSelect: select },
          {
            label: 'Backfill',
            onSelect: select,
            disabled: true,
            title: 'Verify first',
            docsHref: '/help',
          },
          { label: 'Archive', onSelect: select },
        ]}
      />,
    );
    const user = userEvent.setup();
    const trigger = screen.getByRole('button', { name: 'Actions for Snowflake' });
    await user.click(trigger);
    const menu = portal();
    expect(menu.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Verify',
      'Backfill',
      'Archive',
    ]);
    expect(menu.getByRole('menuitem', { name: 'Verify' })).toHaveFocus();
    await user.keyboard('{End}');
    expect(menu.getByRole('menuitem', { name: 'Archive' })).toHaveFocus();
    await user.keyboard('{Home}{ArrowDown}');
    const disabled = menu.getByRole('menuitem', { name: 'Backfill' });
    expect(disabled).toHaveFocus();
    expect(disabled).toHaveAttribute('aria-disabled', 'true');
    await user.hover(disabled);
    expect(await screen.findByRole('dialog', { name: 'Backfill' })).toHaveTextContent(
      'Verify first',
    );
    await user.click(disabled);
    expect(select).not.toHaveBeenCalled();
    await user.click(menu.getByRole('menuitem', { name: 'Verify' }));
    expect(select).toHaveBeenCalledOnce();
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole('menu')).toBeNull();
    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each(['menu', 'dialog'] as const)(
    'portals the segment %s without changing its trigger or handlers',
    async (role) => {
      const select = vi.fn();
      render(
        <Menu
          name="Member status"
          label="Status"
          triggerTitle="Set status"
          rowsOnly={role === 'menu'}
          role={role}
        >
          {(close) => (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  select();
                  close();
                }}
              >
                Engaged
              </button>
              <button type="button" role="menuitem">
                Done
              </button>
            </>
          )}
        </Menu>,
      );
      const user = userEvent.setup();
      const trigger = screen.getByRole('button', { name: 'Member status' });
      await user.click(trigger);
      const panel = screen.getByRole(role, { name: 'Member status' });
      expect(panel.parentElement).toBe(document.body);
      expect(trigger).toHaveAttribute('title', 'Set status');
      expect(
        within(panel)
          .getAllByRole('menuitem')
          .map((item) => item.textContent),
      ).toEqual(['Engaged', 'Done']);
      if (role === 'menu') {
        expect(within(panel).getByText('Engaged')).toHaveFocus();
        await user.keyboard('{ArrowDown}');
        expect(within(panel).getByText('Done')).toHaveFocus();
      }
      await user.click(within(panel).getByText('Engaged'));
      expect(select).toHaveBeenCalledOnce();
      expect(trigger).toHaveFocus();
      await user.click(trigger);
      await user.keyboard('{Escape}');
      expect(screen.queryByRole(role, { name: 'Member status' })).toBeNull();
      expect(trigger).toHaveFocus();
    },
  );

  it('portals routing actions and condition choices, and leaves the editor open on Escape', async () => {
    const { user } = mountAt('/settings?section=routing');
    await user.click(
      await screen.findByRole('button', { name: 'More actions for New issues → #support' }),
    );
    const menu = portal();
    expect(menu.getAllByRole('menuitem').map((item) => item.textContent)).toContain(
      'Send a test message',
    );
    expect(menu.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(menu.getByRole('menuitem', { name: 'Send a test message' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Slack · Lattice')).toBeVisible();
    expect(recorded.some((r) => r.path.endsWith('/test'))).toBe(false);
    await user.click(await screen.findByRole('button', { name: 'Send sample' }));
    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() =>
      expect(recorded.some((r) => r.path.includes('/test') && r.method === 'POST')).toBe(true),
    );
    await user.click(screen.getByRole('button', { name: 'New rule' }));
    const dialog = await screen.findByRole('dialog', { name: 'New rule' });
    const add = within(dialog).getByRole('button', { name: '+ Add condition' });
    await user.click(add);
    await user.click(portal().getByRole('menuitem', { name: 'Member' }));
    expect(within(dialog).getByRole('combobox', { name: 'Member' })).toBeInTheDocument();
    await user.click(add);
    portal();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(dialog).toBeInTheDocument();
    expect(add).toHaveFocus();
  });

  it('portals the workspace picker and still switches workspaces', async () => {
    setAuth({ workspaces: WORKSPACES });
    const { user, reload } = mountAt('/');
    await user.click(await screen.findByRole('button', { name: /Lattice Community/ }));
    const menu = portal();
    expect(menu.getByRole('menuitem', { name: /New workspace/ })).toBeInTheDocument();
    await user.click(menu.getByRole('menuitemradio', { name: /Second Community/ }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(bodyOf(recorded.find((r) => r.path === '/auth/organization/set-active'))).toEqual({
      organizationId: 'ws-2',
    });
  });

  it('portals the account menu, returns focus on Escape and still signs out', async () => {
    const { user, reload } = mountAt('/');
    const trigger = await screen.findByRole('button', { name: 'Your account' });
    await user.click(trigger);
    expect(portal().getByRole('menuitem', { name: 'Account' })).toHaveAttribute('href', '/account');
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    await user.click(portal().getByRole('menuitem', { name: 'Sign out' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });
});
