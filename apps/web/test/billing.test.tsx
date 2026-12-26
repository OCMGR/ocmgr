/**
 * Settings → Billing, and the banner (ADR 0018).
 *
 * Four promises, and each of them is one somebody would otherwise find out
 * about from a customer:
 *
 * 1. **On a self-hosted instance there is no billing surface at all.**
 *    `OCMGR_BILLING=off` is what every self-hosted install runs, and a Settings
 *    section reading "billing: not applicable" would be a permanent piece of
 *    somebody else's business model on their own screen. Absent, not disabled.
 * 2. **The buttons belong to an owner.** A member sees the state and is told
 *    whose it is, rather than a button that answers 403 — which is what the
 *    API does to a key as well as to a member (`apps/api/src/billing.ts`).
 * 3. **Nothing on the screen is a Polar identifier.** The customer id and the
 *    subscription id are in the database and are never in this response; what
 *    the screen has is a status, a date and a verdict.
 * 4. **The URL the browser is sent to is checked before it is followed.** It is
 *    the one string in this app that becomes a navigation rather than an
 *    `href`, and it arrives from outside the instance.
 */
import { act, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_KEY } from '../src/api/session-cache.js';
import { deferredResponse, mountAt } from './render.js';
import {
  recorded,
  reset,
  server,
  setAuth,
  setBilling,
  setBillingUrls,
  WORKSPACES,
} from './server.js';

/**
 * jsdom refuses to navigate and logs "Not implemented" instead, which is noise
 * rather than an assertion. Replacing the whole `location` with a plain object
 * is what makes "where would this browser have gone?" a value a test can read.
 */
let realLocation: Location | undefined;

function captureNavigation(): { to: string | undefined } {
  const captured: { to: string | undefined } = { to: undefined };
  const real = globalThis.location;
  realLocation ??= real;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    writable: true,
    value: {
      ...real,
      href: real.href,
      origin: real.origin,
      assign: (url: string) => {
        captured.to = url;
      },
    },
  });
  return captured;
}

beforeEach(() => {
  reset();
});

/** Put the real one back, so a file that runs after this one still navigates. */
afterEach(() => {
  if (realLocation === undefined) return;
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    writable: true,
    value: realLocation,
  });
  realLocation = undefined;
});

describe('with billing off, which is every self-hosted install', () => {
  it('renders no section and no banner at all', async () => {
    mountAt('/settings?section=billing');
    // Something on the page, so the absence below is an absence rather than an
    // unmounted screen.
    await screen.findByRole('heading', { name: 'Settings', level: 1 });
    expect(screen.queryByTestId('billing')).toBeNull();
    expect(screen.queryByTestId('billing-banner')).toBeNull();
    expect(await screen.findByRole('region', { name: 'Daily data movement' })).toBeVisible();
    expect(screen.queryByText('Billing: off')).toBeNull();
    expect(screen.getByTestId('usage')).toBeInTheDocument();
  });
});

