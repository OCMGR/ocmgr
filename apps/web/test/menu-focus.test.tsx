import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Menu, MenuItem, MoreMenu } from '../src/ui/primitives.js';

describe('Menu focus', () => {
  it.each(['{Enter}', ' ', '{ArrowDown}'])(
    'opens from %s into the first enabled control',
    async (key) => {
      const user = userEvent.setup();
      render(
        <Menu label="Actions">
          {(close) => (
            <>
              <button type="button" disabled>
                Unavailable
              </button>
              <MenuItem onClick={close}>Apply</MenuItem>
            </>
          )}
        </Menu>,
      );
      const trigger = screen.getByRole('button', { name: 'Actions' });
      expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      trigger.focus();
      await user.keyboard(key);
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('menuitem', { name: 'Apply' })).toHaveFocus();
    },
  );

  it.each(['escape', 'selection', 'callback'])('returns focus on %s', async (reason) => {
    const user = userEvent.setup();
    let closeMenu = () => {};
    render(
      <Menu label="Actions">
        {(close) => {
          closeMenu = close;
          return <MenuItem onClick={close}>Apply</MenuItem>;
        }}
      </Menu>,
    );
    const trigger = screen.getByRole('button', { name: 'Actions' });
    await user.click(trigger);
    const item = screen.getByRole('menuitem', { name: 'Apply' });
    item.focus();
    if (reason === 'escape') await user.keyboard('{Escape}');
    else if (reason === 'selection') await user.keyboard('{Enter}');
    else act(() => closeMenu());
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('does not restore focus on an outside click', async () => {
    const user = userEvent.setup();
    let closeMenu = () => {};
    render(
      <>
        <Menu label="Actions">
          {(close) => {
            closeMenu = close;
            return <MenuItem onClick={close}>Apply</MenuItem>;
          }}
        </Menu>
        <button type="button">Elsewhere</button>
      </>,
    );
    const trigger = screen.getByRole('button', { name: 'Actions' });
    await user.click(trigger);
    screen.getByRole('menuitem').focus();
    const focus = vi.spyOn(trigger, 'focus');
    const outside = screen.getByRole('button', { name: 'Elsewhere' });
    await user.click(outside);
    expect(screen.queryByRole('menu')).toBeNull();
    // A form's response may arrive after its menu was dismissed outside.
    act(() => closeMenu());
    expect(focus).not.toHaveBeenCalled();
    expect(outside).toHaveFocus();
  });

  it('focuses a form field on keyboard open and keeps it through rerenders', async () => {
    const user = userEvent.setup();
    function TagMenu() {
      const [tag, setTag] = useState('');
      return (
        <Menu label="Tag">
          {(close) => (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                close();
              }}
            >
              <input
                aria-label="Tag name"
                value={tag}
                onChange={(event) => setTag(event.target.value)}
              />
              <button type="submit">Save</button>
            </form>
          )}
        </Menu>
      );
    }
    render(<TagMenu />);
    const trigger = screen.getByRole('button', { name: 'Tag' });
    trigger.focus();
    await user.keyboard('{Enter}');
    const field = screen.getByRole('textbox', { name: 'Tag name' });
    expect(field).toHaveFocus();
    await user.keyboard('champion');
    expect(field).toHaveValue('champion');
    expect(field).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps column-style toggles open when the caller does not close', async () => {
    const user = userEvent.setup();
    function Columns() {
      const [selected, setSelected] = useState(false);
      return (
        <Menu label="Columns">
          {() => (
            <MenuItem selected={selected} onClick={() => setSelected(!selected)}>
              Name
            </MenuItem>
          )}
        </Menu>
      );
    }
    render(<Columns />);
    await user.click(screen.getByRole('button', { name: 'Columns' }));
    const item = screen.getByRole('menuitemradio', { name: 'Name' });
    await user.click(item);
    expect(screen.getByRole('menu')).toBeVisible();
    expect(item).toHaveAttribute('aria-checked', 'true');
    expect(item).toHaveFocus();
  });
});

