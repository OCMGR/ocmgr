import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client.js';
import { SESSION_KEY } from '../src/api/session.js';
import { firstCharacter, firstCharacters } from '../src/lib/characters.js';
import { errorCopy } from '../src/lib/error-copy.js';
import { BulkBar } from '../src/ui/BulkBar.js';
import { MaskedEmail } from '../src/ui/MaskedEmail.js';
import { Avatar } from '../src/ui/primitives.js';
import {
  Scope,
  ScopeStatus,
  type ScopeValue,
  scopeFromSearch,
  scopeSearch,
} from '../src/ui/Scope.js';
import { LineSparkline, Sparkline, VolumeStrip } from '../src/ui/Sparkline.js';
import { StatusWord } from '../src/ui/StatusWord.js';
import { initialOf } from '../src/ui/UserAvatar.js';
import { ViewChips } from '../src/ui/ViewChips.js';

describe('shared controls', () => {
  it('shows a whole character as an avatar initial', () => {
    const { container } = render(<Avatar name=" 👩🏽‍💻 Garcia" />);
    expect(container.textContent).toBe('👩🏽‍💻');
    expect(initialOf({ name: '𠮷田', image: null })).toBe('𠮷');
    expect(initialOf(undefined)).toBe('');
    expect(firstCharacter('')).toBe('');
    expect(firstCharacters('e\u0301𠮷ab', 3)).toEqual(['e\u0301', '𠮷', 'a']);
  });

  it('limits scopes to the caller’s capabilities and keeps URL meanings', async () => {
    const user = userEvent.setup();
    function Example() {
      const [value, setValue] = useState<ScopeValue>('community');
      return <Scope value={value} onChange={setValue} options={['community', 'everyone']} />;
    }
    render(<Example />);
    await user.click(screen.getByRole('button', { name: 'Community' }));
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(2);
    expect(screen.getByRole('menuitemradio', { name: 'Community' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.click(screen.getByRole('menuitemradio', { name: 'Everyone' }));
    expect(screen.getByRole('button', { name: 'Everyone' })).toHaveFocus();
    expect(scopeSearch(scopeFromSearch(true))).toBe(true);
    expect(scopeSearch(scopeFromSearch('only'))).toBe('only');
    expect(scopeSearch(scopeFromSearch())).toBeUndefined();
  });
  it('omits a zero team-exclusion clause and uses the specified status words', () => {
    const view = render(<ScopeStatus teamExcluded={0} />);
    expect(screen.getByText('community only')).toBeVisible();
    view.rerender(<ScopeStatus teamExcluded={0} compact />);
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<ScopeStatus teamExcluded={12} />);
    expect(screen.getByText('community only, excludes 12 team')).toBeVisible();
    view.rerender(<ScopeStatus value="everyone" teamExcluded={12} />);
    expect(screen.getByText('includes 12 team')).toBeVisible();
  });
  it('moves radio chip selection with arrows and does not turn unknown counts into zero', async () => {
    const user = userEvent.setup();
    function Example() {
      const [value, setValue] = useState<string | null>(null);
      return (
        <ViewChips
          selected={value}
          onChange={setValue}
          views={[
            { id: 'all', label: 'All', count: 1200 },
            { id: 'new', label: 'Newcomers', count: null },
          ]}
        />
      );
    }
    render(<Example />);
    const radios = screen.getAllByRole('radio');
    expect(radios[0]).toHaveAttribute('aria-checked', 'false');
    expect(radios[1]).toHaveTextContent('–');
    await user.tab();
    await user.keyboard('{ArrowRight}');
    expect(radios[1]).toHaveFocus();
    expect(radios[1]).toHaveAttribute('aria-checked', 'true');
    await user.hover(radios[1] as HTMLElement);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Count unavailable');
    await user.keyboard('{ArrowRight}');
    expect(radios[0]).toHaveFocus();
    expect(radios[0]).toHaveTextContent('1,200');
  });
  it('announces bulk selection without stealing focus, clears on Escape and disables while busy', async () => {
    const user = userEvent.setup();
    const clear = vi.fn();
    const tag = vi.fn();
    const actions = [{ id: 'tag', label: 'Tag', busyLabel: 'Tagging…', onClick: tag }];
    const view = render(
      <>
        <button type="button">Before</button>
        <BulkBar count={0} actions={actions} onClear={clear} />
      </>,
    );
    await user.tab();
    const before = screen.getByRole('button', { name: 'Before' });
    view.rerender(
      <>
        <button type="button">Before</button>
        <BulkBar count={3} actions={actions} onClear={clear} />
      </>,
    );
    expect(before).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('3 selected');
    await user.tab();
    await user.keyboard('{Escape}');
    expect(clear).toHaveBeenCalledOnce();
    view.rerender(
      <BulkBar
        count={1200}
        all
        actions={actions}
        onClear={clear}
        busy="tag"
        progress="Tagged 500 of 1,200"
      />,
    );
    expect(screen.getByRole('button', { name: 'Tagging…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled();
    expect(screen.getByRole('toolbar')).toHaveTextContent('Tagged 500 of 1,200');
    expect(tag).not.toHaveBeenCalled();
  });
});

describe('masked addresses', () => {
  function Session({ children }: { children: ReactNode }) {
    const [client] = useState(() => {
      const query = new QueryClient();
      query.setQueryData(SESSION_KEY, {
        signedIn: true,
        activeWorkspaceId: 'ws',
        workspaces: [{ id: 'ws', role: 'member' }],
      });
      return query;
    });
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }

  it('reads only on Show, drops addresses on Hide, and reads again for a fresh reveal', async () => {
    const user = userEvent.setup();
    const reveal = vi.fn().mockResolvedValue(['bea@example.com']);
    render(
      <MaskedEmail identityKey="workspace:member" masked={['b***@example.com']} reveal={reveal} />,
      { wrapper: Session },
    );
    expect(reveal).not.toHaveBeenCalled();
    expect(screen.queryByText('bea@example.com')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(await screen.findByText('bea@example.com')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.queryByText('bea@example.com')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(reveal).toHaveBeenCalledTimes(2);
  });
  it('ignores a reveal that finishes after navigation and reports forbidden inline', async () => {
    const user = userEvent.setup();
    let resolve: (value: string[]) => void = () => {};
    const pending = new Promise<string[]>((done) => {
      resolve = done;
    });
    const view = render(
      <MaskedEmail identityKey="w:a" masked={['a***@example.com']} reveal={() => pending} />,
      { wrapper: Session },
    );
    await user.click(screen.getByRole('button', { name: 'Show' }));
    const refused = vi.fn().mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'denied'));
    view.rerender(<MaskedEmail identityKey="w:b" masked={['b***@example.com']} reveal={refused} />);
    await act(async () => resolve(['alice@example.com']));
    expect(screen.queryByText('alice@example.com')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      "You can't see addresses in this workspace.",
    );
    expect(screen.getByText('b***@example.com')).toBeVisible();
  });
});

describe('chart primitives', () => {
  it.each([
    { handle: 0, range: [5, 20], delta: 0, expected: [5, 20] },
    { handle: 1, range: [5, 20], delta: 0, expected: [5, 20] },
    { handle: 0, range: [5, 20], delta: 1, expected: [6, 20] },
    { handle: 0, range: [5, 20], delta: -1, expected: [4, 20] },
    { handle: 1, range: [5, 20], delta: 1, expected: [5, 21] },
    { handle: 1, range: [5, 20], delta: -1, expected: [5, 19] },
    { handle: 0, range: [0, 29], delta: -1, expected: [0, 29] },
    { handle: 1, range: [0, 29], delta: 1, expected: [0, 29] },
    { handle: 0, range: [0, 29], delta: 1, expected: [1, 29] },
    { handle: 1, range: [0, 29], delta: -1, expected: [0, 28] },
    { handle: 0, range: [5, 20], delta: 30, expected: [20, 20] },
    { handle: 1, range: [5, 20], delta: -30, expected: [5, 5] },
  ] as const)(
    'drags handle $handle by $delta days from $range to $expected',
    ({ handle, range, delta, expected }) => {
      const commit = vi.fn();
      const days = Array.from({ length: 30 }, (_, i) => ({
        date: `2026-09-${String(i + 1).padStart(2, '0')}`,
        count: i,
      }));
      render(<VolumeStrip days={days} range={range} onCommit={commit} />);
      const slider = screen.getByRole('slider', { name: handle === 0 ? 'Start date' : 'End date' });
      const strip = slider.parentElement as HTMLElement;
      vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue({
        ...strip.getBoundingClientRect(),
        left: 100,
        width: 600,
        right: 700,
      });
      Object.defineProperty(slider, 'setPointerCapture', { value: vi.fn() });
      // jsdom lacks PointerEvent. MouseEvent supplies the real coordinates;
      // the pointer fields exercise the same React pointer handlers.
      const pointer = (type: string, clientX: number) => {
        const event = new MouseEvent(type, { bubbles: true, clientX });
        Object.defineProperty(event, 'pointerId', { value: 1 });
        fireEvent(slider, event);
      };
      // Press off-centre within the handle: preserve this grab offset too.
      const origin = 100 + ((range[handle] ?? 0) + handle) * 20 + 2;
      pointer('pointerdown', origin);
      if (delta) pointer('pointermove', origin + delta * 20);
      expect(commit).not.toHaveBeenCalled();
      pointer('pointerup', origin + delta * 20);
      expect(slider).toHaveAttribute('aria-valuenow', String(expected[handle]));
      if (expected[handle] === range[handle]) expect(commit).not.toHaveBeenCalled();
      else {
        expect(commit).toHaveBeenCalledOnce();
        expect(commit).toHaveBeenLastCalledWith(expected);
      }
    },
  );
  it('distinguishes missing history from empty weeks in accessible chart descriptions', () => {
    render(
      <>
        <Sparkline values={[0, 3, 9]} label="Members per week" />
        <LineSparkline values={[0, 3, 9]} label="Trend" quiet />
      </>,
    );
    const [bars, line] = screen.getAllByRole('img');
    expect(bars).toHaveAttribute(
      'aria-label',
      `Members per week: ${Array(9).fill('unknown').join(', ')}, 0, 3, 9`,
    );
    expect(bars?.querySelectorAll('.bg-wash')).toHaveLength(9);
    expect(bars?.querySelectorAll('.bg-rule')).toHaveLength(1);
    expect(line).toHaveClass('text-muted');
    expect(line?.querySelector('polyline')?.getAttribute('points')?.split(' ')).toHaveLength(3);
  });
  it('commits a brush only on release and keeps handles ordered', async () => {
    const commit = vi.fn();
    const days = Array.from({ length: 30 }, (_, i) => ({
      date: `2026-09-${String(i + 1).padStart(2, '0')}`,
      count: i,
    }));
    render(<VolumeStrip days={days} range={[5, 20]} onCommit={commit} />);
    const start = screen.getByRole('slider', { name: 'Start date' });
    fireEvent.keyDown(start, { key: 'ArrowRight' });
    expect(commit).not.toHaveBeenCalled();
    expect(start).toHaveAttribute('aria-valuenow', '6');
    fireEvent.keyUp(start, { key: 'ArrowRight' });
    expect(commit).toHaveBeenLastCalledWith([6, 20]);
    fireEvent.keyDown(start, { key: 'End' });
    fireEvent.keyUp(start, { key: 'End' });
    expect(commit).toHaveBeenLastCalledWith([20, 20]);
    fireEvent.keyDown(start, { key: 'Home' });
    fireEvent.keyUp(start, { key: 'Home' });
    await waitFor(() => expect(commit).toHaveBeenLastCalledWith([0, 20]));
  });
});

it('keeps cooling and departures in ink and spells out health with its dot', () => {
  render(
    <>
      <StatusWord family="engagement" state="cooling" />
      <StatusWord family="movement" state="left" />
      <StatusWord family="source" state="attention" />
    </>,
  );
  expect(screen.getByText('Cooling').parentElement).toHaveClass('text-ink');
  expect(screen.getByText('▼ left').parentElement).toHaveClass('text-ink');
  expect(screen.getByText('Needs attention').parentElement).toHaveClass('text-danger');
});
it('maps errors to actionable copy without retrying conflicts and retains the hint', () => {
  expect(errorCopy(new ApiError(409, 'CONFLICT', 'Name taken', 'Choose another name.'))).toEqual({
    message: 'That clashes with something already decided: Name taken. Choose another name.',
    action: null,
  });
  expect(
    errorCopy(new ApiError(503, 'DATABASE', 'busy', 'Blocking keys are rebuilding.')).message,
  ).toContain('Matching is catching up.');
  expect(
    errorCopy(new ApiError(502, 'CONNECTOR', 'expired', 'Reconnect Slack.'), { provider: 'Slack' })
      .action,
  ).toBe('reconnect');
  expect(errorCopy(new ApiError(401, 'UNAUTHENTICATED', 'expired')).action).toBe('sign-in');
  expect(errorCopy(new Error('failed')).action).toBe('retry-and-copy');
  // A request that never reached Datum is said in words, not the browser's.
  for (const message of [
    'Failed to fetch',
    'NetworkError when attempting to fetch resource.',
    'Load failed',
  ])
    expect(errorCopy(new TypeError(message))).toEqual({
      message: "Couldn't reach Datum. Check your connection and try again.",
      action: 'retry',
    });
});
