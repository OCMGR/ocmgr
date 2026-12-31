import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSessionData } from '../src/api/session-cache.js';
import { decodeFilter } from '../src/lib/filter-url.js';
import { digestFixture } from './digest-fixture.js';
import { deferredResponse, mountAt } from './render.js';
import { recorded, reset, SEGMENTS, server, setAuth } from './server.js';

beforeEach(() => reset());
const needs = () => screen.getByRole('region', { name: 'Community checks' });

describe('Home digest', () => {
  it('shows the closed period, community KPIs and open items before caught-up rows', async () => {
    mountAt('/');
    expect(await screen.findByText('Possible duplicates')).toBeVisible();
    expect(screen.getByTestId('page-summary')).toHaveTextContent(
      'Last week · Mon 12 Oct – Sun 18 Oct',
    );
    expect(within(needs()).getByText('143')).toBeVisible();
    expect(screen.getByText('Last week')).toBeVisible();
    expect(screen.getByText('5h 20m')).toBeVisible();
    expect(screen.getByText('31 of 38 threads answered')).toBeVisible();
    expect(screen.getByText('▲ 6% · 389 the week before')).toHaveClass('text-healthy');
    expect(screen.getByText('▼ 3% · 1,241 the week before')).toHaveClass('text-danger');
    expect(screen.queryByText('Your community, right now')).toBeNull();
    expect(recorded.some((r) => r.search.get('pulse') === 'true')).toBe(false);
  });

  it('labels the closed quarter, rounds both signs consistently and shows short reply times', async () => {
    const digest = digestFixture();
    digest.period = { kind: 'quarter', start: '2026-07-01T00:00:00Z', end: '2026-10-01T00:00:00Z' };
    digest.previous = { start: '2026-04-01T00:00:00Z', end: digest.period.start };
    if (!digest.kpis) throw new Error('Missing fixture KPIs');
    digest.kpis.active_members = { value: 796, previous: 800 };
    digest.kpis.returning_members = { value: 773, previous: 781 };
    digest.kpis.contributions = { value: 1005, previous: 1000 };
    digest.kpis.median_first_reply.seconds = 27;
    server.use(http.get('/v1/digest', () => HttpResponse.json(digest)));
    mountAt('/?period=quarter');
    expect(await screen.findByText('Last quarter')).toBeVisible();
    expect(await screen.findByText('▼ 1% · 800 the quarter before')).toBeVisible();
    expect(screen.getByText('▲ 1% · 1,000 the quarter before')).toBeVisible();
    expect(screen.getByText('27s')).toBeVisible();
  });

  it('counts the extra quiet card in the phone heading and gives viewer guidance its own line', async () => {
    setAuth({ role: 'viewer' });
    server.use(http.get('/v1/members', () => HttpResponse.json({ members: [], total: 8 })));
    mountAt('/');
    expect(await screen.findByText('People gone quiet')).toBeVisible();
    const guidance = await screen.findByText('Ask an owner to grant Slack permission');
    expect(guidance).toHaveClass('home-need-guidance');
    expect(within(needs()).getByRole('heading', { level: 2 })).toHaveTextContent('5 things');
    expect(within(needs()).getAllByRole('heading', { level: 3 })).toHaveLength(5);
  });

  it('links every queue action to its filter and exposes them to the keyboard', async () => {
    const { user, router } = mountAt('/');
    const review = await screen.findByRole('link', { name: 'Review the 37 first →' });
    expect(review).toHaveAttribute('href', '/review?min=0.95');
    expect(screen.getByRole('link', { name: 'Answer in Activity →' })).toHaveAttribute(
      'href',
      '/activity?reply=true',
    );
    const newcomers = screen.getByRole('link', { name: 'See newcomers →' });
    const url = new URL(newcomers.getAttribute('href') ?? '', 'http://localhost');
    expect(decodeFilter(url.searchParams.get('filter') ?? undefined)).toEqual({
      all: [
        {
          field: 'activity.first_at',
          op: 'after',
          value: '2026-10-12T00:00:00Z',
          where: { initiated_by_member: true },
        },
        {
          field: 'activity.first_at',
          op: 'before',
          value: '2026-10-19T00:00:00Z',
          where: { initiated_by_member: true },
        },
      ],
    });
    expect(url.searchParams.get('sort')).toBe('first_seen');
    act(() => review.focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/review'));
    await waitFor(() =>
      expect(recorded.some((r) => r.search.get('min_score') === '0.95')).toBe(true),
    );
  });

  it.each([
    [99, false, '99'],
    [100, true, '99+'],
  ] as const)('renders the unanswered count %i with capped=%s', async (count, capped, label) => {
    server.use(
      http.get('/v1/digest', () => {
        const result = digestFixture();
        const item = result.needs_you?.items.find((i) => i.kind === 'unanswered');
        if (item?.kind !== 'unanswered' || !('count' in item)) throw new Error('Missing questions');
        Object.assign(item, { count, capped, by_source: { slack: count } });
        return HttpResponse.json(result);
      }),
    );
    mountAt('/');
    await screen.findByText('Unanswered questions');
    expect(within(needs()).getByText(label)).toBeVisible();
    expect(within(needs()).getByText(/Last 90 days · No reply/)).toBeVisible();
    expect(
      screen.getByRole('link', {
        name: `Activity ${label} unanswered questions in the last 90 days`,
      }),
    ).toBeVisible();
  });

  it('scopes the caught-up questions claim to the lookback window', async () => {
    server.use(
      http.get('/v1/digest', () => {
        const result = digestFixture();
        const item = result.needs_you?.items.find((i) => i.kind === 'unanswered');
        if (item?.kind !== 'unanswered' || !('count' in item)) throw new Error('Missing questions');
        Object.assign(item, { count: 0, open: false, capped: false, by_source: {}, oldest: null });
        return HttpResponse.json(result);
      }),
    );
    mountAt('/');
    expect(await screen.findByText('Questions: caught up for the last 90 days.')).toBeVisible();
  });

  it('opens the unanswered queue excluding handled questions', async () => {
    const { user } = mountAt('/');
    await user.click(await screen.findByRole('link', { name: 'Answer in Activity →' }));
    await waitFor(() => {
      const request = recorded.find(
        (r) => r.path === '/v1/activity' && r.search.get('needs_reply') === 'true',
      );
      expect(request?.search.get('exclude_activity_tags')).toBe('handled');
      expect(request?.search.get('team')).toBe('false');
    });
  });

  it('refreshes community checks independently of unresolved work after an external change', async () => {
    let changed = false;
    server.use(
      http.get('/v1/digest', () => {
        const result = digestFixture();
        if (changed && result.needs_you) {
          result.needs_you.open = 3;
          result.needs_you.items[0] = {
            kind: 'review',
            open: false,
            count: 0,
            high_confidence: 0,
            oldest_open_at: null,
          };
        }
        return HttpResponse.json(result);
      }),
    );
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      mountAt('/');
      await screen.findByText('Possible duplicates');
      expect(within(needs()).getByText('143')).toBeVisible();
      changed = true;
      act(() => vi.advanceTimersByTime(60_000));
      expect(screen.queryByRole('link', { name: /^Needs attention/ })).toBeNull();
      expect(await within(needs()).findByText('Review: caught up.')).toBeVisible();
      expect(within(needs()).queryByText('143')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps figures dimmed until a changed period arrives and updates the URL', async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requested = false;
    server.use(
      http.get('/v1/digest', async ({ request }) => {
        const result = digestFixture();
        if (new URL(request.url).searchParams.get('period') === '28d') {
          requested = true;
          await pending;
          result.period = {
            kind: '28d',
            start: '2026-09-22T00:00:00Z',
            end: '2026-10-20T00:00:00Z',
          };
        }
        return HttpResponse.json(result);
      }),
    );
    const { user, router } = mountAt('/');
    await within(await screen.findByRole('region', { name: 'How the community did' })).findByText(
      '412',
    );
    await user.click(screen.getByRole('button', { name: '28 days' }));
    await waitFor(() => expect(requested).toBe(true));
    expect(
      within(screen.getByRole('region', { name: 'How the community did' })).getByText('412'),
    ).toBeVisible();
    expect(needs().parentElement).toHaveClass('opacity-55');
    expect(router.state.location.search).toMatchObject({ period: '28d' });
    act(() => release?.());
    expect(await screen.findByText('▲ 6% · 389 the 28 days before')).toBeVisible();
    await waitFor(() => expect(needs().parentElement).not.toHaveClass('opacity-55'));
    expect(screen.getByTestId('page-summary')).toHaveTextContent('Last 28 days · 22 Sept – 19 Oct');
  });

  it('copies the server text for the selected period and reports success', async () => {
    const { user } = mountAt('/?period=quarter');
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(await screen.findByRole('button', { name: 'Copy summary' }));
    await screen.findByText('Summary copied');
    expect(write).toHaveBeenCalledWith(digestFixture().text);
    expect(
      recorded.some(
        (r) => r.search.get('period') === 'quarter' && r.search.get('format') === 'text',
      ),
    ).toBe(true);
  });

  it('asks for the KPIs without waiting for a slow Needs you', async () => {
    const held = deferredResponse();
    let kpisAsked = false;
    server.use(
      http.get('/v1/digest', async ({ request }) => {
        const digest = digestFixture();
        const sections = new URL(request.url).searchParams.get('sections');
        if (sections === 'kpis') kpisAsked = true;
        if (sections === 'needs_you') {
          await held.promise;
          delete digest.kpis;
        }
        return HttpResponse.json(digest);
      }),
    );
    mountAt('/');
    try {
      await waitFor(() => expect(kpisAsked).toBe(true));
      expect(screen.getByRole('status', { name: 'Loading needs you' })).toBeVisible();
      held.resolve();
      expect(await screen.findByText('Possible duplicates')).toBeVisible();
      await within(screen.getByRole('region', { name: 'How the community did' })).findByText('412');
    } finally {
      held.resolve();
    }
  });

  it('drops a pending summary copy when switching sessions clears the cache', async () => {
    const held = deferredResponse();
    server.use(
      http.get('/v1/digest', async ({ request }) => {
        if (new URL(request.url).searchParams.get('format') === 'text') await held.promise;
        return HttpResponse.json(digestFixture());
      }),
    );
    const { user, queryClient } = mountAt('/');
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    try {
      await user.click(await screen.findByRole('button', { name: 'Copy summary' }));
      expect(screen.getByRole('button', { name: /Copying/ })).toBeDisabled();
      act(() => clearSessionData(queryClient));
      held.resolve();
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Copy summary' })).toBeEnabled(),
      );
      expect(write).not.toHaveBeenCalled();
      expect(screen.queryByRole('textbox', { name: 'Summary text' })).toBeNull();
    } finally {
      held.resolve();
    }
  });

  it('selects a fallback summary when clipboard access is refused and restores focus on Escape', async () => {
    const { user } = mountAt('/');
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Denied'));
    await within(await screen.findByRole('region', { name: 'How the community did' })).findByText(
      '412',
    );
    const copy = screen.getByRole('button', { name: 'Copy summary' });
    await user.click(copy);
    const field = await screen.findByRole('textbox', { name: 'Summary text' });
    await waitFor(() => expect(field).toHaveFocus());
    expect((field as HTMLTextAreaElement).selectionEnd).toBe(digestFixture().text?.length);
    await user.keyboard('{Escape}'); // Close the tooltip before the dialog.
    if (screen.queryByRole('dialog', { name: 'Copy summary' })) await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Copy summary' })).toBeNull();
    expect(copy).toHaveFocus();
  });

  it('retries summary fetch failures', async () => {
    let attempts = 0;
    server.use(
      http.get('/v1/digest', ({ request }) => {
        if (new URL(request.url).searchParams.get('format') === 'text' && ++attempts === 1)
          return HttpResponse.json(
            { error: { code: 'DATABASE', message: 'offline' } },
            { status: 503 },
          );
        return HttpResponse.json(digestFixture());
      }),
    );
    const { user } = mountAt('/');
    await within(await screen.findByRole('region', { name: 'How the community did' })).findByText(
      '412',
    );
    await user.click(screen.getByRole('button', { name: 'Copy summary' }));
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Summary copied')).toBeVisible();
    expect(attempts).toBe(2);
  });

  it('renders skeletons while the first read is pending', async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('/v1/digest', async () => {
        await pending;
        return HttpResponse.json(digestFixture());
      }),
    );
    mountAt('/');
    expect(await screen.findByLabelText('Loading needs you')).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Home' })).toBeVisible();
    expect(screen.getByText('Median time to first reply')).toBeVisible();
    expect(screen.queryByText('Nothing needs you this week')).toBeNull();
    act(() => release?.());
    await within(await screen.findByRole('region', { name: 'How the community did' })).findByText(
      '412',
    );
  });

  it('offers the first source action and hides KPIs and reports in a new workspace', async () => {
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [] })));
    mountAt('/');
    expect(await screen.findByRole('link', { name: 'Connect source →' })).toHaveAttribute(
      'href',
      '/sources/connect',
    );
    expect(screen.queryByRole('region', { name: 'How the community did' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Pinned reports' })).toBeNull();
  });

  it('shows a digest failure as unknown and retries it', async () => {
    let fail = true;
    server.use(
      http.get('/v1/digest', () =>
        fail
          ? HttpResponse.json(
              { error: { code: 'DATABASE', message: 'Database unavailable' } },
              { status: 503 },
            )
          : HttpResponse.json(digestFixture()),
      ),
    );
    const { user } = mountAt('/');
    // What the server said, and what to do about it.
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn’t load this period’s numbers. Database unavailable. The database isn't answering. Try again in a moment.",
    );
    expect(screen.getByText('About these periods')).toBeInTheDocument();
    expect(screen.queryByText('Nothing needs you this week')).toBeNull();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await within(await screen.findByRole('region', { name: 'How the community did' })).findByText(
        '412',
      ),
    ).toBeVisible();
  });

  it('keeps the server’s message and the way in when the session has ended', async () => {
    server.use(
      http.get('/v1/digest', () =>
        HttpResponse.json(
          { error: { code: 'UNAUTHENTICATED', message: 'This session has expired' } },
          { status: 401 },
        ),
      ),
    );
    mountAt('/');
    expect(await screen.findByRole('alert')).toHaveTextContent('This session has expired');
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('explains the periods beside the switch in a workspace with no data', async () => {
    server.use(http.get('/v1/connections', () => HttpResponse.json({ connections: [] })));
    const { user } = mountAt('/');
    await screen.findByRole('link', { name: 'Connect source →' });
    await user.hover(screen.getByText('About these periods'));
    const explanation = await screen.findByRole('dialog', { name: 'About these periods' });
    expect(explanation).toHaveTextContent('Closed UTC periods');
    expect(within(explanation).getByRole('link', { name: /Learn more/ })).toHaveAttribute(
      'href',
      expect.stringContaining('how-the-community-did'),
    );
  });

  it('handles caught-up, absent thread sources and partial failures without inventing zeros', async () => {
    const result = digestFixture();
    result.needs_you = {
      open: 0,
      items: [
        { kind: 'review', open: false, count: 0, high_confidence: 0, oldest_open_at: null },
        { kind: 'sources', open: false, error: { code: 'CONNECTOR', message: 'Unavailable' } },
      ],
    };
    server.use(http.get('/v1/digest', () => HttpResponse.json(result)));
    mountAt('/');
    expect(await screen.findByText('Sources: Couldn’t check')).toBeVisible();
    expect(screen.getByText('Review: caught up.')).toBeVisible();
    expect(screen.queryByText('Nothing needs you this week')).toBeNull();
    expect(screen.queryByText(/Questions with no reply/)).toBeNull();
  });

  it('only names a quiet source when the metric has evidence for it', async () => {
    const result = digestFixture();
    if (!result.kpis) throw new Error('Missing KPIs');
    result.kpis.active_members = { value: 8, previous: 20 };
    result.kpis.new_members = { value: 0, previous: 0 };
    result.kpis.returning_members = { value: 8, previous: 20 };
    // Older servers rounded a 49.95% decline up to the warning threshold.
    result.kpis.contributions = {
      value: 1001,
      previous: 2000,
      quiet_source: { connection_id: 'old', name: 'Older', last_event_at: '2026-10-01T00:00:00Z' },
    };
    result.needs_you?.items.splice(4, 1, {
      kind: 'sources',
      open: true,
      total: 2,
      needing_attention: 2,
      oldest_success_at: null,
      problems: ['Recent', 'Unused'].map((name) => ({
        connection_id: name,
        name,
        kind: 'github',
        since: null,
        health: { state: 'attention' as const, reason: 'verify_failed' as const },
      })),
    });
    server.use(http.get('/v1/digest', () => HttpResponse.json(result)));
    mountAt('/');
    expect(await screen.findByText('Sources need attention')).toBeVisible();
    expect(screen.queryAllByText(/^(Recent|Unused|Older) quiet$/)).toHaveLength(0);
    expect(screen.getAllByText(/^▼ 60%/)).toHaveLength(2);
    expect(screen.getByText('flat')).toBeVisible();
  });

  it('distinguishes an unavailable source check from a flat metric', async () => {
    const result = digestFixture();
    if (!result.kpis) throw new Error('Missing KPIs');
    result.kpis.active_members = { value: 5, previous: 10 };
    result.kpis.returning_members = { value: 5, previous: 10 };
    result.kpis.new_members = { value: 0, previous: 0 };
    result.needs_you?.items.splice(4, 1, {
      kind: 'sources',
      open: false,
      error: { code: 'CONNECTOR', message: 'Unavailable' },
    });
    server.use(http.get('/v1/digest', () => HttpResponse.json(result)));
    mountAt('/');
    await screen.findByText('Sources: Couldn’t check');
    expect(screen.getAllByText('Couldn’t check sources')).toHaveLength(2);
    expect(screen.getByText('flat')).toBeVisible();
  });

  it('uses a neutral label naming the quiet source, with detail on hover', async () => {
    const result = digestFixture();
    if (result.kpis) {
      // A 49.5% drop rounds to 50% but is still below the quiet-source threshold.
      result.kpis.contributions = { value: 101, previous: 200 };
      result.kpis.active_members.value = 0;
      result.kpis.active_members.quiet_source = {
        connection_id: 'c-github',
        name: 'GitHub',
        last_event_at: new Date(2026, 8, 1).toISOString(),
      };
      result.kpis.median_first_reply.seconds = null;
      result.kpis.new_members = { value: 3, previous: 0 };
    }
    result.needs_you?.items.splice(4, 1, {
      kind: 'sources',
      open: true,
      total: 1,
      needing_attention: 1,
      oldest_success_at: null,
      problems: [
        {
          connection_id: 'c-github',
          name: 'GitHub',
          kind: 'github',
          since: null,
          health: { state: 'attention', reason: 'run_failed' },
        },
      ],
    });
    server.use(http.get('/v1/digest', () => HttpResponse.json(result)));
    const { user } = mountAt('/');
    // It names the quiet source rather than saying "No data".
    const noData = await screen.findByText('GitHub quiet');
    expect(noData.parentElement).toHaveClass('text-muted');
    expect(screen.getByText('▼ 50% · 200 the week before')).toBeVisible();
    expect(screen.queryByText('No data')).toBeNull();
    await user.hover(noData);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      /GitHub has not sent recent data\. \d+ the week before\. Last activity: 01\/09\/2026/,
    );
    expect(screen.queryByText(/100%/)).toBeNull();
    expect(screen.getByText('no answered threads')).toBeVisible();
    expect(screen.getByText('new', { exact: true })).toHaveClass('text-muted');
  });

  it('opens linked explanations on hover and keyboard focus', async () => {
    const { user } = mountAt('/');
    const label = await screen.findByText('Returning members');
    await user.hover(label);
    expect(await screen.findByRole('link', { name: /Learn more →/ })).toHaveAttribute(
      'href',
      'https://ocmgr.com/docs/reports/defaults#what-ships',
    );
    expect(screen.getByText(/New \+ returning = active/)).toBeVisible();
    await user.unhover(label);
    await user.keyboard('{Escape}');
    const active = screen.getByText('Active members', { exact: true });
    const matches = active.matches.bind(active);
    vi.spyOn(active, 'matches').mockImplementation(
      (selector) => selector === ':focus-visible' || matches(selector),
    );
    act(() => active.focus());
    expect(
      await screen.findByText(
        'People with at least one contribution in this period. Your team is left out.',
      ),
    ).toBeVisible();
  });

  it('opens the enrichment sign-in from a reconnect repair', async () => {
    const result = digestFixture();
    const health = {
      state: 'attention',
      reason: 'reconnect_required',
      fix: { action: 'reconnect' },
    } as const;
    result.needs_you = {
      open: 1,
      items: [
        {
          kind: 'sources',
          open: true,
          total: 1,
          needing_attention: 1,
          oldest_success_at: null,
          problems: [
            { connection_id: 'c1', kind: 'enrichment', name: 'Provider', health, since: null },
          ],
        },
      ],
    };
    server.use(
      http.get('/v1/digest', () => HttpResponse.json(result)),
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'c1',
              kind: 'enrichment',
              provider: 'mcp',
              name: 'Provider',
              authKind: 'oauth2',
              status: 'needs_reauth',
              health,
            },
          ],
        }),
      ),
      http.post('/v1/connections/c1/connect', () =>
        HttpResponse.json({ human_url: '/connect/enrichment/start?connection=c1' }),
      ),
    );
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { user } = mountAt('/');
    await user.click(await screen.findByRole('button', { name: 'Reconnect →' }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        'http://ocmgr.test/connect/enrichment/start?connection=c1&expected_workspace=ws-1&expected_user=user-1',
        '_blank',
        'noopener,noreferrer',
      ),
    );
  });

  it('starts OAuth, verifies on return and refreshes the digest', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'c-slack',
              name: 'Slack',
              authKind: 'oauth2',
              kind: 'slack',
              health: { state: 'healthy' },
            },
          ],
        }),
      ),
    );
    const tab = { opener: {}, location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    const { user } = mountAt('/');
    await user.click(await screen.findByRole('button', { name: 'Grant Slack permission →' }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        expect.stringContaining('/connect/slack/start'),
        '_blank',
        'noopener,noreferrer',
      ),
    );
    expect(open).toHaveBeenCalled();
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() =>
      expect(
        recorded.some((r) => r.path === '/v1/connections/c-slack/verify' && r.method === 'POST'),
      ).toBe(true),
    );
    expect(await screen.findByText('Slack still can’t post')).toBeVisible();
  });

  it('sends token connections to settings and leaves permissions to an owner', async () => {
    server.use(
      http.get('/v1/connections', () =>
        HttpResponse.json({
          connections: [
            {
              id: 'c-slack',
              name: 'Slack',
              authKind: 'secret',
              kind: 'slack',
              health: { state: 'healthy' },
            },
          ],
        }),
      ),
    );
    const first = mountAt('/');
    expect(await screen.findByRole('link', { name: 'Replace token →' })).toHaveAttribute(
      'href',
      '/sources/c-slack?tab=settings',
    );
    first.unmount();
    setAuth({ role: 'member' });
    mountAt('/');
    expect(await screen.findByText('Ask an owner to grant Slack permission')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Grant Slack permission →' })).toBeNull();
  });
});
/*
 * Pinned segments use a table; jsdom lays nothing out, so the class list
 * is what can be asserted: only the name lane gives way on narrow screens.
 */
