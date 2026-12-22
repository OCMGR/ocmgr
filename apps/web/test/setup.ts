import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { reset, server } from './server.js';

// The full suite shares CPU with matcher and database tests. Keep async UI
// waits bounded without treating the default one second as a performance SLA.
configure({ asyncUtilTimeout: 5_000 });

/**
 * jsdom has no ResizeObserver, and `@tanstack/react-virtual` measures its
 * scroller with one. The stub never fires, which is right: the virtualiser then
 * falls back to `estimateSize`, which is the artboard's exact 66px, so the test
 * list is the production list with known geometry rather than a mock of it.
 */
class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver ??= NoopResizeObserver as unknown as typeof ResizeObserver;

/*
 * jsdom lays nothing out: every `getBoundingClientRect` is a box of zeros, so a
 * virtualised list computes a zero-height window and renders no rows at all.
 * Giving every element a plausible box is what lets the queue under test be the
 * queue that ships, rather than a non-virtual stand-in for it.
 */
// jsdom implements no scrolling at all, and the queue keeps the selected row
// in view when J/K move it.
Element.prototype.scrollIntoView ??= function scrollIntoView(): void {};

Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
  configurable: true,
  value(): DOMRect {
    // Source chips are sized from intrinsic text, unlike the virtual scroller.
    const width = this.hasAttribute('data-source-list')
      ? 184
      : this.hasAttribute('data-source-measure')
        ? (this.textContent?.length ?? 0) * 5.5 + 14 + (this.querySelector('svg') ? 16 : 0)
        : 1360;
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: 800,
      right: width,
      width,
      height: 800,
      toJSON: () => ({}),
    } as DOMRect;
  },
});

Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get(): number {
    return 800;
  },
});
Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get(): number {
    return 1360;
  },
});

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
/*
 * Explicit, because `globals` is off: Testing Library only registers its own
 * auto-cleanup when it can see a global `afterEach`. Without this every test
 * leaves its tree in the document and the second one finds two of everything.
 *
 * One hook, because the order matters and separate hooks run last to first. The
 * signed-in session is module state, so `reset` puts the owner back after a
 * test that signs out, changes role or switches workspace. With the screen
 * still mounted, a refetch would then load it as an owner and leave its
 * requests in the next test's `recorded`.
 */
afterEach(() => {
  cleanup();
  server.resetHandlers();
  reset();
});
afterAll(() => server.close());
