import { act, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

const a = '00000000-0000-4000-8000-000000000001',
  b = '00000000-0000-4000-8000-000000000002';
const graph = {
  since: '2026-07-25T00:00:00Z',
  until: '2026-10-25T00:00:00Z',
  nodes: [a, b].map((memberId, index) => ({
    memberId,
    name: index ? 'Bob' : 'Ada',
    connections: 1,
    incoming: 1 - index,
    outgoing: index,
    reciprocal: 0,
    betweenness: 0,
  })),
  edges: [{ source: a, target: b, interactions: 1 }],
  sources: [
    {
      connectionId: 'source',
      source: 'slack',
      kinds: ['root_response'],
      activities: 3,
      withContext: 2,
      responses: 1,
      unresolved: 0,
      limitation: 'Only collected replies are included.',
      collection: {
        state: 'idle',
        lastSuccessAt: '2026-10-25T00:00:00Z',
        lastRunStatus: 'succeeded',
      },
    },
  ],
  totalNodes: 2,
  totalEdges: 1,
  bridges: { status: 'exact', reason: null },
  coverage: { activities: 3, withContext: 2, responses: 1, resolved: 1, unresolved: 0 },
};
beforeEach(() => reset());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mockPhone() {
  const events = new EventTarget();
  const media = {
    matches: true,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => media),
  );
  return (mobile: boolean) =>
    act(() => {
      media.matches = mobile;
      events.dispatchEvent(new Event('change'));
    });
}

