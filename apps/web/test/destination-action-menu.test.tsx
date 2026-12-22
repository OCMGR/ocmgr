import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ActionMenu } from '../src/ui/ActionMenu.js';

it('focuses row actions, skips disabled actions, wraps arrows, and restores focus on Escape and selection', async () => {
  const user = userEvent.setup();
  const select = vi.fn();
  render(
    <ActionMenu
      name="Example"
      items={[
        { label: 'Edit', onSelect: select },
        { label: 'Unavailable', disabled: true, onSelect: select },
        { label: 'Archive', onSelect: select },
      ]}
    />,
  );
  const trigger = screen.getByRole('button');
  trigger.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('menuitem', { name: 'Archive' })).toHaveFocus();
  await user.keyboard('{ArrowDown}');
  expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
  await user.keyboard('{ArrowUp}');
  expect(screen.getByRole('menuitem', { name: 'Archive' })).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('menu')).toBeNull();
  expect(trigger).toHaveFocus();
  await user.keyboard('{ArrowDown}{Enter}');
  expect(select).toHaveBeenCalledOnce();
  expect(trigger).toHaveFocus();
  expect(screen.queryByRole('menu')).toBeNull();
});

it.each([false, true])(
  'dismisses row actions on Tab (backwards: %s) and continues outside the menu',
  async (backwards) => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Before</button>
        <ActionMenu name="Example" items={[{ label: 'Edit', onSelect: () => {} }]} />
        <button type="button">After</button>
      </>,
    );
    const trigger = screen.getByRole('button', { name: /Example/ });
    await user.click(trigger);
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveFocus();
    await user.tab({ shift: backwards });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: backwards ? 'Before' : 'After' })).toHaveFocus();
  },
);
