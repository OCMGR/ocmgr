import { act } from '@testing-library/react';
import { vi } from 'vitest';

/** jsdom retains pointer modality across programmatic focus; model a keyboard focus. */
export function keyboardFocus(node: HTMLElement) {
  const matches = node.matches.bind(node);
  vi.spyOn(node, 'matches').mockImplementation(
    (selector) => selector === ':focus-visible' || matches(selector),
  );
  act(() => node.focus());
}