describe('community network screen', () => {
  it('keeps the source across reorder and clears it from subsequent queries when removed', async () => {
    const east = { id: a, name: 'East', kind: 'slack' },
      west = { id: b, name: 'West', kind: 'slack' };
    let connections = [east, west];
    const reads: URLSearchParams[] = [];
    server.use(
      http.get('/v1/connections', () => HttpResponse.json({ connections })),
      http.get('/v1/network', ({ request }) => {
        reads.push(new URL(request.url).searchParams);
        return HttpResponse.json(graph);
      }),
    );
    const { user, queryClient } = mountAt('/network');
    const select = await screen.findByLabelText('Network source');
    await screen.findByRole('option', { name: 'West' });
    await user.selectOptions(select, b);
    await waitFor(() => expect(reads.at(-1)?.get('connectionIds')).toBe(b));
    const refresh = () => act(() => queryClient.refetchQueries({ queryKey: ['connections'] }));
    connections = [west, east];
    await refresh();
    expect(select).toHaveValue(b);
    connections = [east];
    await refresh();
    await waitFor(() => expect(select).toHaveValue(''));
    await user.selectOptions(screen.getByLabelText('Network period'), '30');
    await waitFor(() => {
      const query = reads.at(-1);
      expect(Date.parse(query?.get('until') ?? '') - Date.parse(query?.get('since') ?? '')).toBe(
        30 * 86400000,
      );
      expect(query?.has('connectionIds')).toBe(false);
    });
  });
  it('keeps whole characters in graph labels and ranking initials', async () => {
    const names = ['Alexandria-Christiane 𠮷田', '👩🏽‍💻 Garcia-1234567890123𠮷田田'];
    server.use(
      http.get('/v1/network', () =>
        HttpResponse.json({
          ...graph,
          nodes: graph.nodes.map((node, i) => ({ ...node, name: names[i] })),
        }),
      ),
    );
    mountAt('/network');
    const svg = await screen.findByLabelText('Community interaction graph');
    const labels = [...svg.querySelectorAll('text')].map((el) => el.textContent);
    expect(labels).toContain('Alexandria-Christiane 𠮷田');
    expect(labels).toContain('👩🏽‍💻 Garcia-1234567890123𠮷…');
    const ranking = screen.getByRole('region', { name: 'Network rankings' });
    expect(within(ranking).getByText('A𠮷')).toBeInTheDocument();
    expect(within(ranking).getByText('👩🏽‍💻G')).toBeInTheDocument();
  });
  it('shows accessible rankings and opens evidence from a graph node', async () => {
    let includeTeam: string | null = null;
    server.use(
      http.get('*/v1/network', ({ request }) => {
        includeTeam = new URL(request.url).searchParams.get('includeTeam');
        return HttpResponse.json(graph);
      }),
      http.get('*/v1/network/evidence', () =>
        HttpResponse.json({
          events: [
            {
              activityId: 'e1',
              source: 'slack',
              authorMemberId: b,
              targetMemberId: a,
              kind: 'root_response',
              occurredAt: '2026-10-24T10:00:00Z',
              ref: 'https://example.com/thread',
            },
          ],
        }),
      ),
    );
    const { user } = mountAt('/network');
    await user.click(await screen.findByRole('button', { name: 'Ada, 1 connections' }));
    expect(
      await screen.findByRole('complementary', { name: 'Connections for Ada' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Open source activity' })).toHaveAttribute(
      'href',
      'https://example.com/thread',
    );
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Include team' }));
    await waitFor(() => expect(includeTeam).toBe('true'));
  });
  it('keeps the sidebar desktop-only without the old Navigation toggle', async () => {
    server.use(http.get('*/v1/network', () => HttpResponse.json(graph)));
    mountAt('/network');
    await screen.findByRole('navigation', { name: 'Sections' });
    expect(document.getElementById('workspace-navigation')).toHaveClass('hidden', 'md:flex');
    expect(screen.queryByRole('button', { name: 'Navigation' })).toBeNull();
  });
  it('explains missing coverage without presenting an empty graph as complete', async () => {
    server.use(
      http.get('*/v1/network', () =>
        HttpResponse.json({
          ...graph,
          nodes: [],
          edges: [],
          totalNodes: 0,
          totalEdges: 0,
          sources: [],
          coverage: { activities: 0, withContext: 0, responses: 0, resolved: 0, unresolved: 0 },
        }),
      ),
    );
    mountAt('/network');
    expect(
      await screen.findByRole('heading', { name: 'No connections to show yet' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Older imports are not backfilled automatically/)).toBeInTheDocument();
  });
  it('distinguishes collected replies from connections without blaming missing collection', async () => {
    server.use(
      http.get('*/v1/network', () =>
        HttpResponse.json({
          ...graph,
          nodes: [],
          edges: [],
          totalNodes: 0,
          totalEdges: 0,
          coverage: { activities: 11, withContext: 11, responses: 5, resolved: 0, unresolved: 0 },
        }),
      ),
    );
    const { user } = mountAt('/network');
    expect(
      await screen.findByRole('heading', { name: 'Replies collected, no connections yet' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/5 replies have context, but none connect two different members/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Replies to yourself, including between accounts merged into one member/),
    ).toBeInTheDocument();
    expect(screen.getByText('Replies between members')).toBeInTheDocument();
    expect(
      screen.getByText(/These counts show collected activity and reply context, not connections/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Team interactions are excluded while Include team is off/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Include team' }));
    await waitFor(() =>
      expect(
        screen.queryByText(/Team interactions are excluded while Include team is off/),
      ).not.toBeInTheDocument(),
    );
    expect(
      screen.getByRole('heading', { name: 'Replies collected, no connections yet' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Connections appear when your sources collect/),
    ).not.toBeInTheDocument();
  });
  it('explains unavailable bridges while keeping the degree list', async () => {
    server.use(
      http.get('*/v1/network', () =>
        HttpResponse.json({
          ...graph,
          bridges: { status: 'unavailable', reason: 'Narrow the date or source filters.' },
          nodes: graph.nodes.map((n) => ({ ...n, betweenness: null })),
        }),
      ),
    );
    mountAt('/network');
    expect(await screen.findByText(/Rankings currently use connections/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /View top 2 members/ })).toBeInTheDocument();
  });
});

it('opens full bridge rankings and returns to the map with member evidence', async () => {
  let ranking: string | null = null;
  server.use(
    http.get('*/v1/network', ({ request }) => {
      ranking = new URL(request.url).searchParams.get('rankBy');
      return HttpResponse.json(graph);
    }),
    http.get('*/v1/network/evidence', () => HttpResponse.json({ events: [] })),
  );
  const { user } = mountAt('/network');
  await user.click(await screen.findByRole('button', { name: /View top 2 members/ }));
  await user.click(screen.getByRole('button', { name: 'Bridges' }));
  await waitFor(() => expect(ranking).toBe('bridges'));
  expect(await screen.findByRole('table', { name: 'Community bridges' })).toBeInTheDocument();
  expect(screen.getByRole('columnheader', { name: 'Bridge score' })).toHaveAttribute(
    'aria-sort',
    'descending',
  );
  await user.click(screen.getByRole('button', { name: 'Ada' }));
  expect(
    await screen.findByRole('complementary', { name: 'Connections for Ada' }),
  ).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Ada' })).toHaveFocus();
  expect(await screen.findByText('No replies found for this selection.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /All members/ }));
  expect(
    screen.queryByRole('complementary', { name: 'Connections for Ada' }),
  ).not.toBeInTheDocument();
});

it('filters and paginates evidence, then clears selection when the graph filter changes', async () => {
  const queries: URLSearchParams[] = [];
  const event = {
    activityId: 'e1',
    source: 'slack',
    authorMemberId: a,
    targetMemberId: b,
    kind: 'reply',
    occurredAt: '2026-10-24T10:00:00Z',
    ref: 'javascript:alert(1)',
  };
  server.use(
    http.get('*/v1/network', () => HttpResponse.json(graph)),
    http.get('*/v1/network/evidence', ({ request }) => {
      const query = new URL(request.url).searchParams;
      queries.push(query);
      return HttpResponse.json(
        query.has('cursor')
          ? { events: [{ ...event, activityId: 'e2' }] }
          : { events: [event], nextCursor: 'page-2' },
      );
    }),
  );
  const { user } = mountAt('/network');
  await user.click(await screen.findByRole('button', { name: 'Ada, 1 connections' }));
  await user.selectOptions(screen.getByRole('combobox', { name: 'Connection peer' }), b);
  await waitFor(() =>
    expect(queries.some((q) => q.get('peerId') === b && q.get('memberId') === a)).toBe(true),
  );
  await user.click(await screen.findByRole('button', { name: /More replies/ }));
  await waitFor(() =>
    expect(queries.some((q) => q.get('cursor') === 'page-2' && q.get('peerId') === b)).toBe(true),
  );
  expect(screen.queryByRole('link', { name: 'Open source activity' })).not.toBeInTheDocument();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Network period' }), '30');
  await waitFor(() =>
    expect(
      screen.queryByRole('complementary', { name: 'Connections for Ada' }),
    ).not.toBeInTheDocument(),
  );
  expect(await screen.findByRole('button', { name: /View top 2 members/ })).toBeInTheDocument();
});

it('opens source coverage on demand and widens the empty-state period', async () => {
  let requestedDays = 0;
  server.use(
    http.get('*/v1/network', ({ request }) => {
      const query = new URL(request.url).searchParams;
      requestedDays =
        (Date.parse(query.get('until') ?? '') - Date.parse(query.get('since') ?? '')) / 86400_000;
      return HttpResponse.json(
        requestedDays === 365
          ? graph
          : { ...graph, nodes: [], edges: [], totalNodes: 0, totalEdges: 0 },
      );
    }),
  );
  const { user } = mountAt('/network');
  expect(await screen.findByRole('complementary', { name: 'Source coverage' })).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Try last year' }));
  await waitFor(() => expect(requestedDays).toBe(365));
  await user.click(await screen.findByRole('button', { name: /Source coverage/ }));
  expect(await screen.findByRole('link', { name: 'Slack' })).toHaveAttribute(
    'href',
    '/sources/source',
  );
  expect(screen.getByText('1 reply with context')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Close source coverage' }));
  expect(screen.queryByRole('complementary', { name: 'Source coverage' })).not.toBeInTheDocument();
});

it('defaults to phone rankings, opens the portrait map, and restores desktop on resize', async () => {
  const resize = mockPhone();
  server.use(
    http.get('*/v1/network', () => HttpResponse.json(graph)),
    http.get('*/v1/network/evidence', () => HttpResponse.json({ events: [] })),
  );
  const { user } = mountAt('/network');
  const list = await screen.findByRole('region', { name: 'Network rankings' });
  expect(screen.queryByLabelText('Community interaction graph')).toBeNull();
  expect(within(list).getByText('1 received · 0 sent')).toBeInTheDocument();
  expect(globalThis.matchMedia).toHaveBeenCalledWith('(max-width: 767px)');
  await user.click(screen.getByRole('button', { name: 'Map' }));
  let svg = screen.getByLabelText('Community interaction graph');
  expect(list.compareDocumentPosition(svg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(svg).toHaveAttribute('viewBox', '0 0 480 640');
  expect(svg).toHaveClass('aspect-[3/4]');
  expect(svg.querySelector('text')).toBeNull();
  expect(svg.querySelector('foreignObject')).toHaveAttribute('width', '72');
  await user.click(screen.getByRole('button', { name: 'Connectors' }));
  expect(screen.queryByLabelText('Community interaction graph')).toBeNull();
  await user.click(within(list).getByRole('button', { name: /Ada/ }));
  expect(await screen.findByRole('heading', { name: 'Ada' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: /All members/ }));
  resize(false);
  svg = screen.getByLabelText('Community interaction graph');
  expect(svg).toHaveAttribute('viewBox', '0 0 800 480');
  expect(svg.querySelector('text')).not.toBeNull();
  expect(svg.querySelector('foreignObject')).toHaveAttribute('width', '40');
  expect(
    svg.compareDocumentPosition(screen.getByRole('region', { name: 'Network rankings' })) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it('has one graph tab stop, roves in rank order, and draws focus outside the hit box', async () => {
  const nodes = Array.from({ length: 100 }, (_, i) => ({
    ...graph.nodes[0],
    memberId: `member-${i}`,
    name: `Person ${i}`,
  }));
  server.use(
    http.get('*/v1/network', () => HttpResponse.json({ ...graph, nodes, edges: [] })),
    http.get('*/v1/network/evidence', () => HttpResponse.json({ events: [] })),
  );
  const { user } = mountAt('/network');
  const svg = await screen.findByLabelText('Community interaction graph');
  const buttons = within(svg).getAllByRole('button');
  expect(buttons).toHaveLength(100);
  expect(buttons.filter((button) => button.tabIndex === 0)).toEqual([buttons[0]]);
  const skip = screen.getByRole('link', { name: 'Skip to rankings' });
  skip.focus();
  await user.tab();
  expect(buttons[0]).toHaveFocus();
  await user.keyboard('{ArrowDown}{ArrowRight}');
  expect(buttons[2]).toHaveFocus();
  expect(buttons.filter((button) => button.tabIndex === 0)).toEqual([buttons[2]]);
  const ring = buttons[2]?.closest('g')?.querySelector('circle[fill="none"]');
  expect(ring).toHaveAttribute('r', '24');
  expect(ring?.parentElement?.tagName).toBe('g');
  await user.keyboard('{ArrowUp}{ArrowLeft}{ArrowLeft}');
  expect(buttons[99]).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Most connected' })).toHaveFocus();
  expect(svg.querySelector('circle[fill="none"]')).toBeNull();
  await user.tab({ shift: true });
  expect(buttons[99]).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('heading', { name: 'Person 99' })).toHaveFocus();
});

it('skips directly to rankings and restores them from a selected member', async () => {
  server.use(
    http.get('*/v1/network', () => HttpResponse.json(graph)),
    http.get('*/v1/network/evidence', () => HttpResponse.json({ events: [] })),
  );
  const { user } = mountAt('/network');
  const skip = await screen.findByRole('link', { name: 'Skip to rankings' });
  expect(skip).toHaveAttribute('href', '#network-rankings');
  expect(skip).toHaveClass('sr-only', 'focus:not-sr-only');
  skip.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('region', { name: 'Network rankings' })).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Most connected' })).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Ada, 1 connections' }));
  expect(screen.queryByRole('region', { name: 'Network rankings' })).not.toBeInTheDocument();
  skip.focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('region', { name: 'Network rankings' })).toHaveFocus();
});

it.each([false, true])('toggles coverage open and closed (empty graph: %s)', async (empty) => {
  server.use(
    http.get('*/v1/network', () =>
      HttpResponse.json({
        ...graph,
        ...(empty ? { nodes: [], edges: [] } : {}),
        sources: [
          graph.sources[0],
          {
            ...graph.sources[0],
            connectionId: 'waiting',
            source: 'github',
            responses: 0,
            collection: { state: 'in_progress', lastSuccessAt: '2026-10-01T00:00:00Z' },
          },
          {
            ...graph.sources[0],
            connectionId: 'no-context',
            source: 'csv',
            responses: 0,
            kinds: [],
          },
        ],
      }),
    ),
  );
  const { user } = mountAt('/network');
  const toggle = await screen.findByRole('button', { name: 'Source coverage' });
  expect(toggle).toHaveAttribute('aria-expanded', String(empty));
  if (!empty) await user.click(toggle);
  const coverage = screen.getByRole('complementary', { name: 'Source coverage' });
  expect(within(coverage).getByText('Last 90 days · All sources')).toBeInTheDocument();
  expect(within(coverage).getByText('1 reply with context')).toBeInTheDocument();
  expect(within(coverage).getByText("Collection hasn't completed")).toBeInTheDocument();
  expect(within(coverage).getByText('No reply context collected')).toBeInTheDocument();
  expect(coverage).not.toHaveTextContent(/idle|not_started|Last success|unresolved/);
  await user.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('complementary', { name: 'Source coverage' })).not.toBeInTheDocument();
  await user.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Network period' }), '30');
  expect(await screen.findByText('Last 30 days · All sources')).toBeInTheDocument();
});

it('shows unavailable bridge scores in both ranking views', async () => {
  server.use(
    http.get('*/v1/network', () =>
      HttpResponse.json({
        ...graph,
        nodes: graph.nodes.map((node) => ({ ...node, betweenness: null })),
      }),
    ),
  );
  const { user } = mountAt('/network');
  await user.click(await screen.findByRole('button', { name: 'Bridges' }));
  expect(await screen.findAllByText('Unavailable')).toHaveLength(2);
  await user.click(screen.getByRole('button', { name: /View top 2 members/ }));
  expect(await screen.findAllByText('Unavailable')).toHaveLength(2);
});

it('shows recent replies newest first with source names and calendar-relative dates', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-10-27T12:00:00Z').getTime());
  server.use(
    http.get('*/v1/network', () => HttpResponse.json(graph)),
    http.get('*/v1/network/evidence', () =>
      HttpResponse.json({
        events: [24, 27, 26].map((day) => ({
          activityId: `e${day}`,
          source: 'slack',
          authorMemberId: a,
          targetMemberId: b,
          kind: 'reply',
          occurredAt: `2026-10-${day}T10:00:00Z`,
          ref: null,
        })),
      }),
    ),
  );
  const { user } = mountAt('/network');
  await user.click(await screen.findByRole('button', { name: 'Ada, 1 connections' }));
  expect(await screen.findAllByText('Direct reply · Slack')).toHaveLength(3);
  expect(screen.getAllByRole('time').map((time) => time.textContent)).toEqual([
    'Today',
    'Yesterday',
    '24 Oct',
  ]);
});

it('weights edges by interactions and emphasizes the selected neighbourhood', async () => {
  const c = 'third';
  server.use(
    http.get('*/v1/network', () =>
      HttpResponse.json({
        ...graph,
        nodes: [...graph.nodes, { ...graph.nodes[0], memberId: c, name: 'Cora' }],
        edges: [
          { source: a, target: b, interactions: 1 },
          { source: b, target: c, interactions: 9 },
          { source: c, target: c, interactions: 10000 },
        ],
      }),
    ),
    http.get('*/v1/network/evidence', () => HttpResponse.json({ events: [] })),
  );
  const { user } = mountAt('/network');
  const svg = await screen.findByLabelText('Community interaction graph');
  expect(
    [...svg.querySelectorAll('line')].map((line) => line.getAttribute('stroke-width')),
  ).toEqual(['1', '3', '4']);
  const ada = screen.getByRole('button', { name: 'Ada, 1 connections' });
  await user.click(ada);
  expect(ada.closest('g')?.querySelector('circle[fill="none"]')).toHaveAttribute(
    'stroke-width',
    '4',
  );
  expect(screen.getByRole('button', { name: 'Bob, 1 connections' }).closest('g')).toHaveAttribute(
    'opacity',
    '1',
  );
  expect(screen.getByRole('button', { name: 'Cora, 1 connections' }).closest('g')).toHaveAttribute(
    'opacity',
    '0.25',
  );
});
