/**
 * A dialog keeps focus in its field while the screen behind it re-renders.
 *
 * Callers hand `Overlay` an inline `onClose`, so each render creates a new
 * function. The focus effect must not depend on that identity: a
 * background refetch would otherwise move focus away while somebody types.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { expect, it, vi } from 'vitest';
import { Overlay } from '../src/ui/Overlay.js';
import { Menu, MenuItem } from '../src/ui/primitives.js';

function Screen({ onClosed }: { onClosed: () => void }) {
  const [renders, setRenders] = useState(0);
  return (
    <>
      <button type="button" onClick={() => setRenders(renders + 1)}>
        Refetch {renders}
      </button>
      <Overlay title="Reason" onClose={() => onClosed()}>
        <textarea aria-label="Reason text" />
      </Overlay>
    </>
  );
}

it('keeps focus in the field across a re-render of the screen behind', () => {
  const onClosed = vi.fn();
  render(<Screen onClosed={onClosed} />);
  const field = screen.getByLabelText('Reason text');
  field.focus();
  expect(document.activeElement).toBe(field);
  // A re-render behind the dialog, without moving focus — what a refetch does.
  fireEvent.click(screen.getByRole('button', { name: /Refetch/ }));
  expect(screen.getByRole('button', { name: 'Refetch 1' })).toBeDefined();
  expect(document.activeElement).toBe(field);
  // Escape still reaches the latest onClose.
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(onClosed).toHaveBeenCalledTimes(1);
});

it('leaves focus in the field a dialog opens on', () => {
  render(
    <Overlay title="Search members" onClose={() => undefined}>
      {/* biome-ignore lint/a11y/noAutofocus: the behaviour under test. */}
      <input aria-label="Search" autoFocus />
    </Overlay>,
  );
  expect(document.activeElement).toBe(screen.getByLabelText('Search'));
});

/*
 * ⌘K opens over any dialog. Both listen on `document` in the capture phase,
 * so Escape must close only the palette and leave the underlying dialog
 * and any running bulk accept alone.
 */
it('closes only the dialog on top when two are open', () => {
  const under = vi.fn();
  const over = vi.fn();
  const view = render(
    <Overlay title="Accept everything above a score" onClose={under}>
      <p>running</p>
    </Overlay>,
  );
  view.rerender(
    <>
      <Overlay title="Accept everything above a score" onClose={under}>
        <p>running</p>
      </Overlay>
      <Overlay title="Search members" onClose={over}>
        <input aria-label="Search" />
      </Overlay>
    </>,
  );
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(over).toHaveBeenCalledTimes(1);
  expect(under).not.toHaveBeenCalled();
});

it('treats a dialog rendered inside another as the one on top', () => {
  const outer = vi.fn();
  const inner = vi.fn();
  render(
    <Overlay title="Outer" onClose={outer}>
      <Overlay title="Inner" onClose={inner}>
        <p>inner</p>
      </Overlay>
    </Overlay>,
  );
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(inner).toHaveBeenCalledTimes(1);
  expect(outer).not.toHaveBeenCalled();
});

it('gives a new modal keyboard ownership over a background picker', () => {
  const onClose = vi.fn();
  const menu = <Menu label="Columns">{() => <MenuItem onClick={() => {}}>Name</MenuItem>}</Menu>;
  const view = render(menu);
  fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
  expect(screen.getByRole('menu')).toBeVisible();
  // Cmd+K mounts Search without a pointer event to dismiss the old menu.
  view.rerender(
    <>
      {menu}
      <Overlay title="Search members" onClose={onClose}>
        <input aria-label="Search" />
      </Overlay>
    </>,
  );
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('dialog')).toHaveFocus();
});

it('leaves Escape to a picker inside the current modal', () => {
  const onClose = vi.fn();
  render(
    <Overlay title="Edit filter" onClose={onClose}>
      <Menu label="Choose field">{() => <MenuItem onClick={() => {}}>Name</MenuItem>}</Menu>
    </Overlay>,
  );
  const trigger = screen.getByRole('button', { name: 'Choose field' });
  fireEvent.click(trigger);
  expect(screen.getByRole('menu')).toBeVisible();
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
  expect(trigger).toHaveFocus();
  fireEvent.keyDown(trigger, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  'restores focus after dismissing a background menu (nested=%s)',
  async (nested) => {
    const user = userEvent.setup();
    function Example() {
      const [open, setOpen] = useState(false);
      useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'k' && event.metaKey) setOpen(true);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, []);
      return (
        <>
          <Menu label="Columns">
            {() =>
              nested ? (
                <Menu label="Advanced">{() => <MenuItem onClick={() => {}}>Name</MenuItem>}</Menu>
              ) : (
                <MenuItem onClick={() => {}}>Name</MenuItem>
              )
            }
          </Menu>
          {open && (
            <Overlay title="Search members" onClose={() => setOpen(false)}>
              {/* biome-ignore lint/a11y/noAutofocus: reproduce Search's focus behavior. */}
              <input aria-label="Search" autoFocus />
            </Overlay>
          )}
        </>
      );
    }
    render(<Example />);
    const trigger = screen.getByRole('button', { name: 'Columns' });
    trigger.focus();
    await user.keyboard('{Enter}');
    if (nested) await user.keyboard('{Enter}');
    const item = screen.getByRole('menuitem', { name: 'Name' });
    expect(item).toHaveFocus();
    fireEvent.keyDown(item, { key: 'k', metaKey: true });
    expect(screen.queryByRole('menu')).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
  },
);