it('keeps pinned segments readable on a narrow screen', async () => {
  const { filterCount: _count, evaluatedAt: _at, ...segment } = SEGMENTS[0] as (typeof SEGMENTS)[0];
  server.use(
    http.get('/v1/segments', () =>
      HttpResponse.json({
        segments: [{ ...segment, name: 'Champions', pinned: true }],
        total: 1,
        limit: 100,
      }),
    ),
  );
  mountAt('/');
  const section = await screen.findByRole('region', { name: 'Pinned segments' });
  expect(within(section).getByText('Champions')).toBeVisible();
  // The name lane has no width of its own and takes what the three number lanes
  // leave, so a narrow screen loses name width rather than overflowing (rule 5).
  const [name, ...numbers] = within(section).getAllByRole('columnheader');
  expect(name?.className).not.toMatch(/\bw-/);
  expect(numbers).toHaveLength(3);
  for (const lane of numbers) expect(lane.className).toMatch(/\bw-\[/);
  // The segment's count holds whoever its definition does, the team included:
  // it is not a "community members" headline.
  expect(within(section).getByText(/^(people|person) in it$/)).toBeVisible();
  expect(within(section).queryByText(/community members/)).toBeNull();
});

it('gives pinned segment counts their full width on a phone', async () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: media === '(max-width: 767px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  try {
    const {
      filterCount: _count,
      evaluatedAt: _at,
      ...segment
    } = SEGMENTS[0] as (typeof SEGMENTS)[0];
    server.use(
      http.get('/v1/segments', () =>
        HttpResponse.json({
          segments: [
            {
              ...segment,
              name: 'Champions',
              pinned: true,
              memberCount: 1284302,
              enteredLast7d: 12480,
              leftLast7d: 7,
            },
          ],
          total: 1,
          limit: 100,
        }),
      ),
    );
    mountAt('/');
    const section = await screen.findByRole('region', { name: 'Pinned segments' });
    const row = within(section).getByRole('row', { name: /Champions/ });
    expect(within(row).getAllByRole('cell')).toHaveLength(2);
    expect(row).toHaveTextContent('+12,480 entered · −7 left');
    expect(row).toHaveTextContent('1,284,302');
  } finally {
    vi.unstubAllGlobals();
  }
});
