import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MobileActionBar, MobileBars, MobileShellProvider } from '../src/ui/Shell.js';
import { digestFixture } from './digest-fixture.js';
import { HttpResponse, http, server } from './failing.js';
import { mountAt } from './render.js';
import { reset, STATS } from './server.js';

let phone = true;
const listeners = new Set<() => void>();
beforeEach(() => {
  reset();
  phone = true;
  listeners.clear();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 767px)' && phone,
    media: query,
    addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
  }));
});
afterEach(() => vi.unstubAllGlobals());

const navigation = () => screen.findByRole('navigation', { name: 'Phone navigation' });

describe('phone shell', () => {
  it('has five tabs, shares the unanswered count, and selects Members on Review', async () => {
    mountAt('/review');
    const nav = await navigation();
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/', '/activity', '/members', '/organisations']);
    expect(within(nav).getByRole('button', { name: 'More' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Members' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(await within(nav).findByLabelText('14 unanswered questions')).toHaveTextContent('14');
    const desktop = screen.getByRole('navigation', { name: 'Sections' });
    expect(
      within(desktop).getByRole('link', { name: /Activity 14 unanswered/ }),
    ).toBeInTheDocument();
    expect(document.querySelector('main')).toHaveClass('overflow-y-auto', 'md:overflow-hidden');
    expect(screen.queryByRole('button', { name: 'Navigation' })).toBeNull();
  });

  it('keeps the phone bars inside the frame so screen dialogs stack above them', async () => {
    mountAt('/');
    const tabs = await navigation();
    // The frame is position: fixed, so it is its own stacking context. A
    // dialog rendered inside it can only rise above the tabs if they share it.
    const main = document.querySelector('main');
    expect(main?.parentElement?.contains(tabs)).toBe(true);
  });

  it('opens the next tab at the top of the phone scroll container', async () => {
    const { user } = mountAt('/');
    const nav = await navigation();
    const main = screen.getByRole('main');
    main.scrollTop = 600;
    await user.click(within(nav).getByRole('link', { name: 'Members' }));
    await waitFor(() => expect(main.scrollTop).toBe(0));
  });

  it('uses the sidebar cap for unanswered questions', async () => {
    server.use(
      http.get('/v1/digest', () => {
        const result = digestFixture();
        const item = result.needs_you?.items.find((value) => value.kind === 'unanswered');
        Object.assign(item ?? {}, { count: 100, capped: true });
        return HttpResponse.json(result);
      }),
    );
    mountAt('/');
    expect(
      await within(await navigation()).findByLabelText('99+ unanswered questions'),
    ).toHaveTextContent('99+');
  });

  it('opens More with real destinations, omits disabled Links, and closes on navigation', async () => {
    const { user, router } = mountAt('/');
    await user.click(within(await navigation()).getByRole('button', { name: 'More' }));
    const sheet = screen.getByRole('dialog', { name: 'More' });
    expect(
      within(sheet)
        .getAllByRole('link')
        .map((link) => link.textContent)
        .filter((label) => label !== 'Fix'),
    ).toEqual([
      'Reports',
      'Outcomes',
      'Outbox',
      'Network',
      'Segments',
      'Tags',
      'Routing',
      'Sources',
      'Destinations',
      'History',
      'Import a file›',
      'Settings›',
    ]);
    expect(within(sheet).queryByRole('link', { name: 'Links' })).toBeNull();
    expect(within(sheet).getByRole('link', { name: 'Destinations' })).toHaveAttribute(
      'href',
      '/destinations',
    );
    await user.click(within(sheet).getByRole('link', { name: 'Routing' }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ section: 'routing' }));
    expect(screen.queryByRole('dialog', { name: 'More' })).toBeNull();
  });

  it('includes Links when enabled and dismisses More on Escape and the scrim', async () => {
    server.use(
      http.get('/v1/stats', () =>
        HttpResponse.json({ ...STATS, trackedLinks: { enabled: true, hosts: [] } }),
      ),
    );
    const { user } = mountAt('/');
    const more = within(await navigation()).getByRole('button', { name: 'More' });
    await user.click(more);
    expect(
      await within(screen.getByRole('dialog', { name: 'More' })).findByRole('link', {
        name: 'Links',
      }),
    ).toHaveAttribute('href', '/links');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'More' })).toBeNull();
    expect(more).toHaveFocus();
    await user.click(more);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'More' })).toBeNull();
  });

  it.each([1, 2])('links the source health banner for %i unhealthy sources', async (count) => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: Array.from({ length: count }, (_, index) => ({
            id: `c${index}`,
            name: index === 0 ? 'Discourse' : 'Slack',
            kind: 'discourse',
            status: 'error',
            direction: 'source',
            hasCredentials: true,
            createdAt: new Date().toISOString(),
            identityCount: 20,
          })),
        }),
      ),
    );
    const { user } = mountAt('/');
    await user.click(within(await navigation()).getByRole('button', { name: 'More' }));
    const sheet = screen.getByRole('dialog', { name: 'More' });
    expect(
      await within(sheet).findByText(
        count === 1 ? 'Discourse needs attention' : '2 sources need attention',
      ),
    ).toBeInTheDocument();
    expect(within(sheet).getByRole('link', { name: 'Fix' })).toHaveAttribute(
      'href',
      count === 1 ? '/sources/c0' : '/sources',
    );
  });

  it('opens the shared search from the phone header, clears it and cancels', async () => {
    const { user } = mountAt('/');
    await navigation();
    const main = screen.getByRole('main');
    await user.click(within(main).getByRole('button', { name: 'Search' }));
    const search = screen.getByRole('dialog', { name: 'Search members' });
    expect(search.parentElement).toHaveClass('mobile-overlay-fullscreen');
    const field = within(search).getByRole('textbox');
    await user.type(field, 'Ada');
    await user.click(within(search).getByRole('button', { name: 'Clear search' }));
    expect(field).toHaveValue('');
    expect(field).toHaveFocus();
    await user.click(within(search).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('portals live action buttons into the footer and restores tabs on unmount', async () => {
    function Harness() {
      const [show, setShow] = useState(false);
      const [count, setCount] = useState(0);
      return (
        <MobileShellProvider openSearch={() => {}}>
          <button type="button" onClick={() => setShow((value) => !value)}>
            Toggle actions
          </button>
          {show && (
            <MobileActionBar>
              <button type="button" onClick={() => setCount((value) => value + 1)}>
                Selected {count}
              </button>
            </MobileActionBar>
          )}
          <MobileBars />
        </MobileShellProvider>
      );
    }
    let actionHeight = 147; // Includes the bar's border and safe-area padding.
    const observers: { element?: Element; resize: () => void; disconnected: boolean }[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        entry: (typeof observers)[number];
        constructor(resize: () => void) {
          this.entry = { resize, disconnected: false };
          observers.push(this.entry);
        }
        observe(element: Element) {
          this.entry.element = element;
        }
        disconnect() {
          this.entry.disconnected = true;
        }
      },
    );
    const rect = Element.prototype.getBoundingClientRect;
    const measure = vi
      .spyOn(Element.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: Element) {
        const original = rect.call(this);
        if (!this.classList.contains('mobile-bottom-bar')) return original;
        return { ...original, height: this.tagName === 'NAV' ? 87 : actionHeight };
      });
    const height = () => document.documentElement.style.getPropertyValue('--mobile-bottom-bar-h');
    const root = createRootRoute({ component: Harness });
    const router = createRouter({
      routeTree: root,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    await navigation();
    expect(height()).toBe('87px');
    await user.click(screen.getByRole('button', { name: 'Toggle actions' }));
    expect(screen.queryByRole('navigation', { name: 'Phone navigation' })).toBeNull();
    const action = screen.getByRole('button', { name: 'Selected 0' });
    expect(action.closest('.mobile-bottom-bar')).not.toBeNull();
    expect(height()).toBe('147px');
    const observer = [...observers]
      .reverse()
      .find((entry) => entry.element === action.closest('.mobile-bottom-bar'));
    expect(observer).toBeDefined();
    act(() => {
      actionHeight = 179;
      observer?.resize();
    });
    expect(height()).toBe('179px');
    act(() => {
      actionHeight = 181;
      window.dispatchEvent(new Event('resize'));
    });
    expect(height()).toBe('181px');
    await user.click(action);
    expect(screen.getByRole('button', { name: 'Selected 1' })).toBeInTheDocument();
    act(() => {
      phone = false;
      for (const notify of listeners) notify();
    });
    expect(screen.queryByRole('button', { name: 'Selected 1' })).toBeNull();
    expect(height()).toBe('');
    expect(observer?.disconnected).toBe(true);
    act(() => {
      phone = true;
      for (const notify of listeners) notify();
    });
    expect(screen.getByRole('button', { name: 'Selected 1' })).toBeInTheDocument();
    expect(height()).toBe('181px');
    await user.click(screen.getByRole('button', { name: 'Toggle actions' }));
    expect(await navigation()).toBeInTheDocument();
    expect(height()).toBe('87px');
    unmount();
    expect(height()).toBe('');
    expect(observers.every((entry) => entry.disconnected)).toBe(true);
    measure.mockRestore();
    client.clear();
  });
});
