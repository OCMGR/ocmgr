/**
 * The hosted subscription as the app shows it, and Settings → Usage.
 *
 * 1. **On a self-hosted instance there is no subscription surface at all.**
 *    Absent, not disabled.
 * 2. **The link belongs to an owner.** A member sees the state and is told whose
 *    it is.
 * 3. **A healthy subscription is not announced.** The banner is for a date or a
 *    debt.
 * 4. **Usage is a report.** Nothing on it is a price, an allowance or a limit.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { mountAt } from './render.js';
import { reset, STATS, setAuth, setHosting } from './server.js';

beforeEach(reset);

describe('on a self-hosted instance', () => {
  it('renders usage with no subscription panel and no banner', async () => {
    mountAt('/settings?section=usage');
    // The first visit also loads the Settings screen and chart modules.
    expect(
      await screen.findByRole('region', { name: 'Daily data movement' }, { timeout: 5000 }),
    ).toBeVisible();
    expect(screen.getByTestId('usage')).toBeInTheDocument();
    // The sidebar count renders from the same stats response as the subscription.
    const nav = screen.getByRole('navigation', { name: 'Sections' });
    await within(nav).findByText(STATS.members.community.toLocaleString('en'));
    expect(screen.queryByTestId('hosting-plan')).toBeNull();
    expect(screen.queryByTestId('hosting-banner')).toBeNull();
  });
});

it.each(['self-hosted', 'hosted'])(
  'keeps usage visible and retries a cold stats failure on a %s instance',
  async (instance) => {
    const { server, http, HttpResponse } = await import('./failing.js');
    if (instance === 'hosted') setHosting();
    server.use(
      http.get('/v1/stats', () =>
        HttpResponse.json({ error: { code: 'INTERNAL', message: 'Unavailable' } }, { status: 500 }),
      ),
    );
    const { user } = mountAt('/settings?section=usage');
    const usage = within(await screen.findByTestId('usage'));
    expect(await usage.findByText('Couldn’t load instance status.')).toBeVisible();
    expect(usage.queryByText(/subscription/i)).toBeNull();
    expect(await usage.findByRole('region', { name: 'Daily data movement' })).toBeVisible();
    server.resetHandlers();
    await user.click(usage.getByRole('button', { name: 'Try again' }));
    if (instance === 'hosted') {
      expect(await usage.findByTestId('hosting-plan')).toHaveTextContent('Subscription: Active');
    } else {
      const nav = screen.getByRole('navigation', { name: 'Sections' });
      await within(nav).findByText(STATS.members.community.toLocaleString('en'));
      expect(usage.queryByTestId('hosting-plan')).toBeNull();
    }
    expect(usage.queryByRole('alert')).toBeNull();
  },
);

describe('on a hosted instance', () => {
  it('links an owner to the billing page, and shows no banner while all is well', async () => {
    setHosting();
    mountAt('/settings?section=usage');
    expect(await screen.findByTestId('hosting-plan')).toHaveTextContent('Subscription: Active');
    const manage = await screen.findByRole('link', { name: /Manage billing/ });
    expect(manage).toHaveAttribute('href', 'https://polar.sh/ocmgr/portal');
    expect(manage).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByTestId('hosting-banner')).toBeNull();
  });

  it('says when a cancelled subscription ends, while it still works', async () => {
    setHosting({ endsAt: new Date(2027, 0, 31).toISOString() });
    mountAt('/settings?section=usage');
    expect(await screen.findByTestId('hosting-plan')).toHaveTextContent(
      'Subscription: ActiveEnds on 31 Jan 2027. Payment details and invoices are on the billing page.',
    );
    expect(screen.queryByTestId('hosting-banner')).toBeNull();
  });

  it('leaves the date out when an older API does not send one', async () => {
    setHosting({ endsAt: undefined as unknown as null });
    mountAt('/settings?section=usage');
    expect(await screen.findByTestId('hosting-plan')).toHaveTextContent(
      'Subscription: ActivePayment details and invoices are on the billing page.',
    );
  });

  it('says what has stopped and what still works once it is read-only', async () => {
    setHosting({
      status: 'canceled',
      state: 'read_only',
      writes: false,
      readOnlyAt: '2026-08-01T00:00:00.000Z',
      message: 'The subscription has ended. Imports and deliveries are paused.',
    });
    mountAt('/settings?section=usage');
    const plan = await screen.findByTestId('hosting-plan');
    expect(plan).toHaveTextContent('Subscription: Cancelled');
    expect(plan).toHaveTextContent(
      'Imports and deliveries are paused. You can still read, search and export, but not make changes.',
    );
    const banner = await screen.findByTestId('hosting-banner');
    // One line: the details are on the page that it links to.
    expect(banner.querySelector('p')).toHaveTextContent(
      /^The subscription has ended\. Renew to make changes again\.$/,
    );
  });

  it('names the day changes stop, on every screen, while a payment is owed', async () => {
    setHosting({
      status: 'past_due',
      state: 'grace',
      readOnlyAt: new Date(2026, 7, 15).toISOString(),
      message: 'The last payment failed. Update the payment method to keep using Datum.',
    });
    mountAt('/');
    const banner = await screen.findByTestId('hosting-banner');
    expect(banner.querySelector('p')).toHaveTextContent(
      /^The last payment failed\. Update the payment method before 15 Aug 2026 to keep using Datum\.$/,
    );
    expect(screen.getByRole('link', { name: 'See subscription' })).toHaveAttribute(
      'href',
      '/settings?section=usage',
    );
  });

  it('gives a member the state and not the link', async () => {
    setAuth({ role: 'member' });
    setHosting({ status: 'past_due', state: 'grace', message: 'The last payment failed.' });
    mountAt('/settings?section=usage');
    expect(await screen.findByTestId('hosting-plan')).toHaveTextContent('Payment failed');
    expect(await screen.findByText('Ask an owner to manage billing.')).toBeVisible();
    expect(await screen.findByTestId('hosting-banner')).toHaveTextContent(
      'Ask an owner to update the payment method to keep using Datum.',
    );
    expect(screen.queryByRole('link', { name: /Manage billing/ })).toBeNull();
  });

  it.each(['javascript:alert(1)', 'http://polar.sh/portal'])(
    'offers no link to an address that is not https (%s)',
    async (manageUrl) => {
      setHosting({ manageUrl });
      mountAt('/settings?section=usage');
      await screen.findByTestId('hosting-plan');
      expect(screen.queryByRole('link', { name: /Manage billing/ })).toBeNull();
    },
  );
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
          days: [
            { day: '2026-08-30', metric: 'events_in', count: 11 },
            { day: '2026-09-01', metric: 'events_in', count: 22 },
          ],
          months: [],
          refreshed_at: null,
        }),
      ),
    );
    mountAt('/settings?section=usage');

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
    mountAt('/settings?section=usage');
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
    mountAt('/settings?section=usage');
    expect(await fact('Matching judgments')).toHaveTextContent(
      /^Matching judgments12of 100 included$/,
    );
    expect(await fact('Thread tone calls')).toHaveTextContent(
      /^Thread tone calls7of 100 included$/,
    );
    expect(screen.queryByTestId('usage-refunded')).toBeNull();
  });

  it('shows the selected previous month with its recorded allowance and refunds', async () => {
    const { server, http, HttpResponse } = await import('./failing.js');
    server.use(http.get('/v1/usage', () => HttpResponse.json(usage(3, 1))));
    const { user } = mountAt('/settings?section=usage');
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
