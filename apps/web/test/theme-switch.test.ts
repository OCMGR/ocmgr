/**
 * The theme-switch guard is the only JavaScript in the motion rule, and jsdom
 * has no `matchMedia`, so without a stub it runs in no test at all. This one
 * gives it a scheme to listen to, flips it, and watches the override arrive
 * and leave.
 */
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useThemeSwitchGuard } from '../src/ui/motion.js';

type Listener = () => void;

function stubScheme() {
  const listeners = new Set<Listener>();
  const query = {
    matches: false,
    media: '(prefers-color-scheme: dark)',
    addEventListener: (_: 'change', fn: Listener) => void listeners.add(fn),
    removeEventListener: (_: 'change', fn: Listener) => void listeners.delete(fn),
  };
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => query });
  return {
    flip: () => {
      for (const fn of listeners) fn();
    },
    listeners,
  };
}

afterEach(() => {
  Reflect.deleteProperty(window, 'matchMedia');
  vi.useRealTimers();
});

describe('the theme-switch guard', () => {
  it('turns transitions off for the flip and back on two frames later', () => {
    const scheme = stubScheme();
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((fn) => {
      frames.push(fn);
      return frames.length;
    });
    const { unmount } = renderHook(() => useThemeSwitchGuard());
    expect(scheme.listeners.size).toBe(1);

    scheme.flip();
    expect(document.documentElement).toHaveClass('theme-switching');
    expect(document.head.querySelector('style')).toBeNull();

    // Frame one, then frame two: the override goes with the second.
    expect(frames).toHaveLength(1);
    frames[0]?.(0);
    expect(document.documentElement).toHaveClass('theme-switching');
    expect(frames).toHaveLength(2);
    frames[1]?.(0);
    expect(document.documentElement).not.toHaveClass('theme-switching');

    unmount();
    expect(scheme.listeners.size).toBe(0);
  });

  it('is inert where matchMedia does not exist', () => {
    expect(() => renderHook(() => useThemeSwitchGuard())).not.toThrow();
  });
});