it('moves between menu rows with the arrow keys, Home and End', async () => {
  const user = userEvent.setup();
  render(
    <Menu label="View">
      {(close) => (
        <>
          <input type="search" aria-label="Find a view" />
          <MenuItem selected onClick={close}>
            First
          </MenuItem>
          <button type="button" role="menuitem" disabled>
            Unavailable
          </button>
          <MenuItem selected={false} onClick={close}>
            Second
          </MenuItem>
          <MenuItem onClick={close}>New view</MenuItem>
          <input aria-label="Name" />
        </>
      )}
    </Menu>,
  );
  const trigger = screen.getByRole('button', { name: 'View' });
  // A click leaves the focus on the trigger; the down arrow then enters the menu.
  await user.click(trigger);
  expect(trigger).toHaveFocus();
  await user.keyboard('{ArrowDown}');
  const search = screen.getByRole('searchbox', { name: 'Find a view' });
  expect(search).toHaveFocus();
  const first = screen.getByRole('menuitemradio', { name: 'First' });
  const second = screen.getByRole('menuitemradio', { name: 'Second' });
  const last = screen.getByRole('menuitem', { name: 'New view' });
  await user.keyboard('ab{Home}');
  expect(search).toHaveFocus();
  await user.keyboard('{ArrowDown}');
  expect(first).toHaveFocus();
  await user.keyboard('{ArrowDown}');
  expect(second).toHaveFocus();
  await user.keyboard('{End}');
  expect(last).toHaveFocus();
  await user.keyboard('{ArrowDown}');
  expect(first).toHaveFocus();
  await user.keyboard('{ArrowUp}');
  expect(last).toHaveFocus();
  await user.keyboard('{Home}');
  expect(first).toHaveFocus();
  // Any other field in the menu keeps its own arrow keys.
  const name = screen.getByRole('textbox', { name: 'Name' });
  name.focus();
  await user.keyboard('{ArrowDown}');
  expect(name).toHaveFocus();
});

it('reaches a row that is off for a reason, so the reason can be read', async () => {
  const user = userEvent.setup();
  render(
    <Menu label="Actions">
      {(close) => (
        <>
          <MenuItem onClick={close}>Edit</MenuItem>
          <button type="button" role="menuitem" aria-disabled="true">
            Backfill
          </button>
          <button type="button" role="menuitem" disabled>
            Archive
          </button>
        </>
      )}
    </Menu>,
  );
  screen.getByRole('button', { name: 'Actions' }).focus();
  await user.keyboard('{ArrowDown}{ArrowDown}');
  expect(screen.getByRole('menuitem', { name: 'Backfill' })).toHaveFocus();
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
});

it('opens an accessible icon-only MoreMenu and restores focus after selection', async () => {
  const user = userEvent.setup();
  render(
    <MoreMenu
      label="Actions for Okta"
      triggerClassName="opacity-0 group-hover:opacity-100"
      align="left"
      placement="above"
    >
      {(close) => <MenuItem onClick={close}>Edit</MenuItem>}
    </MoreMenu>,
  );
  const trigger = screen.getByRole('button', { name: 'Actions for Okta' });
  expect(trigger).toHaveClass('size-8', 'rounded-control', 'opacity-0', 'group-hover:opacity-100');
  expect(trigger.querySelector('.disclosure')).toBeNull();
  expect(trigger.querySelectorAll('svg')).toHaveLength(1);
  expect(trigger.querySelectorAll('circle')).toHaveLength(3);
  trigger.focus();
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
  expect(screen.getByRole('menu').style.getPropertyValue('--popover-origin')).toBe('bottom left');
  await user.keyboard('{Enter}');
  expect(screen.queryByRole('menu')).toBeNull();
  expect(trigger).toHaveFocus();
});