describe('with billing on', () => {
  it('shows the plan, the deadline and what still works when it has lapsed', async () => {
    setBilling({
      mode: 'polar',
      status: 'canceled',
      state: 'locked',
      writes: false,
      endsAt: '2026-08-01T00:00:00.000Z',
    });
    mountAt('/settings?section=billing');

    const section = await screen.findByTestId('billing');
    expect(await screen.findByTestId('billing-status')).toHaveTextContent('Cancelled');
    expect(section).toHaveTextContent('grace period has run out');
    expect(section).toHaveTextContent(/nothing is ever deleted/i);

    const banner = await screen.findByTestId('billing-banner');
    expect(banner).toHaveTextContent('read-only');
    expect(banner).toHaveTextContent(/nothing has been deleted/i);
  });

  it('says nothing about Polar’s own identifiers', async () => {
    setBilling({ mode: 'polar', status: 'active', state: 'open', writes: true });
    mountAt('/settings?section=billing');
    const section = await screen.findByTestId('billing');
    expect(section.textContent ?? '').not.toMatch(/cus_|sub_|prod_/);
  });

  it('gives a member the state and none of the buttons', async () => {
    setAuth({ role: 'member' });
    setBilling({ mode: 'polar', status: 'past_due', state: 'grace', writes: true });
    mountAt('/settings?section=billing');

    const section = await screen.findByTestId('billing');
    expect(section).toHaveTextContent('Payment failed');
    expect(section).toHaveTextContent(/only an owner/i);
    expect(screen.queryByRole('button', { name: /manage subscription/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /trial/i })).toBeNull();
  });

  it('lets an owner save a usage cap and alert fraction', async () => {
    setBilling({ mode: 'polar', status: 'active', state: 'open', writes: true });
    const { user } = mountAt('/settings?section=billing');
    const cap = await screen.findByLabelText('Monthly overage event cap');
    await user.type(cap, '500');
    expect(cap).toHaveValue(500);
    await user.click(screen.getByRole('button', { name: 'Save usage limit' }));
    await screen.findByText('Usage limit saved.');
    expect(
      recorded.find((r) => r.path === '/v1/settings' && r.method === 'PATCH')?.body,
    ).toMatchObject({ usage_cap_events: 500, usage_alert_fraction: 0.8 });
  });

  it('accepts fractional percentage alerts and clears the saved message on a new edit', async () => {
    setBilling({ mode: 'polar', status: 'active', state: 'open', writes: true });
    const { user } = mountAt('/settings?section=billing');
    const fraction = await screen.findByLabelText('Alert fraction');
    await user.clear(fraction);
    await user.type(fraction, '0.875');
    expect(fraction).toBeValid();
    await user.click(screen.getByRole('button', { name: 'Save usage limit' }));
    await screen.findByText('Usage limit saved.');
    expect(
      recorded.find((r) => r.path === '/v1/settings' && r.method === 'PATCH')?.body,
    ).toMatchObject({ usage_alert_fraction: 0.875 });
    await user.type(screen.getByLabelText('Monthly overage event cap'), '5');
    expect(screen.queryByText('Usage limit saved.')).toBeNull();
    await user.clear(fraction);
    await user.type(fraction, '0');
    expect(fraction).toBeInvalid();
  });

  it('sends an owner to the checkout Polar returned, and nowhere else', async () => {
    const navigation = captureNavigation();
    setBilling({ mode: 'polar', status: 'none', state: 'locked', writes: false });
    const { user } = mountAt('/settings?section=billing');

    await user.click(await screen.findByRole('button', { name: /start the 14-day trial/i }));

    await waitFor(() => expect(navigation.to).toBe('https://polar.sh/checkout/abc123'));
    const call = recorded.filter((r) => r.path === '/v1/billing/checkout');
    expect(call).toHaveLength(1);
    // Only the tier is selected in the browser; IDs remain server-owned.
    expect(call[0]?.body).toEqual({ tier: 'starter' });
    // Nothing about this workspace is in the URL bar on the way out.
    expect(navigation.to ?? '').not.toContain('ws-1');
  });

  it.each(['unmount', 'workspace switch'])(
    'discards a late portal navigation after %s',
    async (boundary) => {
      const navigation = captureNavigation();
      const { promise, resolve } = deferredResponse();
      const received = deferredResponse();
      setAuth({ workspaces: WORKSPACES });
      setBilling({ mode: 'polar', status: 'active', state: 'open', writes: true });
      server.use(
        http.post('/v1/billing/portal', async () => {
          received.resolve();
          await promise;
          return HttpResponse.json({ url: 'https://portal.example.test/session-fixture' });
        }),
      );
      const { user, unmount, queryClient, reload } = mountAt('/settings?section=billing');
      const parsed = vi.spyOn(Response.prototype, 'json');
      try {
        await user.click(await screen.findByRole('button', { name: /manage subscription/i }));
        await received.promise;
        if (boundary === 'unmount') unmount();
        else {
          setAuth({ activeWorkspaceId: 'ws-2' });
          await act(() => queryClient.refetchQueries({ queryKey: SESSION_KEY }));
          expect(reload).toHaveBeenCalledOnce();
        }
        parsed.mockClear();
        resolve();
        await waitFor(() =>
          expect(
            parsed.mock.contexts.some(
              (r) => r instanceof Response && r.url.endsWith('/v1/billing/portal'),
            ),
          ).toBe(true),
        );
        await act(async () => {
          await Promise.all(parsed.mock.results.map((r) => r.value));
        });
        expect(navigation.to).toBeUndefined();
      } finally {
        resolve();
        parsed.mockRestore();
      }
    },
  );

  it.each([
    'javascript:alert(1)',
    'https://other.example/checkout',
    'http://polar.sh/portal',
    'https://polar.sh.other.example/portal',
  ])('refuses a payment URL outside Polar (%s)', async (portal) => {
    const navigation = captureNavigation();
    setBillingUrls({ portal });
    setBilling({ mode: 'polar', status: 'active', state: 'open', writes: true });
    const { user } = mountAt('/settings?section=billing');

    await user.click(await screen.findByRole('button', { name: /manage subscription/i }));

    expect(await screen.findByText(/could not be reached/i)).toBeVisible();
    expect(navigation.to).toBeUndefined();
  });
});

describe('when the instance cannot say whether it bills at all', () => {
  /*
   * `workspace_stats` carries `billing`, and the section is drawn off it. A
   * failed read must show an error: an empty panel would read as "there is no
   * subscription" rather than "we could not ask".
   */
  it('says so, rather than rendering an empty section', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/stats', () =>
        HttpResponse.json({ error: { code: 'INTERNAL', message: 'nope' } }, { status: 500 }),
      ),
    );
    mountAt('/settings?section=billing');

    expect(await screen.findByText('Could not read subscription status.')).toBeVisible();
    expect(screen.queryByTestId('billing')).toBeNull();
    expect(screen.queryByTestId('usage')).toBeNull();
  });
});

