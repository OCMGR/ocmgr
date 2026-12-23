import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Overlay } from '../src/ui/Overlay.js';
import { Control } from '../src/ui/primitives.js';
import { Tooltip } from '../src/ui/Tooltip.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
// jsdom's :focus-visible heuristic retains the last mouse/key target across
// programmatic focus (including roving radio focus). Model keyboard focus
// explicitly; browser validation also exercises the native pseudo-class.
function keyboardFocus(node: HTMLElement) {
  const matches = node.matches.bind(node);
  vi.spyOn(node, 'matches').mockImplementation(
    (selector) => selector === ':focus-visible' || matches(selector),
  );
  act(() => node.focus());
}
function touch(node: HTMLElement) {
  // A finger also enters before it presses and leaves when it lifts.
  for (const type of ['pointerover', 'pointerdown', 'pointerup', 'pointerout']) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'pointerType', { value: 'touch' });
    fireEvent(node, event);
  }
}
describe('Tooltip', () => {
  it('waits 300ms, bridges the gap, stays hovered and closes after 100ms', () => {
    render(<Tooltip content="A definition">Active members</Tooltip>);
    const trigger = screen.getByText('Active members');
    expect(trigger).toHaveAttribute('tabindex', '0');
    expect(trigger).toHaveClass('tip-trigger');
    fireEvent.pointerEnter(trigger);
    advance(299);
    expect(screen.queryByRole('tooltip')).toBeNull();
    advance(1);
    const tip = screen.getByRole('tooltip');
    expect(trigger).toHaveAttribute('aria-describedby', tip.id);
    fireEvent.pointerLeave(trigger);
    advance(99);
    fireEvent.pointerEnter(tip);
    advance(1000);
    expect(screen.getByRole('tooltip')).toBeVisible();
    fireEvent.pointerLeave(tip);
    advance(99);
    expect(screen.getByRole('tooltip')).toBeVisible();
    advance(1);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(trigger).not.toHaveAttribute('aria-describedby');
    advance(150);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });
  it('cancels a pending hover and scans recently closed neighbours immediately', () => {
    render(
      <>
        <Tooltip content="First">One</Tooltip>
        <Tooltip content="Second">Two</Tooltip>
      </>,
    );
    const one = screen.getByText('One');
    const two = screen.getByText('Two');
    fireEvent.pointerEnter(one);
    advance(100);
    fireEvent.pointerLeave(one);
    advance(300);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerEnter(one);
    advance(300);
    fireEvent.pointerLeave(one);
    advance(100);
    fireEvent.pointerEnter(two);
    advance(0);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Second');
  });
  it('waits for a pause on every row of a pick list and opens beside the list', () => {
    const list = createRef<HTMLDivElement>();
    render(
      <div ref={list}>
        <Tooltip content="First" list={list}>
          <button type="button">One</button>
        </Tooltip>
        <Tooltip content="Second" list={list}>
          <button type="button">Two</button>
        </Tooltip>
      </div>,
    );
    const box = (left: number, top: number, width: number, height: number) =>
      new DOMRect(left, top, width, height);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    rect.mockImplementation(function (this: Element) {
      if (this === list.current) return box(100, 100, 300, 60);
      return this.tagName === 'BUTTON' ? box(100, 130, 300, 30) : box(0, 0, 200, 50);
    });
    const one = screen.getByRole('button', { name: 'One' });
    const two = screen.getByRole('button', { name: 'Two' });
    fireEvent.pointerEnter(one);
    advance(699);
    expect(screen.queryByRole('tooltip')).toBeNull();
    advance(1);
    expect(screen.getByRole('tooltip')).toHaveTextContent('First');
    expect(screen.getByRole('tooltip')).toHaveStyle({ left: '408px', top: '120px' });
    fireEvent.pointerLeave(one);
    advance(100);
    fireEvent.pointerEnter(two);
    advance(699);
    expect(screen.queryByRole('tooltip')).toBeNull();
    advance(1);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Second');
    fireEvent.pointerLeave(two);
    advance(100);
    keyboardFocus(one);
    expect(screen.getByRole('tooltip')).toHaveTextContent('First');
    rect.mockRestore();
  });
  it.each([
    ['above', 300, 300, false, { left: '20px', top: '242px' }],
    ['below', 40, 300, false, { left: '20px', top: '348px' }],
    ['after the last row', 40, 552, false, undefined],
    ['in the dock', 300, 300, true, undefined],
  ])(
    'in a small window, explains a pick list %s and never over a row',
    (_, top, height, docked, at) => {
      const list = createRef<HTMLDivElement>();
      const dock = createRef<HTMLDivElement>();
      render(
        <div ref={list}>
          <Tooltip content="First" list={list} {...(docked ? { dock } : {})}>
            <button type="button">One</button>
          </Tooltip>
          <Tooltip content="Second" list={list} {...(docked ? { dock } : {})}>
            <button type="button">Two</button>
          </Tooltip>
          {docked && <div ref={dock} />}
        </div>,
      );
      vi.stubGlobal('innerWidth', 768);
      vi.stubGlobal('innerHeight', 600);
      const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect');
      rect.mockImplementation(function (this: Element) {
        if (this === list.current) return new DOMRect(20, top, 660, height);
        return this.tagName === 'BUTTON'
          ? new DOMRect(20, top, 660, 30)
          : new DOMRect(0, 0, 200, 50);
      });
      const one = screen.getByRole('button', { name: 'One' });
      keyboardFocus(one);
      const tip = screen.getByRole('tooltip');
      expect(tip).toHaveTextContent('First');
      expect(one).toHaveAttribute('aria-describedby', tip.id);
      if (at) {
        expect(tip.parentElement).toBe(document.body);
        expect(tip).toHaveStyle(at);
      } else {
        // In the flow of the list, so it takes its own space.
        expect(tip.parentElement).toBe(docked ? dock.current : list.current);
        expect(tip).not.toHaveClass('fixed');
        expect(list.current?.lastElementChild).toBe(docked ? dock.current : tip);
        // The next row's explanation replaces it at once; two never stack.
        keyboardFocus(screen.getByRole('button', { name: 'Two' }));
        expect(list.current).not.toHaveTextContent('First');
        expect(screen.getByRole('tooltip')).toHaveTextContent('Second');
      }
      rect.mockRestore();
      vi.unstubAllGlobals();
    },
  );
  it('opens on keyboard focus, preserves child handlers and refs, and only opens one', () => {
    const focus = vi.fn();
    const ref = createRef<HTMLButtonElement>();
    render(
      <>
        <Tooltip content="First">
          <Control ref={ref} onFocus={focus}>
            One
          </Control>
        </Tooltip>
        <Tooltip content="Second">Two</Tooltip>
      </>,
    );
    keyboardFocus(screen.getByRole('button', { name: 'One' }));
    expect(focus).toHaveBeenCalledOnce();
    expect(screen.getByRole('tooltip')).toHaveTextContent('First');
    expect(ref.current).not.toHaveClass('tip-trigger');
    keyboardFocus(screen.getByText('Two'));
    expect(screen.getAllByRole('tooltip')).toHaveLength(1);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Second');
  });
  it('does not open on pointer focus without focus-visible', () => {
    render(
      <Tooltip content="Explanation">
        <button type="button">Action</button>
      </Tooltip>,
    );
    const trigger = screen.getByRole('button', { name: 'Action' });
    const matches = trigger.matches.bind(trigger);
    vi.spyOn(trigger, 'matches').mockImplementation((selector) =>
      selector === ':focus-visible' ? false : matches(selector),
    );
    act(() => trigger.focus());
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
  it('Escape dismisses before a parent dialog and suppresses reopening until re-entry', () => {
    const parent = vi.fn();
    document.addEventListener('keydown', parent);
    render(<Tooltip content="Explanation">Label</Tooltip>);
    const trigger = screen.getByText('Label');
    keyboardFocus(trigger);
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(parent).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
    fireEvent.pointerEnter(trigger);
    advance(500);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerLeave(trigger);
    fireEvent.pointerEnter(trigger);
    advance(300);
    expect(screen.getByRole('tooltip')).toBeVisible();
    document.removeEventListener('keydown', parent);
  });
  it('takes Escape and portal Tab before the real modal capture handler', () => {
    const close = vi.fn();
    render(
      <Overlay title="Parent" onClose={close}>
        <Tooltip content="Explanation" docsHref="https://ocmgr.com/docs/members">
          Last control
        </Tooltip>
      </Overlay>,
    );
    const trigger = screen.getByText('Last control');
    keyboardFocus(trigger);
    fireEvent.keyDown(trigger, { key: 'Tab' });
    const docs = screen.getByRole('link', { name: /Learn more/ });
    expect(docs).toHaveFocus();
    fireEvent.keyDown(docs, { key: 'Tab', shiftKey: true });
    expect(trigger).toHaveFocus();
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Parent' })).toBeVisible();
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(close).toHaveBeenCalledOnce();
  });
  it('supports Tab into docs, Shift+Tab back, then Tab onward in trigger order', () => {
    render(
      <>
        <Tooltip content="Explanation" docsHref="https://ocmgr.com/docs/members">
          Label
        </Tooltip>
        <button type="button">Next</button>
      </>,
    );
    const trigger = screen.getByText('Label');
    keyboardFocus(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Label' });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(trigger).toHaveAttribute('aria-controls', dialog.id);
    expect(trigger).toHaveAttribute('aria-describedby', dialog.id);
    fireEvent.keyDown(trigger, { key: 'Tab' });
    const link = screen.getByRole('link', { name: 'Learn more → (opens in a new tab)' });
    expect(link).toHaveFocus();
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    fireEvent.pointerLeave(trigger);
    advance(500);
    expect(dialog).toBeVisible();
    fireEvent.keyDown(link, { key: 'Tab', shiftKey: true });
    expect(trigger).toHaveFocus();
    fireEvent.keyDown(trigger, { key: 'Tab' });
    fireEvent.keyDown(link, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });
  it.each([false, true])(
    'restores focus after Escape from docs and keeps the next Tab in order (modal: %s)',
    async (modal) => {
      vi.useRealTimers();
      const user = userEvent.setup();
      const close = vi.fn();
      const explanation = (
        <Tooltip content="Explanation" docsHref="https://ocmgr.com/docs/members">
          Label
        </Tooltip>
      );
      render(
        <>
          <button type="button">Before</button>
          {modal ? (
            <Overlay title="Parent" onClose={close}>
              {explanation}
            </Overlay>
          ) : (
            explanation
          )}
          <button type="button">After</button>
        </>,
      );
      const trigger = screen.getByText('Label');
      keyboardFocus(trigger);
      await user.tab();
      expect(screen.getByRole('link', { name: /Learn more/ })).toHaveFocus();
      await user.keyboard('{Escape}');
      // Focus must return before the fading portal becomes inert, not only
      // after it unmounts. The focus event must not reopen the toggletip.
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await waitFor(() => expect(document.querySelector('[aria-hidden="true"][inert]')).toBeNull());
      expect(screen.queryByRole('dialog', { name: 'Label' })).toBeNull();
      await user.tab();
      expect(screen.getByRole('button', { name: modal ? 'Close dialog' : 'After' })).toHaveFocus();
      expect(close).not.toHaveBeenCalled();
      if (modal) expect(screen.getByRole('dialog', { name: 'Parent' })).toBeVisible();
    },
  );
  it('toggles text with Enter/Space and touch; outside touch closes', () => {
    render(
      <Tooltip content="Explanation" docsHref="https://ocmgr.com/docs/members">
        Label
      </Tooltip>,
    );
    const trigger = screen.getByText('Label');
    touch(trigger);
    advance(1000);
    expect(screen.getByRole('dialog')).toBeVisible();
    touch(trigger);
    expect(screen.queryByRole('dialog')).toBeNull();
    touch(trigger);
    touch(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(screen.getByRole('dialog')).toBeVisible();
    fireEvent.keyDown(trigger, { key: ' ' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('does not steal touch actions and makes disabled controls reachable', () => {
    const click = vi.fn();
    render(
      <>
        <Tooltip content="Explanation">
          <button type="button" onClick={click}>
            Action
          </button>
        </Tooltip>
        <Tooltip content="Owner only" disabledReason>
          <Control disabled>Grant</Control>
        </Tooltip>
      </>,
    );
    const action = screen.getByRole('button', { name: 'Action' });
    touch(action);
    fireEvent.click(action);
    expect(click).toHaveBeenCalledOnce();
    expect(screen.queryByRole('tooltip')).toBeNull();
    const wrapper = screen
      .getByRole('button', { name: 'Grant' })
      .closest('[aria-disabled="true"]') as HTMLElement;
    expect(wrapper).toHaveAttribute('tabindex', '0');
    expect(wrapper).not.toHaveClass('tip-trigger');
    keyboardFocus(wrapper);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Owner only');
  });
  it('flips, clamps, repositions, and closes when the trigger scrolls out', () => {
    render(<Tooltip content="Explanation">Label</Tooltip>);
    const trigger = screen.getByText('Label');
    const box = {
      top: 10,
      bottom: 30,
      left: 50,
      right: 150,
      width: 100,
      height: 20,
      x: 50,
      y: 10,
      toJSON: () => ({}),
    };
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(box);
    keyboardFocus(trigger);
    const tip = screen.getByRole('tooltip');
    vi.spyOn(tip, 'getBoundingClientRect').mockReturnValue({ ...box, width: 200, height: 40 });
    fireEvent(window, new Event('resize'));
    expect(tip.style.top).toBe('38px');
    expect(tip.style.left).toBe('8px');
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({ ...box, top: -30, bottom: -10 });
    fireEvent.scroll(document);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
