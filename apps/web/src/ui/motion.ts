/**
 * The one piece of the motion rule that needs JavaScript.
 *
 * Everything else in `theme.css`'s motion block is CSS: transitions on the
 * things that change, `@starting-style` for the things that appear. This hook
 * handles the case those rules make worse. When the colour scheme flips,
 * `color`, `background-color`, `border-color` and `box-shadow` change on
 * nearly every element at once, and because each of them carries a 120ms
 * transition the page smears between the two schemes instead of snapping.
 *
 * The bundled stylesheet switches off transitions for two frames while the
 * new colours commit.
 */
import { useEffect } from 'react';

export function useThemeSwitchGuard(): void {
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    const root = document.documentElement;
    let frame: number | undefined;
    const restore = () => {
      root.classList.remove('theme-switching');
      frame = undefined;
    };
    const snap = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      root.classList.add('theme-switching');
      // Read for its side effect: a synchronous style flush, so the new
      // scheme resolves while the override still applies.
      void document.body.offsetHeight;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(restore);
      });
    };
    scheme.addEventListener('change', snap);
    return () => {
      scheme.removeEventListener('change', snap);
      if (frame !== undefined) cancelAnimationFrame(frame);
      restore();
    };
  }, []);
}
