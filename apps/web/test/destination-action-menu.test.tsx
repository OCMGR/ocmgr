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

it.each(['keyboard', 'pointer'])(
  'keeps a disabled action’s help link reachable by %s',
  async (input) => {
    const user = userEvent.setup();
    // Wide screen: the explanation is portalled beside the menu.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(50, 50, 200, 60),
    );
    const select = vi.fn();
    render(
      <ActionMenu
        name="Snowflake"
        items={[
          { label: 'Verify', onSelect: select },
          {
            label: 'Backfill',
            disabled: true,
            title: 'Verify first',
            docsHref: '/help',
            onSelect: select,
          },
          { label: 'Archive', onSelect: select },
        ]}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Actions for Snowflake' }));
    const row = screen.getByRole('menuitem', { name: 'Backfill' });
    const matches = row.matches.bind(row);
    vi.spyOn(row, 'matches').mockImplementation(
      (selector) => selector === ':focus-visible' || matches(selector),
    );
    await user.keyboard('{ArrowDown}');
    const link = screen.getByRole('link', { name: /Learn more/ });
    expect(screen.getByRole('menu')).not.toContainElement(link);
    if (input === 'keyboard') {
      await user.tab();
      expect(link).toHaveFocus();
      await user.tab({ shift: true });
      expect(row).toHaveFocus();
      await user.tab();
      await user.tab();
      expect(screen.getByRole('menuitem', { name: 'Archive' })).toHaveFocus();
    } else {
      const clicked = vi.fn((event: Event) => event.preventDefault());
      link.addEventListener('click', clicked);
      await user.pointer({ target: link, keys: '[MouseLeft>]' });
      expect(link).toBeInTheDocument();
      await user.pointer({ keys: '[/MouseLeft]' });
      expect(clicked).toHaveBeenCalledOnce();
    }
    expect(select).not.toHaveBeenCalled();
  },
);

it('explains a disabled action on tap without running it or inventing a help link', async () => {
  const user = userEvent.setup();
  const select = vi.fn();
  render(
    <ActionMenu
      name="Example"
      items={[
        { label: 'Verify', onSelect: select },
        { label: 'Backfill', disabled: true, title: 'Verify first', onSelect: select },
      ]}
    />,
  );
  await user.click(screen.getByRole('button', { name: 'Actions for Example' }));
  const row = screen.getByRole('menuitem', { name: 'Backfill' });
  await user.pointer({ keys: '[TouchA]', target: row });
  expect(screen.getByRole('tooltip')).toHaveTextContent('Verify first');
  expect(screen.queryByRole('link')).toBeNull();
  expect(select).not.toHaveBeenCalled();
});
