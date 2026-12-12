import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LEAVE_MS, ToastHost, UNDO_MS, useToast } from '../src/ui/Toast.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function Trigger() {
  const show = useToast();
  return (
    <button
      type="button"
      onClick={() => show({ message: 'Saved', action: { label: 'Undo', run: () => {} } })}
    >
      Show
    </button>
  );
}

it.each(['visible', 'expiring', 'dismissed'] as const)(
  'cancels pending toast callbacks when unmounted while %s',
  (phase) => {
    const { unmount } = render(
      <ToastHost>
        <Trigger />
      </ToastHost>,
    );
    const baseline = vi.getTimerCount();
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    if (phase === 'expiring') act(() => vi.advanceTimersByTime(UNDO_MS));
    if (phase === 'dismissed') fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(vi.getTimerCount()).toBeGreaterThan(baseline);
    unmount();
    expect(vi.getTimerCount()).toBe(baseline);
  },
);

it('retains the full visible and exit durations when replacing a toast', () => {
  const { unmount } = render(
    <ToastHost>
      <Trigger />
    </ToastHost>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  act(() => vi.advanceTimersByTime(UNDO_MS - 1));
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  act(() => vi.advanceTimersByTime(UNDO_MS - 1));
  expect(screen.getByText('Saved').closest('.floating')).not.toHaveClass('toast-leave');
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getByText('Saved').closest('.floating')).toHaveClass('toast-leave');
  act(() => vi.advanceTimersByTime(LEAVE_MS));
  expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  unmount();
});
