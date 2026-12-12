import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReviewItem } from '../src/api/client.js';
import { QueueList, QueueRow, ROW_HEIGHT } from '../src/review/QueueList.js';
import { ITEMS } from './server.js';

vi.mock('@tanstack/react-router', () => ({ useSearch: () => ({}) }));
afterEach(() => vi.restoreAllMocks());

it('keeps judgement rows visible and scroll targets accurate below a changing lane', async () => {
  let prefixHeight = 30 * ROW_HEIGHT + 140;
  const resizeCallbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const rect = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return {
      ...rect.call(this),
      height: this.hasAttribute('data-queue-prefix') ? prefixHeight : 500,
    };
  });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(
    () => prefixHeight + 220 * ROW_HEIGHT,
  );
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(340);
  const scrollTo = vi.fn(function (
    this: HTMLElement,
    options?: ScrollToOptions | number,
    y?: number,
  ) {
    this.scrollTop = (typeof options === 'number' ? y : options?.top) ?? 0;
    queueMicrotask(() => fireEvent.scroll(this));
  });
  // jsdom has neither layout nor scrolling. Keep the actual virtualizer and
  // supply the same geometry/scroll events a browser provides.
  const originalScroll = HTMLElement.prototype.scrollTo;
  HTMLElement.prototype.scrollTo = scrollTo;
  const template = ITEMS[0];
  if (!template) throw new Error('Missing review fixture');
  const items: ReviewItem[] = Array.from({ length: 220 }, (_, i) => ({
    ...template,
    a: { ...template.a, source: 'slack' as const },
    b: { ...template.b, source: 'github' as const },
    signals: [],
    createdAt: '2026-10-01T00:00:00Z',
    id: `judge-${i}`,
  }));
  const laneItems: ReviewItem[] = Array.from({ length: 30 }, (_, i) => ({
    ...template,
    a: { ...template.a, source: 'slack' as const },
    b: { ...template.b, source: 'github' as const },
    signals: [],
    createdAt: '2026-10-01T00:00:00Z',
    id: `lane-${i}`,
  }));
  const props = {
    items,
    total: 250,
    loaded: 250,
    selectedId: undefined,
    onSelect: vi.fn(),
    filter: { status: 'open' as const },
    onFilter: vi.fn(),
    query: '',
    onQuery: vi.fn(),
    onShowMore: vi.fn(),
    hasMore: false,
    loading: false,
    failed: false,
    lane: (
      <div>
        {laneItems.map((item) => (
          <div key={item.id} style={{ height: ROW_HEIGHT }}>
            <QueueRow item={item} selected={false} onSelect={() => {}} />
          </div>
        ))}
      </div>
    ),
  };
  try {
    const view = render(<QueueList {...props} />);
    const scroller = screen.getByTestId('queue-scroller');
    fireEvent.scroll(scroller, { target: { scrollTop: 1620 } });
    await waitFor(() => expect(document.getElementById('queue-judge-0')).not.toBeNull());
    expect(document.getElementById('queue-judge-0')?.parentElement).toHaveStyle({
      transform: 'translateY(0px)',
    });
    expect(document.getElementById('queue-judge-5')).not.toBeNull();
    view.rerender(<QueueList {...props} selectedId="judge-100" />);
    await waitFor(() => expect(scrollTo).toHaveBeenCalled());
    await waitFor(() => expect(scroller.scrollTop).toBe(prefixHeight + 101 * ROW_HEIGHT - 500));
    // Collapse the lane while the same judgement pair remains selected.
    prefixHeight = 140;
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
    });
    await waitFor(() => expect(scroller.scrollTop).toBe(prefixHeight + 100 * ROW_HEIGHT));
  } finally {
    HTMLElement.prototype.scrollTo = originalScroll;
    vi.unstubAllGlobals();
  }
});
