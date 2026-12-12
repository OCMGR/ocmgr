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
 * So for the flip itself, every transition is switched off: a style element
 * is injected, a reflow is forced so the new colours commit while it is in
 * force, and it is removed two frames later, before the next interaction.
 */
import { useEffect } from 'react';

export function useThemeSwitchGuard(): void {
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    const snap = () => {
      const style = document.createElement('style');
      style.append(document.createTextNode('*,*::before,*::after{transition:none !important}'));
      document.head.append(style);
      // Read for its side effect: a synchronous style flush, so the new
      // scheme resolves while the override still applies.
      void document.body.offsetHeight;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => style.remove());
      });
    };
    scheme.addEventListener('change', snap);
    return () => scheme.removeEventListener('change', snap);
  }, []);
}
