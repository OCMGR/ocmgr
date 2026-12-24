import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { activityHref } from '../src/lib/href.js';
import { sourceDisplayName } from '../src/lib/language.js';
import { FieldPicker } from '../src/screens/FilterBuilder.js';
import { Menu, MenuItem } from '../src/ui/primitives.js';
import { Tooltip } from '../src/ui/Tooltip.js';
import { mountAt } from './render.js';
import { recorded } from './server.js';

describe('reviewed UI interactions', () => {
  it('does not turn repository references into invented hostnames', () => {
    expect(activityHref({ ref: 'org/webhooks' })).toBeUndefined();
    expect(activityHref({ ref: 'org/billing' })).toBeUndefined();
    expect(activityHref({ url: 'javascript:alert(1)', ref: 'org/docs' })).toBeUndefined();
    expect(activityHref({ ref: 'https://github.com/org/repo/issues/3' })).toBe(
      'https://github.com/org/repo/issues/3',
    );
    expect(activityHref({ url: 'https://forum.example.com/t/4', ref: 'topic:4' })).toBe(
      'https://forum.example.com/t/4',
    );
  });

  it('hides fixture generation details while preserving real source names', () => {
    expect(sourceDisplayName('fixture github (200 humans, seed 7, medium)')).toBe('GitHub');
    expect(sourceDisplayName('fixture slack-2 (200 humans, seed 7, medium)')).toBe('Slack 2');
    expect(sourceDisplayName('Discourse test forum')).toBe('Discourse test forum');
  });

  it('dismisses a clicked tooltip even while the navigation link retains focus', () => {
    vi.useFakeTimers();
    try {
      render(
        <Tooltip content="Open the member list">
          <a href="#members">Members</a>
        </Tooltip>,
      );
      const link = screen.getByRole('link', { name: 'Members' });
      fireEvent.pointerEnter(link);
      act(() => vi.advanceTimersByTime(300));
      expect(screen.getByRole('tooltip')).toBeVisible();
      fireEvent.pointerDown(link);
      act(() => link.focus());
      fireEvent.pointerLeave(link);
      act(() => vi.advanceTimersByTime(300));
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(link).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it('portals conditions out of clipped containers and closes the previous picker', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <div style={{ overflow: 'auto', height: 40 }}>
        <FieldPicker label="First condition" fields={[]} onPick={() => {}} />
        <FieldPicker label="Second condition" fields={[]} onPick={() => {}} />
      </div>,
    );
    await user.click(screen.getByRole('button', { name: 'First condition' }));
    expect(container.contains(screen.getByLabelText('Search filters'))).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Second condition' }));
    expect(screen.getAllByLabelText('Search filters')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'First condition' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('Search filters')).toBeNull();
    expect(screen.getByRole('button', { name: 'Second condition' })).toHaveFocus();
  });

  it('keeps a nested menu open while choosing its child', async () => {
    const user = userEvent.setup();
    render(
      <Menu label="Filters">
        {() => (
          <Menu label="Activity tag">
            {(close) => <MenuItem onClick={close}>Feedback</MenuItem>}
          </Menu>
        )}
      </Menu>,
    );
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'Activity tag' }));
    expect(screen.getAllByRole('menu')).toHaveLength(2);
    await user.click(screen.getByRole('menuitem', { name: 'Feedback' }));
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Activity tag' })).toHaveFocus();
  });

  it('closes a portaled picker when its form is disabled during a save', async () => {
    const user = userEvent.setup();
    const form = (disabled: boolean) => (
      <fieldset disabled={disabled}>
        <FieldPicker fields={[]} onPick={() => {}} />
      </fieldset>
    );
    const { rerender } = render(form(false));
    await user.click(screen.getByRole('button', { name: '+ Condition' }));
    expect(screen.getByRole('dialog')).toBeVisible();
    rerender(form(true));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps a panel on screen by its layout size, not its size while it scales in', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(660);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(700, 100, 640, 291),
    );
    vi.stubGlobal('innerWidth', 1000);
    render(<FieldPicker fields={[]} onPick={() => {}} />);
    await userEvent.setup().click(screen.getByRole('button', { name: '+ Condition' }));
    // 1000 wide, less the 660 panel and an 8 pixel margin.
    expect(screen.getByRole('dialog')).toHaveStyle({ left: '332px' });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not silently hide older first contributions behind a default date filter', async () => {
    mountAt('/activity?view=first');
    await waitFor(() =>
      expect(
        recorded.some(
          (r) => r.path === '/v1/activity' && r.search.get('first_contribution') === 'true',
        ),
      ).toBe(true),
    );
    const request = recorded.find(
      (r) => r.path === '/v1/activity' && r.search.get('first_contribution') === 'true',
    );
    expect(request?.search.has('since')).toBe(false);
  });
});