describe('the usage meter with no month to show', () => {
  /*
   * `day.startsWith(month ?? '')` is true of every day, so an empty `months`
   * list must not cause the workspace's whole history to appear as one month.
   */
  it('draws nothing rather than every day it has ever seen', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/usage', () =>
        HttpResponse.json({
          billing: 'off',
          days: [
            { day: '2026-08-30', metric: 'events_in', count: 11 },
            { day: '2026-09-01', metric: 'events_in', count: 22 },
          ],
          months: [],
          refreshed_at: null,
        }),
      ),
    );
    mountAt('/settings?section=billing');

    const chart = await screen.findByRole('region', { name: 'Daily data movement' });
    await waitFor(() => expect(chart).toHaveTextContent('No activity in this range'));
  });
});

describe('the provider allowance line', () => {
  const provider = (calls: number, refunded: number) => ({
    provider: 'jev',
    month: '2026-09',
    calls,
    refunded,
    cap: 100,
    remaining: 100 - calls,
    hasKey: true,
    lastCallAt: null,
  });
  const usage = (judgmentRefunded: number, toneRefunded: number) => ({
    billing: 'off',
    days: [],
    months: [
      {
        month: '2026-09',
        totals: { events_in: 0, events_out: 0, events_in_backfill: 0, events_out_backfill: 0 },
        judgment: provider(12, judgmentRefunded),
        tone: provider(7, toneRefunded),
      },
      {
        month: '2026-08',
        totals: { events_in: 0, events_out: 0, events_in_backfill: 0, events_out_backfill: 0 },
        judgment: { ...provider(30, judgmentRefunded), month: '2026-08', cap: 50 },
        tone: { ...provider(20, toneRefunded), month: '2026-08', cap: 50 },
      },
    ],
    refreshed_at: null,
    judgment: provider(12, judgmentRefunded),
    tone: provider(7, toneRefunded),
  });

  /*
   * `calls` is already net of the units given back. The refunded count sits
   * beside the spent one so an operator can compare it with a provider
   * invoice that bills attempts.
   */
  const fact = async (label: string) =>
    (await screen.findByText(label)).closest('div') as HTMLElement;

  it('says how many units were refunded beside the spent count', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(http.get('/v1/usage', () => HttpResponse.json(usage(3, 1))));
    mountAt('/settings?section=billing');
    expect(await fact('Matching judgments')).toHaveTextContent(
      'Matching judgments12of 100 included (3 refunded, not counted)',
    );
    expect(await fact('Thread tone calls')).toHaveTextContent(
      'Thread tone calls7of 100 included (1 refunded, not counted)',
    );
  });

  it('says nothing about refunds when there were none', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(http.get('/v1/usage', () => HttpResponse.json(usage(0, 0))));
    mountAt('/settings?section=billing');
    // Included with their caps, and an unbilled workspace says so.
    expect(await fact('Matching judgments')).toHaveTextContent(
      /^Matching judgments12of 100 included$/,
    );
    expect(await fact('Thread tone calls')).toHaveTextContent(
      /^Thread tone calls7of 100 included$/,
    );
    expect(screen.queryByTestId('usage-refunded')).toBeNull();
    expect(await fact('Billing')).toHaveTextContent('BillingOffnothing here is charged');
  });

  it('shows the selected previous month with its recorded allowance and refunds', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(http.get('/v1/usage', () => HttpResponse.json(usage(3, 1))));
    const { user } = mountAt('/settings?section=billing');
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Usage month' }), '1');
    expect(await fact('Matching judgments')).toHaveTextContent(
      'Matching judgments30of 50 included (3 refunded, not counted)',
    );
    expect(await fact('Thread tone calls')).toHaveTextContent(
      'Thread tone calls20of 50 included (1 refunded, not counted)',
    );
  });

  /*
   * Settings → Matching also shows refunds beside the spent count so it can
   * be compared with a provider invoice.
   */
  it('says how many units were refunded on Settings → Matching too', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(
      http.get('/v1/usage', () =>
        HttpResponse.json({ ...usage(3, 1), judgment: { ...usage(3, 1).judgment, calls: 12345 } }),
      ),
    );
    mountAt('/settings?section=matching');
    const judgment = await screen.findByText(
      `${(12345).toLocaleString()} of 100 calls this month`,
      {
        exact: false,
      },
    );
    expect(judgment).toHaveTextContent(
      `${(12345).toLocaleString()} of 100 calls this month (3 refunded, not counted)`,
    );
    const tone = await screen.findByText(/7 of 100 calls this month/);
    expect(tone).toHaveTextContent('7 of 100 calls this month (1 refunded, not counted)');
  });

  it('says nothing about refunds on Settings → Matching when there were none', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(http.get('/v1/usage', () => HttpResponse.json(usage(0, 0))));
    mountAt('/settings?section=matching');
    expect(await screen.findByText(/12 of 100 calls this month/)).toBeVisible();
    expect(screen.queryByTestId('usage-refunded')).toBeNull();
  });
});
